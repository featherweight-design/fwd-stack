import type { CopyHost } from '../core/types.ts';
import { gate } from './gate.ts';
import { BRANCH_PATTERN, findStatus, type Status } from './github.ts';
import { json, notFound } from './http.ts';

const MAX_CACHED = 100;

/** Answers are reused per branch for a few seconds so polling does not burn the API quota. */
export function makeStatus(
  host: CopyHost,
  fetchImpl?: typeof fetch,
  ttlMs = 5000,
) {
  const cache = new Map<string, { at: number; status: Status }>();
  return async (req: Request): Promise<Response> => {
    const denied = await precheck(host, req);
    if (denied) return denied;
    const branch = new URL(req.url).searchParams.get('branch') ?? '';
    if (!BRANCH_PATTERN.test(branch)) return json({ error: 'bad branch' }, 400);
    const now = Date.now();
    for (const [k, v] of cache) if (now - v.at >= ttlMs) cache.delete(k);
    const hit = cache.get(branch);
    if (hit) return json(hit.status);
    const status = await findStatus(host, branch, fetchImpl);
    if (cache.size >= MAX_CACHED) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(branch, { at: now, status });
    return json(status);
  };
}

async function precheck(host: CopyHost, req: Request) {
  if (!(await gate(host, req))) return notFound();
  if (req.method !== 'GET') return json({ error: 'method not allowed' }, 405);
  return null;
}
