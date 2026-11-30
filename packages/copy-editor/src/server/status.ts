import type { CopyHost } from '../core/types.ts';
import { BRANCH_PATTERN, findStatus } from './github.ts';
import { gate, notFound } from './gate.ts';
import { json } from './rows.ts';

export async function statusHandler(
  host: CopyHost,
  req: Request,
  fetchImpl?: typeof fetch,
): Promise<Response> {
  if (!(await gate(host, req))) return notFound();
  if (req.method !== 'GET') return json({ error: 'method not allowed' }, 405);
  const branch = new URL(req.url).searchParams.get('branch') ?? '';
  if (!BRANCH_PATTERN.test(branch)) return json({ error: 'bad branch' }, 400);
  return json(await findStatus(host, branch, fetchImpl));
}
