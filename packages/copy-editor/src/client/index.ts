export {
  STRING_KEYS,
  type CopyEditorStrings,
  type CopyEditorStringKey,
} from './strings.ts';
export {
  CopyEditorProvider,
  type CopyEditorProviderProps,
} from './ui/provider.tsx';
export { EXEMPT_ATTR, isExempt, type NodeLike } from './dom.ts';
export {
  createMatcher,
  matcherFor,
  type Matcher,
  matchText,
  matchWithValues,
  type Match,
} from './match.ts';
export { fillTemplate } from './fill.ts';
export { scanDom, DEFAULT_ATTRS, type ScannedNode } from './scan.ts';
export {
  createEditStore,
  reconcileEdits,
  type EditStore,
  type Persistence,
  type StorageLike,
} from './store.ts';
export {
  createApiClient,
  parseRetryAfter,
  type ApiClient,
  type ApiError,
  type ApiErrorKind,
  type ApiOptions,
  type Result,
  type SiteStatus,
} from './api.ts';
export {
  createSubmission,
  isTerminal,
  pollStatus,
  retryDelayMs,
  type PollOptions,
  type StatusPoll,
  type SubmitOptions,
  type Submission,
  type SubmissionState,
} from './submission.ts';
export {
  useEditStore,
  useRows,
  useStatus,
  useSubmit,
  type RowsState,
} from './hooks.ts';
