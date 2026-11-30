import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { CopyString } from '../core/types.ts';
import type { ApiClient, ApiError, SiteStatus } from './api.ts';
import type { EditStore } from './store.ts';
import { createSubmission, isTerminal } from './submission.ts';

export type RowsState =
  | { status: 'loading' }
  | { status: 'ready'; rows: CopyString[] }
  /** The server answered 404: the gate is closed, so the host renders nothing. */
  | { status: 'hidden' }
  | { status: 'error'; error: ApiError };

/** Fetch rows once per client. */
export function useRows(client: ApiClient): RowsState {
  const [state, setState] = useState<RowsState>({ status: 'loading' });
  useEffect(() => {
    let live = true;
    void client.rows().then((res) => {
      if (!live) return;
      if (res.ok) setState({ status: 'ready', rows: res.data });
      else if (res.error.kind === 'not-found') setState({ status: 'hidden' });
      else setState({ status: 'error', error: res.error });
    });
    return () => {
      live = false;
    };
  }, [client]);
  return state;
}

export function useSubmit(client: ApiClient) {
  const submission = useMemo(() => createSubmission(client), [client]);
  const state = useSyncExternalStore(
    submission.subscribe,
    submission.getState,
    submission.getState,
  );
  return { state, submit: submission.submit, reset: submission.reset };
}

/** Poll the status of a submitted branch until it reaches a PR, a failure or an error. */
export function useStatus(
  client: ApiClient,
  branch: string | null,
  opts: { intervalMs?: number; maxPolls?: number } = {},
): SiteStatus | ApiError | null {
  const [value, setValue] = useState<SiteStatus | ApiError | null>(null);
  const { intervalMs = 3000, maxPolls = 200 } = opts;
  useEffect(() => {
    setValue(null);
    if (!branch) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polls = 0;
    const tick = async (): Promise<void> => {
      const res = await client.status(branch);
      if (!live) return;
      polls++;
      setValue(res.ok ? res.data : res.error);
      const done = !res.ok || isTerminal(res.data) || polls >= maxPolls;
      if (!done) timer = setTimeout(() => void tick(), intervalMs);
    };
    void tick();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [client, branch, intervalMs, maxPolls]);
  return value;
}

export function useEditStore(store: EditStore): Record<string, string> {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
