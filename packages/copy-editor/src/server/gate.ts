import type { CopyHost } from '../core/types.ts';

function report(host: CopyHost, tag: string, err: unknown): void {
  try {
    host.hooks?.report?.(tag, err);
  } catch {
    // A failing reporter must not change the gate result.
  }
}

/**
 * Host name the platform resolved for this request: the hostname of `req.url`, port stripped and
 * lower-cased by URL parsing. `Host`, `Forwarded` and `X-Forwarded-Host` headers are never read,
 * because a client can set them; the allowlist must not be widenable from the request.
 */
export function requestHost(req: Request): string | null {
  try {
    return new URL(req.url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Fail-closed gate. Returns the editor identity only when the host states an explicit staging
 * environment, the request host is on the allowlist (exact match) and `isEditor` resolves. Every
 * other path, including a missing or throwing host call, returns null. Callers answer 404.
 */
export async function gate(
  host: CopyHost,
  req: Request,
): Promise<{ id: string } | null> {
  try {
    if (host.environment(req) !== 'staging') return null;
    const name = requestHost(req);
    if (name === null) return null;
    const allowed = host.stagingHosts.some((h) => h.toLowerCase() === name);
    if (!allowed) return null;
    const editor = await host.isEditor(req);
    if (!editor || typeof editor.id !== 'string' || editor.id === '') {
      return null;
    }
    return { id: editor.id };
  } catch (err) {
    report(host, 'copy-editor.gate', err);
    return null;
  }
}

export function notFound(): Response {
  return new Response(null, { status: 404 });
}
