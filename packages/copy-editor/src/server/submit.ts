import { checkEdits, parseSubmission } from '../core/submission.ts';
import type { CopyHost } from '../core/types.ts';
import { gate } from './gate.ts';
import { dispatchWorkflow, hasToken } from './github.ts';
import { json, notFound, report } from './http.ts';

const DEFAULT_MAX_BYTES = 256 * 1024;
const RATE_SECONDS = 60;

/** Branch name made by the kit. Nothing from the request reaches it. */
export function newBranch(): string {
  const rand = [...crypto.getRandomValues(new Uint8Array(4))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `copy-edit/${Date.now().toString(36)}-${rand}`;
}

export type HandlerOptions = {
  /** Timeout for a custom rate limiter hook. Default 5000. */
  rateTimeoutMs?: number;
  /** How long a status answer is reused per branch. Default 5000. */
  statusTtlMs?: number;
};

const ATTEMPTS = 10;

function maxBytesOf(host: CopyHost): number {
  const v = host.maxBodyBytes;
  return typeof v === 'number' && Number.isFinite(v) && v > 0
    ? v
    : DEFAULT_MAX_BYTES;
}

type Body = { ok: true; text: string } | { ok: false; status: 400 | 413 };

/** Content-Length first, then a streamed read with a running byte count. */
export async function readBody(req: Request, max: number): Promise<Body> {
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    return { ok: false, status: 413 };
  }
  try {
    if (req.body === null) return { ok: true, text: await req.text() };
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
    const all = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      all.set(c, at);
      at += c.byteLength;
    }
    return { ok: true, text: new TextDecoder().decode(all) };
  } catch {
    return { ok: false, status: 400 };
  }
}

type Limiter = {
  /** Seconds to wait, or null when allowed (and the slot is held). */
  take(id: string): Promise<number | null>;
  /** Give the slot back after a failed dispatch. Custom hooks cannot release. */
  release(id: string): void;
};

/** Default: one submit per editor per 60s, in memory per process. Expired entries are swept. */
function defaultLimiter(): Limiter {
  const last = new Map<string, number>();
  return {
    async take(id) {
      const now = Date.now();
      for (const [k, t] of last) {
        if (now - t >= RATE_SECONDS * 1000) last.delete(k);
      }
      const prev = last.get(id);
      if (prev !== undefined) {
        return Math.ceil((RATE_SECONDS * 1000 - (now - prev)) / 1000);
      }
      last.set(id, now);
      return null;
    },
    release(id) {
      last.delete(id);
    },
  };
}

/** Cheap per-editor cap on attempts of any outcome, checked before any host I/O. */
function attemptLimiter() {
  const seen = new Map<string, number[]>();
  return (id: string): number | null => {
    const now = Date.now();
    const cutoff = now - RATE_SECONDS * 1000;
    for (const [k, list] of seen) {
      const fresh = list.filter((t) => t > cutoff);
      if (fresh.length === 0) seen.delete(k);
      else seen.set(k, fresh);
    }
    const list = seen.get(id) ?? [];
    if (list.length >= ATTEMPTS) {
      return Math.ceil((list[0]! + RATE_SECONDS * 1000 - now) / 1000);
    }
    list.push(now);
    seen.set(id, list);
    return null;
  };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export function makeSubmit(
  host: CopyHost,
  fetchImpl?: typeof fetch,
  opts: HandlerOptions = {},
) {
  const hook = host.hooks?.rateLimit;
  const hookMs = opts.rateTimeoutMs ?? 5000;
  const limiter: Limiter = hook
    ? {
        take: (id) => withTimeout(Promise.resolve(hook(id)), hookMs),
        release: () => undefined,
      }
    : defaultLimiter();
  const attempt = attemptLimiter();
  return async (req: Request): Promise<Response> => {
    const editor = await gate(host, req);
    if (!editor) return notFound();
    if (req.method !== 'POST')
      return json({ error: 'method not allowed' }, 405);

    const tooMany = attempt(editor.id);
    if (tooMany !== null) {
      return json({ error: 'rate limited' }, 429, {
        'retry-after': String(Math.max(1, tooMany)),
      });
    }

    const max = maxBytesOf(host);
    const body = await readBody(req, max);
    if (!body.ok) {
      return json(
        { error: body.status === 413 ? 'body too large' : 'unreadable body' },
        body.status,
      );
    }
    const parsed = parseSubmission(body.text, max);
    if (!parsed.ok) return json({ error: parsed.reason }, parsed.status);
    if (parsed.edits.length === 0) return json({ error: 'no edits' }, 422);

    let rows;
    try {
      rows = new Map((await host.listStrings()).map((r) => [r.key, r]));
    } catch (err) {
      report(host, 'copy-editor.submit', err);
      return json({ error: 'rows unavailable' }, 500);
    }
    let checked;
    try {
      checked = checkEdits(parsed.edits, rows, host.validate);
    } catch (err) {
      report(host, 'copy-editor.validate', err);
      return json({ error: 'validation unavailable' }, 500);
    }
    if (!checked.ok) {
      return json(
        { error: 'rejected', key: checked.key, reasons: checked.reasons },
        checked.status,
      );
    }

    if (!hasToken(host)) return json({ error: 'not configured' }, 503);

    let wait: number | null;
    try {
      wait = await limiter.take(editor.id);
    } catch (err) {
      report(host, 'copy-editor.rateLimit', err);
      return json({ error: 'rate limiter unavailable' }, 503);
    }
    if (wait !== null) {
      return json({ error: 'rate limited' }, 429, {
        'retry-after': String(Math.max(1, Math.ceil(wait))),
      });
    }

    const branch = newBranch();
    const sent = await dispatchWorkflow(
      host,
      { edits: JSON.stringify(parsed.edits), branch, actor: editor.id },
      fetchImpl,
    );
    if (!sent.ok) {
      limiter.release(editor.id);
      const error =
        sent.status === 413 ? 'edits too large to dispatch' : 'dispatch failed';
      return json({ error }, sent.status);
    }
    return json({ branch }, 202);
  };
}
