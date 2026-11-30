import type { CopyHost } from '../core/types.ts';
import { drain, report } from './http.ts';

type Fetch = typeof fetch;

/** GitHub caps one workflow_dispatch input value at 65,535 characters. */
export const MAX_INPUT_CHARS = 65535;

/** Also the wrapper's pattern (workflow/import-wrapper.mjs). A test keeps the two equal. */
export const BRANCH_PATTERN = /^copy-edit\/[0-9a-z-]{1,80}$/;

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RUN_PAGES = 3;

export type Status = {
  state: 'none' | 'running' | 'pr' | 'failed' | 'error';
  prUrl?: string;
};

/** True when the dispatch token env var is set. The value is never exposed. */
export function hasToken(host: CopyHost): boolean {
  const v = process.env[host.tokenEnvName];
  return typeof v === 'string' && v !== '';
}

/** Validated once per call, inside the caller's try, so a broken target fails closed. */
function targetOf(host: CopyHost) {
  const { repo, workflowFile, baseBranch } = host.target;
  if (
    typeof repo !== 'string' ||
    !REPO_PATTERN.test(repo) ||
    repo.split('/').some((seg) => seg === '.' || seg === '..') ||
    typeof workflowFile !== 'string' ||
    workflowFile === '' ||
    typeof baseBranch !== 'string' ||
    baseBranch === ''
  ) {
    throw new Error('bad target');
  }
  return { repo, workflowFile, baseBranch, owner: repo.split('/')[0]! };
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

/** Report a failed GitHub call by tag and HTTP status number only, never the body. */
function reportHttp(host: CopyHost, tag: string, status: number): void {
  report(host, tag, new Error(`github http ${status}`));
}

export async function dispatchWorkflow(
  host: CopyHost,
  inputs: { edits: string; branch: string; actor: string },
  fetchImpl: Fetch = fetch,
): Promise<{ ok: true } | { ok: false; status: number }> {
  if (inputs.edits.length > MAX_INPUT_CHARS) return { ok: false, status: 413 };
  try {
    const { repo, workflowFile, baseBranch } = targetOf(host);
    const res = await call(
      host,
      fetchImpl,
      `/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`,
      { method: 'POST', body: JSON.stringify({ ref: baseBranch, inputs }) },
    );
    if (res.status === 204) return { ok: true };
    await drain(res);
    reportHttp(host, 'copy-editor.dispatch', res.status);
    return { ok: false, status: res.status === 422 ? 422 : 502 };
  } catch {
    // Fixed message: raw transport errors are not forwarded.
    report(host, 'copy-editor.dispatch', new Error('github request failed'));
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

/** PR for the head branch, else the workflow run whose title has the branch as a whole word. */
export async function findStatus(
  host: CopyHost,
  branch: string,
  fetchImpl: Fetch = fetch,
): Promise<Status> {
  try {
    const { repo, workflowFile, owner } = targetOf(host);
    const prRes = await call(
      host,
      fetchImpl,
      `/repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}`,
      { method: 'GET' },
    );
    if (!prRes.ok) {
      await drain(prRes);
      reportHttp(host, 'copy-editor.status', prRes.status);
      return { state: 'error' };
    }
    const prs = await json(prRes);
    const first = Array.isArray(prs) ? (prs[0] as unknown) : undefined;
    const url =
      typeof first === 'object' && first !== null && 'html_url' in first
        ? first.html_url
        : undefined;
    if (typeof url === 'string') return { state: 'pr', prUrl: url };

    for (let page = 1; page <= RUN_PAGES; page++) {
      const runRes = await call(
        host,
        fetchImpl,
        `/repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?event=workflow_dispatch&per_page=100&page=${page}`,
        { method: 'GET' },
      );
      if (!runRes.ok) {
        await drain(runRes);
        reportHttp(host, 'copy-editor.status', runRes.status);
        return { state: 'error' };
      }
      const data = await json(runRes);
      const runs =
        typeof data === 'object' && data !== null && 'workflow_runs' in data
          ? data.workflow_runs
          : undefined;
      if (!Array.isArray(runs)) return { state: 'error' };
      for (const r of runs as unknown[]) {
        const run = r as {
          display_title?: unknown;
          status?: unknown;
          conclusion?: unknown;
        } | null;
        if (
          typeof run?.display_title !== 'string' ||
          !run.display_title.split(/\s+/).includes(branch)
        ) {
          continue;
        }
        if (run.status !== 'completed') return { state: 'running' };
        // A cancelled run is a failed one: the PR was never opened.
        if (run.conclusion === 'success') return { state: 'none' };
        return { state: 'failed' };
      }
      if (runs.length < 100) return { state: 'none' };
    }
    // Every page was full and none matched: the run may be older than we read. Not "none".
    return { state: 'error' };
  } catch {
    report(host, 'copy-editor.status', new Error('github request failed'));
    return { state: 'error' };
  }
}
