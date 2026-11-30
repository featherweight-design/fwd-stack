import type { CopyString } from '../../core/types.ts';
import { extractFills } from '../../core/validate.ts';
import type { ApiError } from '../api.ts';
import { fillTemplate } from '../fill.ts';
import type { CopyEditorStringKey, CopyEditorStrings } from '../strings.ts';

/** Placeholders the draft lost or invented, compared with the row's own. Order is free. */
export function checkDraft(
  row: CopyString,
  next: string,
): { missing: string[]; extra: string[]; ok: boolean } {
  const want = [...row.fills];
  const got = extractFills(next);
  const missing: string[] = [];
  const pool = [...got];
  for (const f of want) {
    const at = pool.indexOf(f);
    if (at === -1) missing.push(f);
    else pool.splice(at, 1);
  }
  return {
    missing,
    extra: pool,
    ok: missing.length === 0 && pool.length === 0,
  };
}

export type ControlId =
  | 'door'
  | 'done'
  | 'tray'
  | 'close'
  | 'save'
  | 'cancel'
  | 'remove'
  | 'clear'
  | 'submit'
  | 'sendAnyway'
  | 'draft'
  | 'edit'
  | 'bar'
  | 'keepEditing'
  | 'discard'
  | 'retry';

/** Which string names each control for assistive tech. Every control in the UI is in this map. */
export const CONTROL_NAMES: Record<ControlId, CopyEditorStringKey> = {
  door: 'edit',
  done: 'done',
  tray: 'trayTitle',
  close: 'close',
  save: 'save',
  cancel: 'cancel',
  remove: 'remove',
  clear: 'clear',
  submit: 'submit',
  sendAnyway: 'sendAnyway',
  draft: 'draft',
  edit: 'edit',
  bar: 'editing',
  keepEditing: 'keepEditing',
  discard: 'discard',
  retry: 'retry',
};

export function controlName(
  strings: CopyEditorStrings,
  id: ControlId,
  vars: Record<string, string> = {},
): string {
  return fillTemplate(strings[CONTROL_NAMES[id]], vars);
}

/** The line a failed submit shows. Reasons from the host's `validate` are listed by the caller. */
export function errorMessage(
  error: ApiError,
  strings: CopyEditorStrings,
): string {
  switch (error.kind) {
    case 'stale':
      return fillTemplate(strings.stale, { key: error.key ?? '' });
    case 'rate-limited':
      return fillTemplate(strings.rateLimited, {
        n: error.retryAfter === undefined ? '' : String(error.retryAfter),
      });
    case 'not-ready':
      return strings.notReady;
    case 'unsaved':
      return strings.unsaved;
    case 'rejected':
      return strings.rejected;
    default:
      return strings.failed;
  }
}

/**
 * Only a GitHub pull request link is rendered as a link, whatever the server sent: https, host
 * exactly `github.com`, no credentials or port, and a path of `/owner/repo/pull/<number>`.
 */
export function safeUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (
      u.protocol !== 'https:' ||
      u.hostname !== 'github.com' ||
      u.username !== '' ||
      u.password !== '' ||
      u.port !== ''
    ) {
      return null;
    }
    return /^\/[\w.-]+\/[\w.-]+\/pull\/\d+\/?$/.test(u.pathname) ? url : null;
  } catch {
    return null;
  }
}

export type Box = { x: number; y: number; w: number; h: number };

/** The smallest box under the point, so a word inside a paragraph wins over the paragraph. */
export function hitTest<T extends { box: Box }>(
  items: readonly T[],
  x: number,
  y: number,
): T | null {
  let best: T | null = null;
  for (const it of items) {
    const { box } = it;
    if (x < box.x || x > box.x + box.w || y < box.y || y > box.y + box.h) {
      continue;
    }
    if (!best || box.w * box.h < best.box.w * best.box.h) best = it;
  }
  return best;
}

/** Reading order, for the keyboard walk. Wraps at both ends. */
export function walk<T extends { id: number; box: Box }>(
  items: readonly T[],
  current: number | null,
  dir: 1 | -1,
): number | null {
  if (items.length === 0) return null;
  const sorted = [...items].sort(
    (a, b) => a.box.y - b.box.y || a.box.x - b.box.x,
  );
  const at = sorted.findIndex((i) => i.id === current);
  const next = at === -1 ? (dir === 1 ? 0 : sorted.length - 1) : at + dir;
  return sorted[(next + sorted.length) % sorted.length]!.id;
}

export type UiState = {
  on: boolean;
  /** The overlay chunk is requested once, the first time the mode turns on. */
  loaded: boolean;
  target: number | null;
  editing: {
    key: string;
    id: number | null;
    /** The draft differs from what is queued, so closing needs a decision. */
    dirty: boolean;
    /** The discard prompt is showing. */
    confirm: boolean;
  } | null;
  tray: boolean;
  touch: boolean;
};

export type UiAction =
  | { type: 'start' }
  | { type: 'stop' }
  | { type: 'target'; id: number | null; touch: boolean }
  | { type: 'open'; key: string; id: number | null }
  | { type: 'closeEditor' }
  | { type: 'dirty'; dirty: boolean }
  | { type: 'requestClose' }
  | { type: 'keep' }
  | { type: 'tray'; open: boolean }
  | { type: 'escape' };

export const initialUi: UiState = {
  on: false,
  loaded: false,
  target: null,
  editing: null,
  tray: false,
  touch: false,
};

/** Escape lets go of the innermost thing: editor, then tray, then the targeted line, then the mode. */
export function uiReducer(state: UiState, action: UiAction): UiState {
  switch (action.type) {
    case 'start':
      return { ...state, on: true, loaded: true };
    case 'stop':
      return { ...state, on: false, target: null, editing: null, tray: false };
    case 'target':
      if (state.target === action.id && state.touch === action.touch)
        return state;
      return { ...state, target: action.id, touch: action.touch };
    case 'open':
      return {
        ...state,
        editing: {
          key: action.key,
          id: action.id,
          dirty: false,
          confirm: false,
        },
      };
    case 'closeEditor':
      return { ...state, editing: null };
    case 'dirty':
      if (!state.editing || state.editing.dirty === action.dirty) return state;
      return { ...state, editing: { ...state.editing, dirty: action.dirty } };
    case 'keep':
      if (!state.editing?.confirm) return state;
      return { ...state, editing: { ...state.editing, confirm: false } };
    case 'requestClose':
      if (!state.editing) return state;
      // A dirty draft is never dropped silently: the first request asks, a second one keeps it.
      if (state.editing.dirty) {
        return {
          ...state,
          editing: { ...state.editing, confirm: !state.editing.confirm },
        };
      }
      return { ...state, editing: null };
    case 'tray':
      return { ...state, tray: action.open };
    case 'escape':
      if (!state.on) return state;
      if (state.editing) return uiReducer(state, { type: 'requestClose' });
      if (state.tray) return { ...state, tray: false };
      if (state.target !== null) return { ...state, target: null };
      return uiReducer(state, { type: 'stop' });
  }
}

/** What Save does with a draft: nothing, queue it, or drop the queued edit (the draft is the original). */
export function draftAction(
  original: string,
  pending: string | undefined,
  draft: string,
): 'none' | 'save' | 'remove' {
  if (draft === original) return pending === undefined ? 'none' : 'remove';
  return draft === pending ? 'none' : 'save';
}

/**
 * Whether a press came from a finger. The last pointer type seen wins, so a laptop with a
 * touchscreen follows whichever it was just used with; the coarse-pointer media query is only the
 * default before any pointer event.
 */
export function isTouchPress(
  lastPointerType: string | undefined,
  coarse: boolean,
): boolean {
  if (lastPointerType === 'touch') return true;
  if (lastPointerType === 'mouse' || lastPointerType === 'pen') return false;
  return coarse;
}
