import type { CopyHost } from '../core/types.ts';
import { rowsHandler } from './rows.ts';
import { statusHandler } from './status.ts';
import { makeSubmit } from './submit.ts';

export { gate, requestHost } from './gate.ts';
export { dispatchWorkflow, findStatus, MAX_INPUT_CHARS } from './github.ts';

/**
 * Framework-neutral handlers over fetch-API Request/Response. `fetchImpl` is for tests; it defaults
 * to the global fetch.
 */
export function createHandlers(host: CopyHost, fetchImpl?: typeof fetch) {
  return {
    rows: (req: Request) => rowsHandler(host, req),
    status: (req: Request) => statusHandler(host, req, fetchImpl),
    submit: makeSubmit(host, fetchImpl),
  };
}
