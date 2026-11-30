import { useState } from 'react';
import type { CopyString } from '../../core/types.ts';
import type { CopyEditorStrings } from '../strings.ts';
import { CloseButton, Sheet } from './chrome.tsx';
import { checkDraft, controlName, draftAction, type Box } from './logic.ts';

export type EditorProps = {
  strings: CopyEditorStrings;
  row: CopyString;
  /** The text now pending for this row, if an edit is already queued. */
  pending: string | undefined;
  /** Where the line is on the page. Absent when reopened from the tray. */
  box: Box | undefined;
  /** Host `validate` messages from a refused submit for this row. */
  reasons: readonly string[];
  onSave: (to: string) => void;
  onRemove: () => void;
  onClose: () => void;
};

/** One row: a popover on desktop, a bottom sheet on a phone. A read-only row has no input. */
export function Editor(props: EditorProps) {
  const { strings, row, pending, box, reasons } = props;
  const [draft, setDraft] = useState(pending ?? row.text);
  const check = checkDraft(row, draft);
  const action = draftAction(row.text, pending, draft);
  const bad = !check.ok;
  const head = (
    <div className="ce-head">
      <div>
        <div className="ce-key">{row.key}</div>
        {row.context && <div className="ce-muted">{row.context}</div>}
      </div>
      <CloseButton
        label={controlName(strings, 'close')}
        onClick={props.onClose}
      />
    </div>
  );

  if (row.readOnly) {
    return (
      <Sheet label={row.key} onDismiss={props.onClose} anchor={box}>
        {head}
        <span className="ce-label">{strings.readOnly}</span>
        <p data-autofocus tabIndex={-1}>
          {row.text}
        </p>
        <p className="ce-muted" data-testid="read-only-reason">
          {row.readOnlyReason ?? ''}
        </p>
        <div className="ce-foot">
          <button
            type="button"
            className="ce-btn ce-btn--primary"
            onClick={props.onClose}
          >
            {controlName(strings, 'close')}
          </button>
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet label={row.key} onDismiss={props.onClose} anchor={box}>
      {head}
      <span className="ce-label">{strings.current}</span>
      <p className="ce-muted">{row.text}</p>
      <label className="ce-label" htmlFor="ce-draft">
        {strings.draft}
      </label>
      <textarea
        id="ce-draft"
        data-autofocus
        className="ce-field"
        value={draft}
        aria-invalid={bad || reasons.length > 0}
        aria-describedby="ce-problems"
        onChange={(e) => setDraft(e.target.value)}
      />
      <div id="ce-problems" role="status">
        {check.missing.length > 0 && (
          <p className="ce-error">
            {strings.missing}: {check.missing.map((n) => `{${n}}`).join(' ')}
          </p>
        )}
        {check.extra.length > 0 && (
          <p className="ce-error">
            {strings.extra}: {check.extra.map((n) => `{${n}}`).join(' ')}
          </p>
        )}
        {reasons.map((r, i) => (
          <p key={`${i}:${r}`} className="ce-error">
            {r}
          </p>
        ))}
      </div>
      <div className="ce-foot">
        {pending !== undefined && action !== 'remove' && (
          <button
            type="button"
            className="ce-btn ce-btn--text ce-btn--danger ce-grow"
            onClick={props.onRemove}
          >
            {controlName(strings, 'remove')}
          </button>
        )}
        <button type="button" className="ce-btn" onClick={props.onClose}>
          {controlName(strings, 'cancel')}
        </button>
        <button
          type="button"
          className="ce-btn ce-btn--primary"
          disabled={bad || action === 'none'}
          onClick={() =>
            action === 'remove' ? props.onRemove() : props.onSave(draft)
          }
        >
          {controlName(strings, action === 'remove' ? 'remove' : 'save')}
        </button>
      </div>
    </Sheet>
  );
}
