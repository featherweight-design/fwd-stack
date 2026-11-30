import type { CopyHost } from '../core/types.ts';
import { gate, notFound } from './gate.ts';

export function json(
  body: unknown,
  status = 200,
  headers?: Record<string, string>,
) {
  return Response.json(body, { status, ...(headers ? { headers } : {}) });
}

export async function rowsHandler(
  host: CopyHost,
  req: Request,
): Promise<Response> {
  if (!(await gate(host, req))) return notFound();
  if (req.method !== 'GET') return json({ error: 'method not allowed' }, 405);
  try {
    return json({ rows: await host.listStrings() });
  } catch (err) {
    try {
      host.hooks?.report?.('copy-editor.rows', err);
    } catch {
      // ignore
    }
    return json({ error: 'rows unavailable' }, 500);
  }
}
