import type { CopyHost } from '../core/types.ts';
import { rowsHandler } from './rows.ts';
import { makeStatus } from './status.ts';
import { makeSubmit, type HandlerOptions } from './submit.ts';

export { gate, requestHost } from './gate.ts';
export { dispatchWorkflow, findStatus, MAX_INPUT_CHARS } from './github.ts';

/**
 * Framework-neutral handlers over fetch-API Request/Response. `fetchImpl` is for tests; it defaults
 * to the global fetch.
 */
export function createHandlers(
  host: CopyHost,
  fetchImpl?: typeof fetch,
  opts: HandlerOptions = {},
) {
  return {
    rows: (req: Request) => rowsHandler(host, req),
    status: makeStatus(host, fetchImpl, opts.statusTtlMs),
    submit: makeSubmit(host, fetchImpl, opts),
  };
}
