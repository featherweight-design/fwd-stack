import type { CopyString, SubmittedEdit } from '../core/types.ts';

export type ApiErrorKind =
  | 'bad-request'
  | 'unauthorized'
  | 'not-found'
  | 'stale'
  | 'too-large'
  | 'rejected'
  | 'rate-limited'
  | 'unavailable'
  | 'network'
  | 'unexpected'
  /** Raised by the client-side guards, never by the server. */
  | 'not-ready'
  | 'unsaved';
export type ApiError = {
  kind: ApiErrorKind;
  status: number;
  /** The row a 409 or 422 is about. */
  key?: string;
  /** House-rule messages from the host's `validate`, on a 422. */
  reasons?: string[];
  /** Seconds, on a 429. */
  retryAfter?: number;
};
export type Result<T> = { ok: true; data: T } | { ok: false; error: ApiError };
export type SiteStatus = {
  state: 'none' | 'running' | 'pr' | 'failed' | 'error';
  prUrl?: string;
};
export type ApiClient = {
  rows(): Promise<Result<CopyString[]>>;
  submit(edits: SubmittedEdit[]): Promise<Result<{ branch: string }>>;
  status(branch: string): Promise<Result<SiteStatus>>;
};
export type ApiOptions = {
  /** Where the host mounted the three handlers, such as `/api/copy-editor`. */
  basePath: string;
  paths?: { rows?: string; submit?: string; status?: string };
  fetch?: typeof fetch;
  /** Per-request limit. A timeout reports as `network`. Default 10 s. */
  timeoutMs?: number;
};

const KINDS: Record<number, ApiErrorKind> = {
  400: 'bad-request',
  401: 'unauthorized',
  403: 'unauthorized',
  404: 'not-found',
  409: 'stale',
  413: 'too-large',
  422: 'rejected',
  429: 'rate-limited',
};
const STATES = ['none', 'running', 'pr', 'failed', 'error'];

const fail = (error: ApiError): Result<never> => ({ ok: false, error });

/** Only known fields are read from an error body, and they are capped. Nothing else is echoed. */
async function toError(res: Response): Promise<ApiError> {
  const status = res.status;
  const kind = KINDS[status] ?? (status >= 500 ? 'unavailable' : 'unexpected');
  const error: ApiError = { kind, status };
  if (kind === 'rate-limited') {
    const secs = parseRetryAfter(res.headers.get('retry-after'));
    if (secs !== null) error.retryAfter = secs;
  }
  if (kind === 'stale' || kind === 'rejected') {
    try {
      const body = JSON.parse(await readCapped(res, MAX_ERROR_BYTES)) as {
        key?: unknown;
        reasons?: unknown;
      };
      if (typeof body.key === 'string') error.key = body.key.slice(0, 200);
      if (Array.isArray(body.reasons)) {
        error.reasons = body.reasons
          .filter((r): r is string => typeof r === 'string')
          .slice(0, 10)
          .map((r) => r.slice(0, 300));
      }
    } catch {
      // Unreadable body: the kind and status are enough.
    }
  }
  return error;
}

const MAX_ERROR_BYTES = 64 * 1024;

/** Read at most `max` bytes of a body, then stop. A longer body is cut and so fails to parse. */
async function readCapped(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < max) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  await reader.cancel().catch(() => undefined);
  const all = new Uint8Array(Math.min(total, max));
  let at = 0;
  for (const c of chunks) {
    const part = c.subarray(0, all.length - at);
    all.set(part, at);
    at += part.length;
  }
  return new TextDecoder().decode(all);
}

export const MAX_RETRY_AFTER = 3600;

/** Seconds from a Retry-After header: digits only, or an HTTP date. Clamped to an hour. */
export function parseRetryAfter(
  value: string | null,
  now = Date.now(),
): number | null {
  if (value === null) return null;
  const v = value.trim();
  let secs: number;
  if (/^\d+$/.test(v)) secs = Number(v);
  else {
    const at = Date.parse(v);
    if (Number.isNaN(at) || !/[A-Za-z]/.test(v)) return null;
    secs = Math.ceil((at - now) / 1000);
  }
  return secs > 0 ? Math.min(secs, MAX_RETRY_AFTER) : null;
}

function isRow(r: unknown): r is CopyString {
  const x = r as Partial<CopyString> | null;
  return (
    typeof x === 'object' &&
    x !== null &&
    typeof x.key === 'string' &&
    typeof x.text === 'string' &&
    Array.isArray(x.fills) &&
    typeof x.readOnly === 'boolean'
  );
}

function isHttpUrl(s: unknown): s is string {
  if (typeof s !== 'string') return false;
  try {
    return /^https?:$/.test(new URL(s).protocol);
  } catch {
    return false;
  }
}

export function createApiClient(opts: ApiOptions): ApiClient {
  const base = opts.basePath.replace(/\/+$/, '');
  const url = (leaf: string) => `${base}/${leaf}`;
  const paths = {
    rows: opts.paths?.rows ?? 'rows',
    submit: opts.paths?.submit ?? 'submit',
    status: opts.paths?.status ?? 'status',
  };

  async function call<T>(
    path: string,
    init: RequestInit,
    parse: (body: unknown) => T | null,
  ): Promise<Result<T>> {
    const signal = AbortSignal.timeout(opts.timeoutMs ?? 10_000);
    let res: Response;
    try {
      res = await (opts.fetch ?? fetch)(path, {
        credentials: 'same-origin',
        signal,
        ...init,
      });
    } catch {
      return fail({ kind: 'network', status: 0 });
    }
    if (!res.ok) return fail(await toError(res));
    try {
      const data = parse(await res.json());
      if (data !== null) return { ok: true, data };
    } catch {
      // A body that stalled past the deadline is a network failure, not a bad body.
      if (signal.aborted) return fail({ kind: 'network', status: 0 });
    }
    return fail({ kind: 'unexpected', status: res.status });
  }

  return {
    rows: () =>
      call(url(paths.rows), { method: 'GET' }, (b) => {
        const rows = (b as { rows?: unknown } | null)?.rows;
        return Array.isArray(rows) ? rows.filter(isRow) : null;
      }),
    submit: (edits) =>
      call(
        url(paths.submit),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            edits: edits.map(({ key, from, to }) => ({ key, from, to })),
          }),
        },
        (b) => {
          const branch = (b as { branch?: unknown } | null)?.branch;
          return typeof branch === 'string' && branch ? { branch } : null;
        },
      ),
    status: (branch) =>
      call(
        `${url(paths.status)}?branch=${encodeURIComponent(branch)}`,
        { method: 'GET' },
        (b) => {
          const x = b as { state?: unknown; prUrl?: unknown } | null;
          if (typeof x?.state !== 'string' || !STATES.includes(x.state)) {
            return null;
          }
          const out = { state: x.state } as SiteStatus;
          if (isHttpUrl(x.prUrl)) out.prUrl = x.prUrl;
          return out;
        },
      ),
  };
}
