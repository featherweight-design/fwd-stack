// Import wrapper for the copy-editor workflow. Plain Node, no dependencies. Copy it next to the
// workflow file. It re-validates a dispatched edit set, applies it with secrets stripped from the
// environment, then pushes a branch and opens a pull request.
//
// The edit text is data. It reaches the import step as a file, never as an argument or in a shell
// string, and it is never put in the pull request title or body.

import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Same pattern the server generates and checks. */
export const BRANCH_PATTERN = /^copy-edit\/[0-9a-z-]{1,80}$/;
const BASE_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const LIMITS = {
  /** GitHub caps one workflow_dispatch input value at this many characters. */
  maxInputChars: 65535,
  maxEdits: 1000,
  maxKeyChars: 200,
  maxTextChars: 20000,
};

/** The only variables a child process (the import step) may inherit. */
const CHILD_ENV_ALLOW = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TZ',
  'CI',
  'TMPDIR',
  'RUNNER_TEMP',
];

export class WrapperError extends Error {}

function fail(message) {
  throw new WrapperError(message);
}

/** Printable, mention-free text for a title or body. Drops everything but a safe set. */
export function safe(value, max) {
  return String(value)
    .replace(/[^A-Za-z0-9._:/-]/g, '?')
    .slice(0, max);
}

/** Env for a child process: the allowlist only. No token, no secret, no inherited GITHUB_*. */
export function childEnv(env) {
  const out = {};
  for (const name of CHILD_ENV_ALLOW) {
    if (typeof env[name] === 'string') out[name] = env[name];
  }
  return out;
}

/** Remove every variable that is not on the allowlist, in place. Used on process.env. */
export function scrubEnv(env) {
  for (const name of Object.keys(env)) {
    if (!CHILD_ENV_ALLOW.includes(name)) delete env[name];
  }
}

/** Parse and check the dispatched edit set. Throws a WrapperError on anything unexpected. */
export function parseEdits(editsJson, limits = LIMITS) {
  if (typeof editsJson !== 'string' || editsJson === '') fail('no edits');
  if (editsJson.length > limits.maxInputChars) fail('edits input too large');
  let data;
  try {
    data = JSON.parse(editsJson);
  } catch {
    fail('edits are not JSON');
  }
  if (!Array.isArray(data)) fail('edits must be an array');
  if (data.length === 0) fail('no edits');
  if (data.length > limits.maxEdits) fail('too many edits');
  const seen = new Set();
  const edits = [];
  for (const item of data) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      fail('malformed edit');
    }
    const names = Object.keys(item);
    if (
      names.length !== 3 ||
      !names.includes('key') ||
      !names.includes('from') ||
      !names.includes('to')
    ) {
      fail('malformed edit');
    }
    const { key, from, to } = item;
    if (
      typeof key !== 'string' ||
      typeof from !== 'string' ||
      typeof to !== 'string'
    ) {
      fail('malformed edit');
    }
    if (key === '' || key.length > limits.maxKeyChars) fail('bad key');
    if (from.length > limits.maxTextChars || to.length > limits.maxTextChars) {
      fail('edit text too large');
    }
    if (seen.has(key)) fail(`duplicate key ${safe(key, 80)}`);
    seen.add(key);
    edits.push({ key, from, to });
  }
  return edits;
}

/** Row checks against the checked-out base, same order as the server: unknown, read-only, stale, rules. */
export async function checkRows(edits, host) {
  const rows = new Map((await host.listStrings()).map((r) => [r.key, r]));
  for (const e of edits) {
    const row = rows.get(e.key);
    if (!row) fail(`unknown key ${safe(e.key, 80)}`);
    if (row.readOnly) fail(`read-only row ${safe(e.key, 80)}`);
    if (e.from !== row.text) fail(`stale edit ${safe(e.key, 80)}`);
    if (e.to === e.from) fail(`no change ${safe(e.key, 80)}`);
    const reasons = host.validate(row, e.to);
    if (reasons.length > 0) fail(`rule failure ${safe(e.key, 80)}`);
  }
}

/** Pull request title and body. Counts and sanitized keys only; never the edit text. */
export function prText({ branch, actor, edits }) {
  const n = edits.length;
  const title = `copy-edit: ${n} edit${n === 1 ? '' : 's'} (${branch})`;
  const shown = edits.slice(0, 20).map((e) => `- \`${safe(e.key, 80)}\``);
  const more = n > 20 ? [`- and ${n - 20} more`] : [];
  const body = [
    `Copy edit submitted by ${safe(actor, 64) || 'unknown'}.`,
    '',
    `Branch: ${branch}`,
    `Edits: ${n}`,
    '',
    ...shown,
    ...more,
    '',
    'The new text is in the commit. Review the diff.',
  ].join('\n');
  return { title, body };
}

function authEnv(base, token) {
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return {
    ...base,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    GH_TOKEN: token,
  };
}

/**
 * opts.run(cmd, args, env) -> Promise<string>. Every child process goes through it, with an
 * explicit env. The token is in the env of fetch, push and `gh pr create` only.
 */
export async function runImport(opts) {
  const { editsJson, branch, baseBranch, repo, actor, token, host, run } = opts;
  const limits = opts.limits ?? LIMITS;
  const env = opts.env ?? {};

  if (typeof branch !== 'string' || !BRANCH_PATTERN.test(branch)) {
    fail('branch is not allowed');
  }
  if (typeof baseBranch !== 'string' || !BASE_PATTERN.test(baseBranch)) {
    fail('base branch is not allowed');
  }
  if (typeof repo !== 'string' || !REPO_PATTERN.test(repo)) {
    fail('repository is not allowed');
  }
  if (typeof actor !== 'string') fail('actor is missing');
  if (typeof token !== 'string' || token === '') fail('token is missing');
  if (typeof run !== 'function') fail('runner is missing');
  if (!host?.applyEdits && !opts.importCommand) fail('no import step');

  const edits = parseEdits(editsJson, limits);
  const plain = childEnv(env);
  const net = authEnv(plain, token);

  await run(
    'git',
    ['fetch', '--no-tags', '--depth=1', 'origin', baseBranch],
    net,
  );
  await run('git', ['checkout', '-b', branch, 'FETCH_HEAD'], plain);

  if (host?.listStrings && host.validate) await checkRows(edits, host);

  if (host?.applyEdits) {
    await host.applyEdits(edits);
  } else {
    const dir = await mkdtemp(join(opts.tmpDir ?? tmpdir(), 'copy-edit-'));
    try {
      const file = join(dir, 'edits.json');
      await writeFile(file, JSON.stringify(edits), 'utf8');
      await run('sh', ['-c', opts.importCommand], {
        ...plain,
        COPY_EDITS_FILE: file,
        COPY_BRANCH: branch,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  const status = await run('git', ['status', '--porcelain'], plain);
  if (status.trim() === '') return { changed: false };

  const { title, body } = prText({ branch, actor, edits });
  await run('git', ['add', '-A'], plain);
  await run(
    'git',
    [
      '-c',
      'user.name=copy-editor',
      '-c',
      'user.email=copy-editor@users.noreply.github.com',
      'commit',
      '--no-verify',
      '-m',
      title,
    ],
    plain,
  );
  await run('git', ['push', 'origin', `HEAD:refs/heads/${branch}`], net);
  await run(
    'gh',
    [
      'pr',
      'create',
      '--repo',
      repo,
      '--base',
      baseBranch,
      '--head',
      branch,
      '--title',
      title,
      '--body',
      body,
    ],
    net,
  );
  return { changed: true };
}

function execRunner(secrets) {
  const redact = (text) => {
    let out = String(text);
    for (const s of secrets) if (s) out = out.split(s).join('***');
    return out;
  };
  return (cmd, args, env) =>
    new Promise((resolveRun, reject) => {
      execFile(
        cmd,
        args,
        { env, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            const detail = redact(stderr).trim().slice(-500);
            reject(
              new WrapperError(
                `${cmd} ${args[0] ?? ''} failed${detail ? `: ${detail}` : ''}`,
              ),
            );
            return;
          }
          resolveRun(String(stdout));
        },
      );
    });
}

async function main() {
  const env = process.env;
  const token = env.PR_TOKEN ?? '';
  const snapshot = {
    editsJson: env.EDITS,
    branch: env.BRANCH,
    actor: env.ACTOR,
    baseBranch: env.BASE_BRANCH,
    repo: env.GITHUB_REPOSITORY,
    importCommand: env.IMPORT_COMMAND || undefined,
    hostModule: env.HOST_MODULE || undefined,
    env: { ...env },
  };
  // Nothing loaded after this point (a host module, a child process) can read the token.
  scrubEnv(env);
  const base64 = Buffer.from(`x-access-token:${token}`).toString('base64');
  let host;
  if (snapshot.hostModule) {
    host = (await import(pathToFileURL(resolve(snapshot.hostModule)).href))
      .default;
  }
  try {
    const result = await runImport({
      ...snapshot,
      token,
      host,
      run: execRunner([token, base64]),
    });
    process.stdout.write(
      result.changed ? 'pull request opened\n' : 'no change, no pull request\n',
    );
  } catch (err) {
    const msg = err instanceof WrapperError ? err.message : 'unexpected error';
    process.stderr.write(`copy-edit import failed: ${msg}\n`);
    process.exitCode = 1;
  }
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  await main();
}
