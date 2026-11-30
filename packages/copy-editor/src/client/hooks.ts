import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import type { CopyString } from '../core/types.ts';
import type { ApiClient, ApiError } from './api.ts';
import type { EditStore } from './store.ts';
import {
  createSubmission,
  pollStatus,
  type PollOptions,
  type StatusPoll,
} from './submission.ts';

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

/**
 * Submit the store's pending edits. Refused unless `rows` is `ready`: the host must not mount the
 * tray when rows are `hidden`, `loading` or `error`.
 */
export function useSubmit(
  client: ApiClient,
  store: EditStore,
  rows: RowsState,
) {
  const submission = useMemo(
    () => createSubmission(client, store),
    [client, store],
  );
  const state = useSyncExternalStore(
    submission.subscribe,
    submission.getState,
    submission.getState,
  );
  const rowsReady = rows.status === 'ready';
  const submit = useCallback(
    (allowUnsaved = false) => submission.submit({ rowsReady, allowUnsaved }),
    [submission, rowsReady],
  );
  return { state, submit, reset: submission.reset };
}

/** Poll the status of a submitted branch. See `pollStatus` for retry and timeout rules. */
export function useStatus(
  client: ApiClient,
  branch: string | null,
  opts: PollOptions = {},
): StatusPoll | null {
  const [value, setValue] = useState<StatusPoll | null>(null);
  const { intervalMs, maxPolls, maxFailures, deadlineMs, now } = opts;
  useEffect(() => {
    setValue(null);
    if (!branch) return;
    return pollStatus(client, branch, setValue, {
      ...(intervalMs !== undefined && { intervalMs }),
      ...(maxPolls !== undefined && { maxPolls }),
      ...(maxFailures !== undefined && { maxFailures }),
      ...(deadlineMs !== undefined && { deadlineMs }),
      ...(now !== undefined && { now }),
    });
  }, [client, branch, intervalMs, maxPolls, maxFailures, deadlineMs, now]);
  return value;
}

export function useEditStore(store: EditStore): Record<string, string> {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
