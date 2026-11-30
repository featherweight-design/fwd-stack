import type { CopyString, SubmittedEdit } from '../../core/types.ts';
import { useEffect, useRef, useState } from 'react';
import type { SubmissionState } from '../submission.ts';
import type { Persistence } from '../store.ts';
import { fillTemplate } from '../fill.ts';
import type { CopyEditorStrings } from '../strings.ts';
import { CloseButton, Sheet } from './chrome.tsx';
import { controlName, errorMessage } from './logic.ts';

export type TrayProps = {
  strings: CopyEditorStrings;
  edits: readonly SubmittedEdit[];
  rows: readonly CopyString[];
  state: SubmissionState;
  persistence: Persistence;
  /** `true` sends even when some edit is only in memory (storage failed). */
  onSubmit: (allowUnsaved: boolean) => void;
  onEdit: (key: string) => void;
  onRemove: (key: string) => void;
  onClear: () => void;
  onClose: () => void;
  /** The editor is open above the tray. */
  inert?: boolean;
};

/** Every pending edit, one submit, and why a submit was refused. */
export function Tray(props: TrayProps) {
  const { strings, edits, state } = props;
  const submitting = state.phase === 'submitting';
  const error = state.phase === 'error' ? state.error : null;
  const [confirmClear, setConfirmClear] = useState(false);
  const clearBtn = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  useEffect(() => {
    // Leaving the prompt puts focus back on the button that opened it.
    if (!confirmClear && asked.current) clearBtn.current?.focus();
    asked.current = confirmClear;
  }, [confirmClear]);
  const rowByKey = new Map(props.rows.map((r) => [r.key, r]));
  return (
    <Sheet
      label={controlName(strings, 'tray', { n: String(edits.length) })}
      onDismiss={props.onClose}
      className="ce-sheet--tray"
      inert={props.inert === true}
    >
      <div className="ce-head">
        <div className="ce-title" data-autofocus tabIndex={-1}>
          {fillTemplate(strings.trayTitle, { n: String(edits.length) })}
        </div>
        <CloseButton
          label={controlName(strings, 'close')}
          onClick={props.onClose}
        />
      </div>
      {props.persistence !== 'saved' && (
        <div role="alert" className="ce-banner">
          {strings.unsaved}
        </div>
      )}
      {error && (
        <div role="alert" className="ce-banner">
          <div>{errorMessage(error, strings)}</div>
          {error.reasons?.map((r, i) => (
            <div key={`${i}:${r}`}>{r}</div>
          ))}
          {error.kind === 'unsaved' && (
            <button
              type="button"
              className="ce-btn ce-btn--text"
              onClick={() => props.onSubmit(true)}
            >
              {controlName(strings, 'sendAnyway')}
            </button>
          )}
        </div>
      )}
      {edits.length === 0 ? (
        <p className="ce-muted">{strings.empty}</p>
      ) : (
        <ul className="ce-list" aria-busy={submitting}>
          {edits.map((e) => {
            const bad = error?.key === e.key;
            const editable = rowByKey.get(e.key)?.readOnly === false;
            return (
              <li
                key={e.key}
                className={`ce-item${bad ? ' ce-item--bad' : ''}`}
              >
                <div className="ce-key">{e.key}</div>
                <div className="ce-from">{e.from}</div>
                <div>{e.to}</div>
                <div className="ce-row">
                  {editable && (
                    <button
                      type="button"
                      className="ce-btn ce-btn--text"
                      disabled={submitting}
                      onClick={() => props.onEdit(e.key)}
                    >
                      {controlName(strings, 'edit')}
                      <span className="ce-sr"> {e.key}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="ce-btn ce-btn--text"
                    disabled={submitting}
                    onClick={() => props.onRemove(e.key)}
                  >
                    {controlName(strings, 'remove')}
                    <span className="ce-sr"> {e.key}</span>
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {confirmClear ? (
        <div className="ce-foot">
          <span className="ce-grow" role="alert">
            {strings.clearAsk}
          </span>
          <button
            type="button"
            className="ce-btn"
            autoFocus
            onClick={() => setConfirmClear(false)}
          >
            {controlName(strings, 'cancel')}
          </button>
          <button
            type="button"
            className="ce-btn ce-btn--primary"
            onClick={() => {
              setConfirmClear(false);
              props.onClear();
            }}
          >
            {controlName(strings, 'clear')}
          </button>
        </div>
      ) : (
        <div className="ce-foot">
          <button
            ref={clearBtn}
            type="button"
            className="ce-btn ce-btn--text ce-grow"
            disabled={edits.length === 0 || submitting}
            onClick={() => setConfirmClear(true)}
          >
            {controlName(strings, 'clear')}
          </button>
          <button
            type="button"
            className="ce-btn ce-btn--primary"
            disabled={edits.length === 0 || submitting}
            onClick={() => props.onSubmit(false)}
          >
            {submitting ? strings.submitting : controlName(strings, 'submit')}
          </button>
        </div>
      )}
    </Sheet>
  );
}
