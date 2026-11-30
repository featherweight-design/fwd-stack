import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useCallback,
  useReducer,
  useState,
  useRef,
  type ReactNode,
} from 'react';
import { createApiClient, type ApiOptions } from '../api.ts';
import { useEditStore, useRows, useSubmit } from '../hooks.ts';
import { createEditStore } from '../store.ts';
import type { CopyEditorStrings } from '../strings.ts';
import { OverlayBoundary } from './boundary.ts';
import { controlName, initialUi, uiReducer } from './logic.ts';

// The overlay is its own chunk: a host that never mounts the provider, or whose rows answer 404,
// never downloads it.
const Overlay = lazy(() => import('./overlay.tsx'));

export type CopyEditorProviderProps = {
  strings: CopyEditorStrings;
  /** Where the host mounted the three handlers, such as `/api/copy-editor`. */
  basePath: string;
  /** Override the `rows`, `submit` and `status` sub-paths. */
  paths?: ApiOptions['paths'];
  /** Versioned, such as `my-app:copy-edits:v1`. */
  storageKey: string;
  children: ReactNode;
};

/**
 * Wraps the app. It asks the server for the rows once; on a 404, while loading and on an error it
 * renders only `children`. When the rows are ready it adds a door button, and the overlay loads
 * the first time the mode turns on.
 */
export function CopyEditorProvider(props: CopyEditorProviderProps) {
  const { strings, basePath, storageKey } = props;
  const pathsKey = JSON.stringify(props.paths ?? null);
  const client = useMemo(
    () =>
      createApiClient({
        basePath,
        ...(props.paths ? { paths: props.paths } : {}),
      }),
    // `paths` is compared by value so an inline object does not refetch every render.
    [basePath, pathsKey],
  );
  const store = useMemo(() => createEditStore(storageKey), [storageKey]);
  const rows = useRows(client);
  useEditStore(store); // re-render when the pending edits change
  const submit = useSubmit(client, store, rows);
  const [ui, dispatch] = useReducer(uiReducer, initialUi);
  // A chunk that failed to load or an overlay that threw: the page goes on without the editor.
  const [failed, setFailed] = useState(false);
  const onOverlayError = useCallback(() => {
    setFailed(true);
    dispatch({ type: 'stop' });
  }, []);

  const ready = rows.status === 'ready' ? rows.rows : null;
  useEffect(() => {
    if (ready) store.reconcile(ready);
  }, [ready, store]);

  // Done hands the focus back to the door.
  const door = useRef<HTMLButtonElement>(null);
  const wasOn = useRef(false);
  useEffect(() => {
    if (wasOn.current && !ui.on) door.current?.focus();
    wasOn.current = ui.on;
  }, [ui.on]);

  if (!ready) return <>{props.children}</>;
  const edits = store.entries();
  return (
    <>
      {props.children}
      <div className="ce-root" data-copy-editor-exempt="">
        {!ui.on && !failed && (
          <button
            ref={door}
            type="button"
            className="ce-door"
            data-copy-editor-door=""
            onClick={() => dispatch({ type: 'start' })}
          >
            {controlName(strings, 'door')}
            {edits.length > 0 && (
              <span className="ce-badge">{edits.length}</span>
            )}
          </button>
        )}
        {failed && (
          <div className="ce-notice" role="alert">
            <div>{strings.loadFailed}</div>
            <button
              type="button"
              className="ce-btn"
              // A browser caches a failed module import for the life of the page, so a retry in place
              // cannot work. A reload can; pending edits live in storage and survive it.
              onClick={() => window.location.reload()}
            >
              {controlName(strings, 'retry')}
            </button>
          </div>
        )}
        {ui.loaded && !failed && (
          <OverlayBoundary onError={onOverlayError} fallback={null}>
            <Suspense fallback={null}>
              <Overlay
                strings={strings}
                client={client}
                store={store}
                rows={ready}
                edits={edits}
                ui={ui}
                dispatch={dispatch}
                submit={submit}
              />
            </Suspense>
          </OverlayBoundary>
        )}
      </div>
    </>
  );
}
