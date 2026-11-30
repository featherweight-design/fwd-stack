import type { SubmittedEdit } from '../core/types.ts';
import type { ApiClient, ApiError, SiteStatus } from './api.ts';

export type SubmissionState =
  | { phase: 'idle' }
  | { phase: 'submitting' }
  | { phase: 'submitted'; branch: string }
  | { phase: 'error'; error: ApiError };

export type Submission = {
  getState(): SubmissionState;
  subscribe(fn: () => void): () => void;
  /** Resolves true when the server accepted. A second call while one is in flight is ignored. */
  submit(edits: SubmittedEdit[]): Promise<boolean>;
  reset(): void;
};

export function createSubmission(client: ApiClient): Submission {
  let state: SubmissionState = { phase: 'idle' };
  const subs = new Set<() => void>();
  const set = (next: SubmissionState): void => {
    state = next;
    for (const fn of [...subs]) fn();
  };
  return {
    getState: () => state,
    subscribe(fn) {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
    async submit(edits) {
      if (state.phase === 'submitting' || edits.length === 0) return false;
      set({ phase: 'submitting' });
      const res = await client.submit(edits);
      set(
        res.ok
          ? { phase: 'submitted', branch: res.data.branch }
          : { phase: 'error', error: res.error },
      );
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
