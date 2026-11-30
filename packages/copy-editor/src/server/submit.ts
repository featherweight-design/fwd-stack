import { checkEdits, parseSubmission } from '../core/submission.ts';
import type { CopyHost } from '../core/types.ts';
import { gate, notFound } from './gate.ts';
import { dispatchWorkflow, hasToken } from './github.ts';
import { json } from './rows.ts';

const DEFAULT_MAX_BYTES = 256 * 1024;
const RATE_SECONDS = 60;

/** Branch name made by the kit. Nothing from the request reaches it. */
export function newBranch(): string {
  const rand = [...crypto.getRandomValues(new Uint8Array(4))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `copy-edit/${Date.now().toString(36)}-${rand}`;
}

/** Default limiter: one submit per editor per 60s. Per process; a host with many instances sets a hook. */
function defaultRateLimit(): (id: string) => Promise<number | null> {
  const last = new Map<string, number>();
  return async (id) => {
    const now = Date.now();
    const prev = last.get(id);
    if (prev !== undefined && now - prev < RATE_SECONDS * 1000) {
      return Math.ceil((RATE_SECONDS * 1000 - (now - prev)) / 1000);
    }
    last.set(id, now);
    return null;
  };
}

export function makeSubmit(host: CopyHost, fetchImpl?: typeof fetch) {
  const limiter = host.hooks?.rateLimit ?? defaultRateLimit();
  return async (req: Request): Promise<Response> => {
    const editor = await gate(host, req);
    if (!editor) return notFound();
    if (req.method !== 'POST')
      return json({ error: 'method not allowed' }, 405);

    const max = host.maxBodyBytes ?? DEFAULT_MAX_BYTES;
    const declared = Number(req.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > max) {
      return json({ error: 'body too large' }, 413);
    }
    const text = await req.text();
    const parsed = parseSubmission(text, max);
    if (!parsed.ok) return json({ error: parsed.reason }, parsed.status);

    let rows;
    try {
      rows = new Map((await host.listStrings()).map((r) => [r.key, r]));
    } catch (err) {
      try {
        host.hooks?.report?.('copy-editor.submit', err);
      } catch {
        // ignore
      }
      return json({ error: 'rows unavailable' }, 500);
    }
    const checked = checkEdits(parsed.edits, rows, host.validate);
    if (!checked.ok) {
      return json(
        { error: 'rejected', key: checked.key, reasons: checked.reasons },
        checked.status,
      );
    }
    if (parsed.edits.length === 0) return json({ error: 'no edits' }, 422);

    if (!hasToken(host)) return json({ error: 'not configured' }, 503);

    const wait = await limiter(editor.id);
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
      const error =
        sent.status === 413 ? 'edits too large to dispatch' : 'dispatch failed';
      return json({ error }, sent.status);
    }
    return json({ branch }, 202);
  };
}
