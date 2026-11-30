import type { ApiClient, ApiError, SiteStatus } from './api.ts';
import type { EditStore } from './store.ts';

export type SubmissionState =
  | { phase: 'idle' }
  | { phase: 'submitting' }
  | { phase: 'submitted'; branch: string }
  | { phase: 'error'; error: ApiError };

export type SubmitOptions = {
  /** True only when the rows came back `ready`. Otherwise the submit is refused. */
  rowsReady: boolean;
  /** Send even when some edits exist only in memory (storage failed or is blocked). */
  allowUnsaved?: boolean;
};

export type Submission = {
  getState(): SubmissionState;
  subscribe(fn: () => void): () => void;
  /**
   * Sends the store's pending edits, never a caller-supplied list. Resolves true when the server
   * accepted; the sent edits are then removed from the store. A second call while one is in flight
   * is ignored. Refused with `not-ready` or `unsaved` before any request.
   */
  submit(opts: SubmitOptions): Promise<boolean>;
  reset(): void;
};

export function createSubmission(
  client: ApiClient,
  store: EditStore,
): Submission {
  let state: SubmissionState = { phase: 'idle' };
  const subs = new Set<() => void>();
  const set = (next: SubmissionState): void => {
    state = next;
    for (const fn of [...subs]) fn();
  };
  const refuse = (kind: 'not-ready' | 'unsaved'): false => {
    set({ phase: 'error', error: { kind, status: 0 } });
    return false;
  };
  return {
    getState: () => state,
    subscribe(fn) {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
    async submit({ rowsReady, allowUnsaved = false }) {
      if (state.phase === 'submitting') return false;
      if (!rowsReady) return refuse('not-ready');
      const edits = store.entries();
      if (edits.length === 0) return false;
      if (!allowUnsaved && store.persistence() !== 'saved') {
        return refuse('unsaved');
      }
      set({ phase: 'submitting' });
      let res: Awaited<ReturnType<ApiClient['submit']>>;
      try {
        res = await client.submit(edits);
      } catch {
        // A client that throws must not leave the state stuck on `submitting`.
        res = { ok: false, error: { kind: 'network', status: 0 } };
      }
      if (res.ok) {
        // Keep anything edited again while the request was in flight.
        const now = store.get();
        for (const e of edits) if (now[e.key] === e.to) store.remove(e.key);
        set({ phase: 'submitted', branch: res.data.branch });
      } else set({ phase: 'error', error: res.error });
      return res.ok;
    },
    reset() {
      if (state.phase !== 'submitting') set({ phase: 'idle' });
    },
  };
}

/** Polling stops on a PR, a failed run or an error. `none` and `running` keep going. */
export function isTerminal(s: SiteStatus): boolean {
  return s.state === 'pr' || s.state === 'failed' || s.state === 'error';
}

export type PollOptions = {
  intervalMs?: number;
  maxPolls?: number;
  maxFailures?: number;
  /** Wall-clock limit for the whole poll, default 10 minutes. */
  deadlineMs?: number;
  /** Clock, for tests. */
  now?: () => number;
};

export type StatusPoll =
  | { phase: 'status'; status: SiteStatus }
  | { phase: 'error'; error: ApiError }
  | { phase: 'timeout' };

const TRANSIENT = new Set(['network', 'unavailable', 'rate-limited']);

/** Wait before the next poll after a failure: a 429's Retry-After, else the normal interval. */
export function retryDelayMs(error: ApiError, intervalMs: number): number {
  return Math.max(intervalMs, (error.retryAfter ?? 0) * 1000);
}

/**
 * Poll until the server says `pr`, `failed` or `error`. A failed call is retried when transient
 * (network, 429, 5xx) and surfaced after `maxFailures` in a row. Running out of polls or time
 * ends in `timeout`. Returns a stop function.
 */
export function pollStatus(
  client: ApiClient,
  branch: string,
  onUpdate: (p: StatusPoll) => void,
  opts: PollOptions = {},
): () => void {
  const {
    intervalMs = 3000,
    maxPolls = 200,
    maxFailures = 3,
    deadlineMs = 600_000,
    now = Date.now,
  } = opts;
  const started = now();
  const expired = (): boolean =>
    polls >= maxPolls || now() - started >= deadlineMs;
  let live = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let polls = 0;
  let failures = 0;
  const later = (ms: number): void => {
    timer = setTimeout(() => void tick(), ms);
  };
  const tick = async (): Promise<void> => {
    const res = await client.status(branch);
    if (!live) return;
    polls++;
    if (res.ok) {
      failures = 0;
      onUpdate({ phase: 'status', status: res.data });
      if (isTerminal(res.data)) return;
    } else {
      failures++;
      if (!TRANSIENT.has(res.error.kind) || failures >= maxFailures) {
        onUpdate({ phase: 'error', error: res.error });
        return;
      }
      if (expired()) return onUpdate({ phase: 'timeout' });
      return later(retryDelayMs(res.error, intervalMs));
    }
    if (expired()) return onUpdate({ phase: 'timeout' });
    later(intervalMs);
  };
  void tick();
  return () => {
    live = false;
    clearTimeout(timer);
  };
}
