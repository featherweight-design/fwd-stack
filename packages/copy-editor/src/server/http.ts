import type { CopyHost } from '../core/types.ts';

export function json(
  body: unknown,
  status = 200,
  headers?: Record<string, string>,
): Response {
  return Response.json(body, { status, ...(headers ? { headers } : {}) });
}

export function notFound(): Response {
  return new Response(null, { status: 404 });
}

/** Report through the host hook. A missing or throwing hook is ignored. */
export function report(host: CopyHost, tag: string, err: unknown): void {
  try {
    host.hooks?.report?.(tag, err);
  } catch {
    // A failing reporter must not change the outcome.
  }
}

/** Drop a response body we do not read, so the connection is freed. */
export async function drain(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // ignore
  }
}
