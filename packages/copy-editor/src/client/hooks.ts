import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { CopyString } from '../core/types.ts';
import type { ApiClient, ApiError } from './api.ts';
import type { EditStore } from './store.ts';
import { createSubmission, pollStatus, type StatusPoll } from './submission.ts';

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
    setState({ status: 'loading' });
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

/** Poll the status of a submitted branch. See `pollStatus` for retry and timeout rules. */
export function useStatus(
  client: ApiClient,
  branch: string | null,
  opts: { intervalMs?: number; maxPolls?: number; maxFailures?: number } = {},
): StatusPoll | null {
  const [value, setValue] = useState<StatusPoll | null>(null);
  const { intervalMs, maxPolls, maxFailures } = opts;
  useEffect(() => {
    setValue(null);
    if (!branch) return;
    return pollStatus(client, branch, setValue, {
      ...(intervalMs !== undefined && { intervalMs }),
      ...(maxPolls !== undefined && { maxPolls }),
      ...(maxFailures !== undefined && { maxFailures }),
    });
  }, [client, branch, intervalMs, maxPolls, maxFailures]);
  return value;
}

export function useEditStore(store: EditStore): Record<string, string> {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
