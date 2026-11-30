import type { CopyHost } from '../core/types.ts';

type Fetch = typeof fetch;

/** GitHub caps one workflow_dispatch input value at 65,535 characters. */
export const MAX_INPUT_CHARS = 65535;

export const BRANCH_PATTERN = /^copy-edit\/[0-9a-z-]+$/;

/** True when the dispatch token env var is set. The value is never exposed. */
export function hasToken(host: CopyHost): boolean {
  const v = process.env[host.tokenEnvName];
  return typeof v === 'string' && v !== '';
}

function call(
  host: CopyHost,
  fetchImpl: Fetch,
  path: string,
  init: { method: string; body?: string },
): Promise<Response> {
  // The token is read here and nowhere else, and only placed in this header.
  const token = process.env[host.tokenEnvName] ?? '';
  return fetchImpl(`https://api.github.com${path}`, {
    ...init,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'user-agent': host.userAgent,
      'x-github-api-version': '2022-11-28',
    },
  });
}

function reportFailure(host: CopyHost, tag: string): void {
  try {
    // Fixed message: raw errors from the transport are not forwarded.
    host.hooks?.report?.(tag, new Error('github request failed'));
  } catch {
    // ignore
  }
}

export async function dispatchWorkflow(
  host: CopyHost,
  inputs: { edits: string; branch: string; actor: string },
  fetchImpl: Fetch = fetch,
): Promise<{ ok: true } | { ok: false; status: number }> {
  if (inputs.edits.length > MAX_INPUT_CHARS) return { ok: false, status: 413 };
  const { repo, workflowFile, baseBranch } = host.target;
  try {
    const res = await call(
      host,
      fetchImpl,
      `/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`,
      { method: 'POST', body: JSON.stringify({ ref: baseBranch, inputs }) },
    );
    if (res.status === 204) return { ok: true };
    reportFailure(host, 'copy-editor.dispatch');
    return { ok: false, status: res.status === 422 ? 422 : 502 };
  } catch {
    reportFailure(host, 'copy-editor.dispatch');
    return { ok: false, status: 502 };
  }
}

async function json(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** PR for the head branch, else the workflow run whose title carries the branch. */
export async function findStatus(
  host: CopyHost,
  branch: string,
  fetchImpl: Fetch = fetch,
): Promise<{ state: 'none' | 'running' | 'pr' | 'failed'; prUrl?: string }> {
  const { repo, workflowFile } = host.target;
  const owner = repo.split('/')[0] ?? '';
  try {
    const prRes = await call(
      host,
      fetchImpl,
      `/repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}`,
      { method: 'GET' },
    );
    if (prRes.ok) {
      const prs = await json(prRes);
      const first = Array.isArray(prs) ? (prs[0] as unknown) : undefined;
      const url =
        typeof first === 'object' && first !== null && 'html_url' in first
          ? first.html_url
          : undefined;
      if (typeof url === 'string') return { state: 'pr', prUrl: url };
    }
    const runRes = await call(
      host,
      fetchImpl,
      `/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?event=workflow_dispatch&per_page=30`,
      { method: 'GET' },
    );
    if (runRes.ok) {
      const data = await json(runRes);
      const runs =
        typeof data === 'object' && data !== null && 'workflow_runs' in data
          ? data.workflow_runs
          : undefined;
      if (Array.isArray(runs)) {
        for (const r of runs as unknown[]) {
          const run = r as {
            display_title?: unknown;
            status?: unknown;
            conclusion?: unknown;
          } | null;
          if (
            typeof run?.display_title !== 'string' ||
            !run.display_title.includes(branch)
          ) {
            continue;
          }
          if (run.status !== 'completed') return { state: 'running' };
          if (run.conclusion === 'success') return { state: 'none' };
          return { state: 'failed' };
        }
      }
    }
    return { state: 'none' };
  } catch {
    reportFailure(host, 'copy-editor.status');
    return { state: 'none' };
  }
}
