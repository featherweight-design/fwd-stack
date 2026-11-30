/** Every key the editor UI reads. The host supplies a value for each; the kit ships no defaults. */
export const STRING_KEYS = [
  'edit',
  'save',
  'cancel',
  'submit',
  'stale',
  'rateLimited',
  'readOnly',
  'waiting',
  'opened',
  'failed',
  'trayTitle',
  'empty',
  'editing',
  'hint',
  'done',
  'close',
  'remove',
  'clear',
  'current',
  'draft',
  'submitting',
  'notReady',
  'unsaved',
  'sendAnyway',
  'rejected',
  'timeout',
  'missing',
  'extra',
  'discardAsk',
  'keepEditing',
  'discard',
  'clearAsk',
  'loadFailed',
  'retry',
] as const;

export type CopyEditorStringKey = (typeof STRING_KEYS)[number];

/**
 * Every UI string, supplied by the host. A few accept tokens the UI fills in: `{n}` (a count or a
 * number of seconds) in `trayTitle` and `rateLimited`, and `{key}` in `stale`. A string without the
 * token simply omits the value.
 */
export type CopyEditorStrings = Record<CopyEditorStringKey, string>;
