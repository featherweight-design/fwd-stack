import type { CopyHost } from '../core/types.ts';
import { gate } from './gate.ts';
import { json, notFound, report } from './http.ts';

export async function rowsHandler(
  host: CopyHost,
  req: Request,
): Promise<Response> {
  if (!(await gate(host, req))) return notFound();
  if (req.method !== 'GET') return json({ error: 'method not allowed' }, 405);
  try {
    return json({ rows: await host.listStrings() });
  } catch (err) {
    report(host, 'copy-editor.rows', err);
    return json({ error: 'rows unavailable' }, 500);
  }
}
