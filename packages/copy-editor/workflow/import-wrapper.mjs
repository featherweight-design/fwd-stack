// Import wrapper for the copy-editor workflow. Plain Node, no dependencies. Copy it next to the
// workflow file.
//
//   node import-wrapper.mjs import    job A: no token. Re-checks the edits, runs the host's
//                                     applyEdits, writes a patch of the result.
//   node import-wrapper.mjs publish   job B: has the token. Re-validates the patch against a path
//                                     allowlist, applies it to a fresh checkout, pushes a branch and
//                                     opens the pull request.
//
// The real guarantee is that the import job never receives the PR token: host code runs only
// there, and the token exists only in the publish job, which runs on a different runner and
// executes nothing from the import job. The edit text is data. It is never put in a command
// line, a title or a body.

import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { appendFile, lstat, mkdir, open, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Same pattern as BRANCH_PATTERN in the server (src/server/github.ts). A test keeps them equal. */
export const BRANCH_PATTERN = /^copy-edit\/[0-9a-z-]{1,80}$/;
const BASE_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// A key is `<file>:<Export>.<path>` as the walker writes it. Property names are copied as written,
// so spaces are allowed. Control characters and a `..` or leading `/` in the file part are not.
function hasControl(text) {
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (c < 32 || (c >= 127 && c <= 159) || c === 0x2028 || c === 0x2029) {
      return true;
    }
  }
  return false;
}
// A path a patch may touch. No quoting, no spaces: a header with them is refused.
const PATH_PATTERN = /^[A-Za-z0-9_./@-]+$/;
const GLOB_PATTERN = /^[A-Za-z0-9_./@*?-]+$/;

export const LIMITS = {
  /** GitHub caps one workflow_dispatch input value at this many characters. */
  maxInputChars: 65535,
  maxEdits: 1000,
  maxKeyChars: 200,
  maxTextChars: 20000,
  maxPatchBytes: 5 * 1024 * 1024,
  maxFiles: 500,
  timeoutMs: 10 * 60 * 1000,
  maxStdoutBytes: 8 * 1024 * 1024,
};

/** The only variables a git or gh child process gets from the parent. */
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

/** Env for a git or gh child: the allowlist only. */
export function childEnv(env) {
  const out = {};
  for (const name of CHILD_ENV_ALLOW) {
    if (typeof env[name] === 'string') out[name] = env[name];
  }
  return out;
}

export function checkKey(key, limits = LIMITS) {
  if (
    typeof key !== 'string' ||
    key === '' ||
    key.length > limits.maxKeyChars
  ) {
    fail('bad key');
  }
  if (hasControl(key) || key.startsWith('/')) fail('bad key');
  const file = key.split(':')[0];
  if (file.split('/').includes('..')) fail('bad key');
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
      fail('edit must be an object');
    }
    const names = Object.keys(item).sort().join(',');
    if (names !== 'from,key,to') fail('edit must have exactly key, from, to');
    const { key, from, to } = item;
    if (
      typeof key !== 'string' ||
      typeof from !== 'string' ||
      typeof to !== 'string'
    ) {
      fail('edit fields must be strings');
    }
    checkKey(key, limits);
    if (from.length > limits.maxTextChars || to.length > limits.maxTextChars) {
      fail('edit text too large');
    }
    if (seen.has(key)) fail(`duplicate key ${safe(key, 80)}`);
    seen.add(key);
    edits.push({ key, from, to });
  }
  return edits;
}

/** Row checks against the checked-out base: unknown, read-only, stale, no change, rules. */
export async function checkRows(edits, host) {
  const rows = new Map((await host.listStrings()).map((r) => [r.key, r]));
  for (const e of edits) {
    const row = rows.get(e.key);
    if (!row) fail(`unknown key ${safe(e.key, 80)}`);
    if (row.readOnly) fail(`read-only row ${safe(e.key, 80)}`);
    if (e.from !== row.text) fail(`stale edit ${safe(e.key, 80)}`);
    if (e.to === e.from) fail(`no change ${safe(e.key, 80)}`);
    const reasons = host.validate(row, e.to);
    if (!Array.isArray(reasons) || reasons.length !== 0) {
      fail(`rule failure ${safe(e.key, 80)}`);
    }
  }
}

/**
 * Load the host module. Controlled messages only: no stack, no path. It must export, as default or
 * as named exports, listStrings, validate and applyEdits as functions.
 */
export async function loadHost(modulePath, importer = (url) => import(url)) {
  if (typeof modulePath !== 'string' || modulePath === '') {
    fail('HOST_MODULE is required');
  }
  let mod;
  try {
    mod = await importer(pathToFileURL(resolve(modulePath)).href);
  } catch {
    fail('host module could not be loaded');
  }
  const host =
    mod?.default && typeof mod.default === 'object' ? mod.default : mod;
  for (const name of ['listStrings', 'validate', 'applyEdits']) {
    if (typeof host?.[name] !== 'function') {
      fail('host module must export listStrings, validate and applyEdits');
    }
  }
  return host;
}

/**
 * Pull request title and body. The file list and line counts come from the validated patch; the
 * keys are the dispatched ones, sanitized. Never the edit text.
 */
export function prText({ branch, actor, edits, files = [], added, removed }) {
  const n = edits.length;
  const title = `copy-edit: ${n} edit${n === 1 ? '' : 's'} (${branch})`;
  const shown = edits.slice(0, 20).map((e) => `- \`${safe(e.key, 80)}\``);
  const more = n > 20 ? [`- and ${n - 20} more`] : [];
  const changed = files.slice(0, 20).map((f) => `- \`${safe(f, 120)}\``);
  const moreFiles =
    files.length > 20 ? [`- and ${files.length - 20} more`] : [];
  const counts =
    typeof added === 'number' && typeof removed === 'number'
      ? [`Patch: +${added} -${removed} lines`]
      : [];
  const body = [
    `Copy edit submitted by ${safe(actor, 64) || 'unknown'}.`,
    '',
    `Branch: ${branch}`,
    `Edits dispatched: ${n}`,
    `Files changed: ${files.length}`,
    ...counts,
    '',
    'The file list and line counts come from the validated patch. Edits dispatched is the count',
    'the editor sent. The patch is checked only for path and shape: its content is not compared',
    'with the edits, so review the diff.',
    '',
    'Files in the patch:',
    ...changed,
    ...moreFiles,
    '',
    'Dispatched keys:',
    ...shown,
    ...more,
    '',
    'The new text is in the commit. Review the diff.',
  ].join('\n');
  return { title, body };
}

/** Allowlist globs: `*` is one path segment, `**` crosses segments. Required, never empty. */
export function parseCopyPaths(value) {
  if (typeof value !== 'string' || value.includes('REPLACE_ME')) {
    fail('COPY_PATHS is required');
  }
  const globs = value
    .split(/[\n,]/)
    .map((g) => g.trim())
    .filter((g) => g !== '');
  if (globs.length === 0) fail('COPY_PATHS is required');
  return globs.map((g) => {
    if (
      !GLOB_PATTERN.test(g) ||
      g.startsWith('/') ||
      g.split('/').some((s) => s === '..' || s === '.')
    ) {
      fail('COPY_PATHS has a bad glob');
    }
    let re = '';
    for (let i = 0; i < g.length; i++) {
      const c = g[i];
      if (c === '*' && g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else if (c === '*') re += '[^/]*';
      else if (c === '?') re += '[^/]';
      else re += c.replace(/[.\\^$+(){}|[\]-]/g, '\\$&');
    }
    return new RegExp(`^${re}$`);
  });
}

/** True when a path is safe to touch and matches the allowlist. */
export function pathAllowed(path, globs) {
  if (!PATH_PATTERN.test(path) || path.startsWith('/')) return false;
  const segments = path.split('/');
  for (const s of segments) {
    if (s === '' || s === '.' || s === '..') return false;
    // .git, .github, .gitattributes, .gitmodules and friends are never copy files.
    if (s.toLowerCase().startsWith('.git')) return false;
  }
  return globs.some((re) => re.test(path));
}

const FILE_HEADER = /^diff --git a\/(\S+) b\/(\S+)$/;
const INDEX_LINE = /^index [0-9a-f]{7,64}\.\.[0-9a-f]{7,64}( 100644)?$/;
const NO_NEWLINE = '\\ No newline at end of file';
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;

/**
 * Check a patch made by `git diff --binary --no-renames` and return the paths it touches plus the
 * added and removed line counts. The whole patch is parsed, not scanned: every file header, every
 * `---`/`+++` line and every hunk line count must fit, so text that looks like a header can only
 * ever be hunk content. Refuses renames, copies, mode changes, symlinks, submodules, binary
 * patches, quoted or odd paths, any path outside the allowlist, anything under .git or .github,
 * and any data after a complete hunk that is not the next file.
 */
export function parsePatchDetailed(text, copyPaths, limits = LIMITS) {
  if (typeof text !== 'string' || text.trim() === '') fail('patch is empty');
  if (Buffer.byteLength(text) > limits.maxPatchBytes) fail('patch too large');
  const globs = Array.isArray(copyPaths)
    ? copyPaths
    : parseCopyPaths(copyPaths);
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const paths = [];
  let added = 0;
  let removed = 0;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i++];
    if (!line.startsWith('diff --git ')) {
      fail(
        paths.length === 0 ? 'patch is malformed' : 'patch has trailing data',
      );
    }
    const m = FILE_HEADER.exec(line);
    if (!m) fail('patch has an unsupported path');
    if (m[1] !== m[2]) fail('patch has a rename');
    const path = m[1];
    if (!pathAllowed(path, globs)) {
      fail(`patch path not allowed ${safe(path, 80)}`);
    }
    if (paths.includes(path)) fail('patch repeats a path');
    paths.push(path);
    if (paths.length > limits.maxFiles) fail('patch touches too many files');

    let kind = 'modify';
    while (
      i < lines.length &&
      !lines[i].startsWith('--- ') &&
      !lines[i].startsWith('diff --git ')
    ) {
      const h = lines[i++];
      if (h === 'new file mode 100644') kind = 'new';
      else if (h === 'deleted file mode 100644') kind = 'delete';
      else if (!INDEX_LINE.test(h)) fail('patch has an unsupported change');
    }
    if (i >= lines.length || lines[i].startsWith('diff --git ')) {
      // No content lines: only an empty file can be created or deleted this way.
      if (kind === 'modify') fail('patch has no hunks');
      continue;
    }
    const minus = lines[i++];
    const plus = lines[i++] ?? '';
    const wantMinus = kind === 'new' ? '--- /dev/null' : `--- a/${path}`;
    const wantPlus = kind === 'delete' ? '+++ /dev/null' : `+++ b/${path}`;
    if (minus !== wantMinus || plus !== wantPlus) {
      fail('patch file header does not match its path');
    }
    let hunks = 0;
    while (i < lines.length && lines[i].startsWith('@@')) {
      const h = HUNK.exec(lines[i++]);
      if (!h) fail('patch has a bad hunk');
      let oldLeft = h[2] === undefined ? 1 : Number(h[2]);
      let newLeft = h[4] === undefined ? 1 : Number(h[4]);
      while (oldLeft > 0 || newLeft > 0) {
        const l = lines[i++];
        if (l === undefined) fail('patch hunk is short');
        if (l === NO_NEWLINE) continue;
        const c = l[0];
        if (c === ' ') {
          oldLeft--;
          newLeft--;
        } else if (c === '-') {
          oldLeft--;
          removed++;
        } else if (c === '+') {
          newLeft--;
          added++;
        } else {
          fail('patch hunk is malformed');
        }
        if (oldLeft < 0 || newLeft < 0) fail('patch hunk is malformed');
      }
      while (i < lines.length && lines[i] === NO_NEWLINE) i++;
      hunks++;
    }
    if (hunks === 0) fail('patch has no hunks');
  }
  if (paths.length === 0) fail('patch is empty');
  return { paths, added, removed };
}

/** The paths a valid patch touches. See parsePatchDetailed. */
export function parsePatch(text, copyPaths, limits = LIMITS) {
  return parsePatchDetailed(text, copyPaths, limits).paths;
}

function gitEnv(env) {
  return {
    ...childEnv(env),
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
}

function authEnv(env, token) {
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return {
    ...gitEnv(env),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    GH_TOKEN: token,
    GH_PROMPT_DISABLED: '1',
  };
}

function checkCommon({ branch, baseBranch }) {
  if (typeof branch !== 'string' || !BRANCH_PATTERN.test(branch)) {
    fail('branch is not allowed');
  }
  if (typeof baseBranch !== 'string' || !BASE_PATTERN.test(baseBranch)) {
    fail('base branch is not allowed');
  }
}

async function writeOutput(env, changed) {
  if (env.GITHUB_OUTPUT) {
    await appendFile(
      env.GITHUB_OUTPUT,
      `changed=${changed ? 'true' : 'false'}\n`,
    );
  }
}

/**
 * Job A. No token is read or needed. opts.run(cmd, args, env) -> Promise<string> runs every git
 * command with an explicit env. Writes the patch to opts.patchOut when anything changed.
 */
export async function runImportStep(opts) {
  const { editsJson, host, run, patchOut, copyPaths } = opts;
  const limits = opts.limits ?? LIMITS;
  const env = opts.env ?? {};
  checkCommon(opts);
  if (typeof run !== 'function') fail('runner is missing');
  if (typeof patchOut !== 'string' || patchOut === '')
    fail('PATCH_OUT is required');
  const globs = parseCopyPaths(copyPaths);
  const edits = parseEdits(editsJson, limits);
  if (
    typeof host?.listStrings !== 'function' ||
    typeof host.validate !== 'function' ||
    typeof host.applyEdits !== 'function'
  ) {
    fail('host module must export listStrings, validate and applyEdits');
  }
  const git = gitEnv(env);

  await checkRows(edits, host);
  await host.applyEdits(edits);

  await run('git', ['add', '-A'], git);
  const names = await run(
    'git',
    ['diff', '--cached', '--name-only', '-z'],
    git,
    STRICT,
  );
  if (names === '') {
    await writeOutput(env, false);
    return { changed: false };
  }
  await mkdir(dirname(patchOut), { recursive: true });
  await run(
    'git',
    ['diff', '--cached', '--binary', '--no-renames', `--output=${patchOut}`],
    git,
  );
  // Fail early in the import job; the publish job checks again.
  parsePatch(await readFile(patchOut, 'utf8'), globs, limits);
  await writeOutput(env, true);
  return { changed: true };
}

const STRICT = { strict: true };

/** Open without following a symlink, check the opened file, read from that descriptor. */
async function readPatchFile(path, limits) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    fail('patch file is not a regular file');
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) fail('patch file is not a regular file');
    if (info.size > limits.maxPatchBytes) fail('patch too large');
    const buf = Buffer.alloc(limits.maxPatchBytes + 1);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead > limits.maxPatchBytes) fail('patch too large');
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Job B. Runs on a fresh checkout and executes nothing from job A: it reads the patch as text,
 * re-validates it, applies it with git and commits only the validated paths.
 */
export async function runPublishStep(opts) {
  const { editsJson, branch, baseBranch, repo, actor, token, run } = opts;
  const { patchFile, copyPaths } = opts;
  const limits = opts.limits ?? LIMITS;
  const env = opts.env ?? {};
  checkCommon(opts);
  if (typeof repo !== 'string' || !REPO_PATTERN.test(repo)) {
    fail('repository is not allowed');
  }
  if (repo.split('/').some((s) => s === '.' || s === '..')) {
    fail('repository is not allowed');
  }
  if (typeof actor !== 'string') fail('actor is missing');
  if (typeof token !== 'string' || token === '') fail('token is missing');
  if (typeof run !== 'function') fail('runner is missing');
  if (typeof patchFile !== 'string' || patchFile === '') {
    fail('PATCH_FILE is required');
  }
  const globs = parseCopyPaths(copyPaths);
  const edits = parseEdits(editsJson, limits);
  const patch = parsePatchDetailed(
    await readPatchFile(patchFile, limits),
    globs,
    limits,
  );
  const paths = patch.paths;
  const cwd = opts.cwd ?? process.cwd();

  // Every git call here ignores repo hooks and signing config, including checkout.
  const git = gitEnv(env);
  const net = authEnv(env, token);
  const quiet = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'commit.gpgsign=false',
  ];
  const g = (...args) => run('git', [...quiet, ...args], git);
  // status and diff output is checked, so an overflow is an error and not a silent cut.
  const gStrict = (...args) => run('git', [...quiet, ...args], git, STRICT);

  await g('checkout', '-b', branch);
  // A tracked path that is a symlink, a submodule or executable is refused before anything is
  // applied. An absent path is a new file.
  const tracked = await gStrict('ls-files', '-s', '-z', '--', ...paths);
  for (const entry of tracked.split('\0').filter((e) => e !== '')) {
    if (entry.split(' ')[0] !== '100644')
      fail('patch targets a non-regular path');
  }
  await g('apply', '--whitespace=nowarn', '--', patchFile);
  // The working tree must hold exactly the validated paths and nothing else, tracked or not.
  const changedPaths = (
    await gStrict('status', '--porcelain=v1', '-z', '--untracked-files=all')
  )
    .split('\0')
    .filter((e) => e !== '')
    .map((e) => e.slice(3));
  if (changedPaths.length === 0) fail('applied patch changed nothing');
  if (
    changedPaths.length !== paths.length ||
    changedPaths.some((p) => !paths.includes(p))
  ) {
    fail('applied patch touched unexpected paths');
  }
  await g('add', '--', ...paths);
  const staged = (await gStrict('diff', '--cached', '--name-only', '-z'))
    .split('\0')
    .filter((p) => p !== '');
  if (
    staged.length !== paths.length ||
    staged.some((p) => !paths.includes(p))
  ) {
    fail('applied patch touched unexpected paths');
  }
  // Only regular files: every staged mode is 100644, or 000000 for a deletion.
  const raw = (await gStrict('diff', '--cached', '--raw', '--no-renames', '-z'))
    .split('\0')
    .filter((e) => e !== '');
  const modes = new Map();
  for (let k = 0; k + 1 < raw.length; k += 2) {
    const m = /^:(\d{6}) (\d{6}) \S+ \S+ [A-Z]$/.exec(raw[k]);
    if (
      !m ||
      !['100644', '000000'].includes(m[1]) ||
      !['100644', '000000'].includes(m[2])
    ) {
      fail('patch changes a file type or mode');
    }
    modes.set(raw[k + 1], m[2]);
  }
  for (const path of paths) {
    const mode = modes.get(path);
    if (mode === undefined) fail('applied patch touched unexpected paths');
    if (mode === '000000') continue;
    const info = await lstat(resolve(cwd, path)).catch(() => null);
    if (!info || !info.isFile()) fail('patch targets a non-regular path');
  }

  const { title, body } = prText({
    branch,
    actor,
    edits,
    files: paths,
    added: patch.added,
    removed: patch.removed,
  });
  await run(
    'git',
    [
      ...quiet,
      '-c',
      'user.name=copy-editor',
      '-c',
      'user.email=copy-editor@users.noreply.github.com',
      'commit',
      '--no-verify',
      '-m',
      title,
    ],
    git,
  );
  await run(
    'git',
    [
      ...quiet,
      'push',
      '--no-verify',
      `https://github.com/${repo}.git`,
      `HEAD:refs/heads/${branch}`,
    ],
    net,
  );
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

/**
 * Real runner. stderr is never captured, so it cannot reach an error or a log. The child leads its
 * own process group; past the timeout the whole group is killed and the promise settles at once,
 * so a grandchild that holds stdout open cannot keep it pending. stdout is kept up to a cap; the
 * rest is dropped, unless the call is strict (status and diff), where overflow is an error.
 */
export function execRunner(options = {}) {
  const timeoutMs = options.timeoutMs ?? LIMITS.timeoutMs;
  const maxStdout = options.maxStdoutBytes ?? LIMITS.maxStdoutBytes;
  return (cmd, args, env, callOptions = {}) =>
    new Promise((resolveRun, reject) => {
      const child = spawn(cmd, args, {
        env,
        cwd: options.cwd,
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const chunks = [];
      let size = 0;
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const stop = (message) => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
        child.stdout.destroy();
        done(reject, new WrapperError(message));
      };
      const timer = setTimeout(() => stop(`${cmd} timed out`), timeoutMs);
      child.stdout.on('data', (d) => {
        if (callOptions.strict && size + d.length > maxStdout) {
          stop(`${cmd} ${args[0] ?? ''} output too large`);
        } else if (size < maxStdout) {
          chunks.push(d);
          size += d.length;
        }
      });
      child.on('error', () => {
        done(reject, new WrapperError(`${cmd} could not start`));
      });
      child.on('close', (code, signal) => {
        if (code !== 0) {
          const how = signal ? `signal ${signal}` : `exit ${code}`;
          done(
            reject,
            new WrapperError(`${cmd} ${args[0] ?? ''} failed (${how})`),
          );
        } else {
          done(resolveRun, Buffer.concat(chunks).toString('utf8'));
        }
      });
    });
}

async function main(mode) {
  const env = process.env;
  try {
    const common = {
      editsJson: env.EDITS,
      branch: env.BRANCH,
      baseBranch: env.BASE_BRANCH,
      copyPaths: env.COPY_PATHS,
      env: { ...env },
      run: execRunner(),
    };
    if (mode === 'import') {
      const host = await loadHost(env.HOST_MODULE);
      const result = await runImportStep({
        ...common,
        host,
        patchOut: env.PATCH_OUT,
      });
      process.stdout.write(result.changed ? 'patch written\n' : 'no change\n');
    } else if (mode === 'publish') {
      const result = await runPublishStep({
        ...common,
        actor: env.ACTOR,
        repo: env.GITHUB_REPOSITORY,
        token: env.PR_TOKEN ?? '',
        patchFile: env.PATCH_FILE,
      });
      process.stdout.write(
        result.changed ? 'pull request opened\n' : 'no change\n',
      );
    } else {
      fail('mode must be import or publish');
    }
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
  await main(process.argv[2]);
}
