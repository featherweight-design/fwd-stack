/** Every string the editor UI shows. The host fills it from its own copy; the kit ships no defaults. */
export type CopyEditorStrings = Record<
  | 'edit'
  | 'save'
  | 'cancel'
  | 'submit'
  | 'stale'
  | 'rateLimited'
  | 'readOnly'
  | 'waiting'
  | 'opened'
  | 'failed'
  | 'trayTitle'
  | 'empty',
  string
>;
