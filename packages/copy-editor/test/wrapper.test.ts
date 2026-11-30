import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { CopyString } from '../src/core/types.ts';
import { BRANCH_PATTERN as SERVER_BRANCH } from '../src/server/github.ts';
import { newBranch } from '../src/server/submit.ts';
import {
  BRANCH_PATTERN,
  childEnv,
  execRunner,
  LIMITS,
  loadHost,
  parseCopyPaths,
  parseEdits,
  parsePatch,
  prText,
  runImportStep,
  runPublishStep,
  type Runner,
  type WrapperHost,
} from '../workflow/import-wrapper.mjs';

const TOKEN = 'tok-secret-123';
const OTHER = 'other-secret-456';
const BRANCH = 'copy-edit/abc123-ff00';
const edit = { key: 'copy/a:Home.title', from: 'Hello', to: 'Hi' };
const PATHS = 'copy/**/*.ts, copy/*.ts';

const scratch = await mkdtemp(join(tmpdir(), 'wrapper-test-'));
after(() => rm(scratch, { recursive: true, force: true }));

const PATCH = [
  'diff --git a/copy/a.ts b/copy/a.ts',
  'index 1111111..2222222 100644',
  '--- a/copy/a.ts',
  '+++ b/copy/a.ts',
  '@@ -1 +1 @@',
  '-old',
  '+new',
  '',
].join('\n');

const parentEnv = {
  PATH: '/usr/bin',
  HOME: '/home/runner',
  PR_TOKEN: TOKEN,
  GITHUB_TOKEN: OTHER,
  NPM_TOKEN: 'npm-secret',
};

type Call = { cmd: string; args: string[]; env: Record<string, string> };

function fakeRun(opts: { names?: string; patch?: string } = {}) {
  const calls: Call[] = [];
  const run: Runner = async (cmd, args, env) => {
    calls.push({ cmd, args, env });
    const out = args.find((a) => a.startsWith('--output='));
    if (out)
      await writeFile(out.slice('--output='.length), opts.patch ?? PATCH);
    if (cmd === 'git' && args.includes('--name-only')) return opts.names ?? '';
    return '';
  };
  return { run, calls };
}

const rows: CopyString[] = [
  {
    key: edit.key,
    file: 'a.ts',
    text: 'Hello',
    fills: [],
    context: 'a',
    readOnly: false,
  },
  {
    key: 'ro',
    file: 'a.ts',
    text: 'Fixed',
    fills: [],
    context: 'a',
    readOnly: true,
    readOnlyReason: 'function',
  },
];

function makeHost(over: Partial<WrapperHost> = {}) {
  const applied: unknown[] = [];
  const host: WrapperHost = {
    listStrings: async () => rows,
    validate: () => [],
    applyEdits: async (e) => (applied.push(e), { files: 1, edits: e.length }),
    ...over,
  };
  return { host, applied };
}

async function importOpts(over: Record<string, unknown> = {}) {
  const f = fakeRun({ names: 'copy/a.ts\0' });
  const h = makeHost();
  const dir = await mkdtemp(join(scratch, 'imp-'));
  return {
    f,
    h,
    dir,
    opts: {
      editsJson: JSON.stringify([edit]),
      branch: BRANCH,
      baseBranch: 'main',
      copyPaths: PATHS,
      patchOut: join(dir, 'out', 'copy-edit.patch'),
      host: h.host,
      run: f.run,
      env: { ...parentEnv, GITHUB_OUTPUT: join(dir, 'gh-output') },
      ...over,
    },
  };
}

async function publishOpts(over: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(scratch, 'pub-'));
  const patchFile = join(dir, 'copy-edit.patch');
  await writeFile(patchFile, PATCH);
  const f = fakeRun({ names: 'copy/a.ts\0' });
  return {
    f,
    opts: {
      editsJson: JSON.stringify([edit]),
      branch: BRANCH,
      baseBranch: 'main',
      repo: 'org/app',
      actor: 'ed1',
      token: TOKEN,
      copyPaths: PATHS,
      patchFile,
      env: parentEnv,
      run: f.run,
      ...over,
    },
  };
}

// Branch, base, repo and token checks.

test('rejects a branch outside the allowed pattern, before anything runs', async () => {
  for (const b of [
    'main',
    'copy-edit/',
    'copy-edit/A',
    'copy-edit/a;rm',
    'copy-edit/a b',
    'copy-edit/a\nb',
    'x/copy-edit/a',
    '-copy-edit/a',
    `copy-edit/${'a'.repeat(81)}`,
    undefined,
  ]) {
    const { f, h, opts } = await importOpts({ branch: b });
    await assert.rejects(runImportStep(opts), {
      message: 'branch is not allowed',
    });
    assert.equal(f.calls.length, 0);
    assert.equal(h.applied.length, 0);
    const p = await publishOpts({ branch: b });
    await assert.rejects(runPublishStep(p.opts), {
      message: 'branch is not allowed',
    });
    assert.equal(p.f.calls.length, 0);
  }
});

test('the wrapper and the server share one branch pattern', () => {
  assert.equal(BRANCH_PATTERN.source, SERVER_BRANCH.source);
  for (let i = 0; i < 200; i++) {
    const b = newBranch();
    assert.ok(BRANCH_PATTERN.test(b), b);
    assert.ok(SERVER_BRANCH.test(b), b);
  }
  const long = `copy-edit/${'a'.repeat(81)}`;
  assert.ok(!BRANCH_PATTERN.test(long));
  assert.ok(!SERVER_BRANCH.test(long));
});

test('publish rejects a bad base branch, repo, actor, token and patch file', async () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ baseBranch: '--upload-pack=x' }, 'base branch is not allowed'],
    [{ baseBranch: 'a b' }, 'base branch is not allowed'],
    [{ repo: 'org/app; x' }, 'repository is not allowed'],
    [{ repo: 'org/..' }, 'repository is not allowed'],
    [{ repo: './app' }, 'repository is not allowed'],
    [{ actor: undefined }, 'actor is missing'],
    [{ token: '' }, 'token is missing'],
    [{ patchFile: '' }, 'PATCH_FILE is required'],
    [{ copyPaths: 'REPLACE_ME' }, 'COPY_PATHS is required'],
  ];
  for (const [over, message] of cases) {
    const { f, opts } = await publishOpts(over);
    await assert.rejects(runPublishStep(opts), { message });
    assert.equal(f.calls.length, 0);
  }
});

// Edit shapes, keys, limits.

test('rejects malformed edit shapes with the exact message', () => {
  const cases: [string, string][] = [
    ['not json', 'edits are not JSON'],
    ['{}', 'edits must be an array'],
    ['[]', 'no edits'],
    ['[1]', 'edit must be an object'],
    ['[null]', 'edit must be an object'],
    ['[[]]', 'edit must be an object'],
    [
      JSON.stringify([{ key: 'a', from: 'b' }]),
      'edit must have exactly key, from, to',
    ],
    [
      JSON.stringify([{ key: 'a', from: 'b', to: 'c', extra: 'd' }]),
      'edit must have exactly key, from, to',
    ],
    [
      JSON.stringify([{ key: 'a', from: 'b', to: 1 }]),
      'edit fields must be strings',
    ],
    [JSON.stringify([{ key: '', from: 'b', to: 'c' }]), 'bad key'],
    ['', 'no edits'],
  ];
  for (const [input, message] of cases) {
    assert.throws(() => parseEdits(input), { message });
  }
});

test('keys: control characters, a leading slash and dot-dot are rejected', () => {
  const bad = [
    'a\nb',
    'a\u0000b',
    'a\u2028b',
    '/etc/x:a',
    '../x:a',
    'copy/../b:x',
    'k'.repeat(LIMITS.maxKeyChars + 1),
  ];
  for (const key of bad) {
    assert.throws(
      () => parseEdits(JSON.stringify([{ key, from: 'a', to: 'b' }])),
      {
        message: 'bad key',
      },
    );
  }
  const good = [
    'copy/a:Home.title',
    'copy/a:Home.[0]',
    'copy/a:Home.a\\.b',
    'copy/a:Home.with space',
    'copy/a:Home.dash-ed',
    'copy/a:Home.0',
  ];
  for (const key of good) {
    assert.equal(
      parseEdits(JSON.stringify([{ key, from: 'a', to: 'b' }]))[0]!.key,
      key,
    );
  }
});

test('rejects duplicate keys', () => {
  const dup = JSON.stringify([edit, { ...edit, to: 'Yo' }]);
  assert.throws(() => parseEdits(dup), {
    message: `duplicate key ${edit.key}`,
  });
});

test('rejects oversize input, count and text', () => {
  assert.throws(() => parseEdits('x'.repeat(LIMITS.maxInputChars + 1)), {
    message: 'edits input too large',
  });
  const many = Array.from({ length: LIMITS.maxEdits + 1 }, (_, i) => ({
    key: `k${i}`,
    from: 'a',
    to: 'b',
  }));
  assert.throws(() => parseEdits(JSON.stringify(many)), {
    message: 'too many edits',
  });
  const big = [
    { key: 'k', from: 'a', to: 'x'.repeat(LIMITS.maxTextChars + 1) },
  ];
  assert.throws(() => parseEdits(JSON.stringify(big)), {
    message: 'edit text too large',
  });
});

// Host module.

test('loadHost requires a path and all three functions', async () => {
  await assert.rejects(loadHost(undefined), {
    message: 'HOST_MODULE is required',
  });
  await assert.rejects(loadHost(''), { message: 'HOST_MODULE is required' });
  const partial = [
    { listStrings() {}, validate() {} },
    { listStrings() {}, applyEdits() {} },
    { validate() {}, applyEdits() {} },
    { listStrings() {}, validate() {}, applyEdits: 'no' },
    {},
  ];
  for (const mod of partial) {
    await assert.rejects(
      loadHost('x.mjs', async () => mod),
      {
        message: 'host module must export listStrings, validate and applyEdits',
      },
    );
    await assert.rejects(
      loadHost('x.mjs', async () => ({ default: mod })),
      {
        message: 'host module must export listStrings, validate and applyEdits',
      },
    );
  }
  const full = { listStrings() {}, validate() {}, applyEdits() {} };
  assert.equal(await loadHost('x.mjs', async () => full), full);
  assert.equal(await loadHost('x.mjs', async () => ({ default: full })), full);
});

test('a host module that fails to load gives a controlled message with no path or stack', async () => {
  const bad = join(scratch, 'broken-host.mjs');
  await writeFile(bad, 'throw new Error("boom at " + import.meta.url);\n');
  await assert.rejects(loadHost(bad), {
    message: 'host module could not be loaded',
  });
  await assert.rejects(loadHost(join(scratch, 'missing.mjs')), {
    message: 'host module could not be loaded',
  });
  const ok = join(scratch, 'ok-host.mjs');
  await writeFile(
    ok,
    'export default { listStrings: async () => [], validate: () => [], applyEdits: async () => ({ files: 0, edits: 0 }) };\n',
  );
  assert.equal(typeof (await loadHost(ok)).applyEdits, 'function');
});

// Import step (job A, no token).

test('import: rejects edits that fail the row checks, nothing is applied', async () => {
  const cases: [unknown[], string][] = [
    [[{ key: 'zz', from: 'a', to: 'b' }], 'unknown key zz'],
    [[{ key: 'ro', from: 'Fixed', to: 'b' }], 'read-only row ro'],
    [[{ key: edit.key, from: 'Old', to: 'b' }], `stale edit ${edit.key}`],
    [[{ key: edit.key, from: 'Hello', to: 'Hello' }], `no change ${edit.key}`],
  ];
  for (const [list, message] of cases) {
    const { h, opts } = await importOpts({ editsJson: JSON.stringify(list) });
    await assert.rejects(runImportStep(opts), { message });
    assert.equal(h.applied.length, 0);
  }
  for (const bad of [['nope'], 'nope', undefined, null]) {
    const h = makeHost({ validate: () => bad as unknown as string[] });
    const { opts } = await importOpts({ host: h.host });
    await assert.rejects(runImportStep(opts), {
      message: `rule failure ${edit.key}`,
    });
    assert.equal(h.applied.length, 0);
  }
});

test('import: partial host exports are refused', async () => {
  const { opts } = await importOpts({
    host: { listStrings: async () => rows },
  });
  await assert.rejects(runImportStep(opts), {
    message: 'host module must export listStrings, validate and applyEdits',
  });
});

test('import: writes a patch, never sees the token, never commits', async () => {
  const { f, h, dir, opts } = await importOpts();
  const res = await runImportStep(opts);
  assert.deepEqual(res, { changed: true });
  assert.equal(h.applied.length, 1);
  assert.equal(await readFile(opts.patchOut, 'utf8'), PATCH);
  assert.equal(
    await readFile(join(dir, 'gh-output'), 'utf8'),
    'changed=true\n',
  );
  for (const c of f.calls) {
    assert.equal(c.cmd, 'git');
    assert.ok(!JSON.stringify(c.env).includes(TOKEN));
    assert.ok(!JSON.stringify(c.env).includes(OTHER));
    assert.ok(!['commit', 'push', 'fetch'].includes(c.args[0]!));
  }
});

test('import: no change writes no patch', async () => {
  const f = fakeRun({ names: '' });
  const { dir, opts } = await importOpts({ run: f.run });
  const res = await runImportStep(opts);
  assert.deepEqual(res, { changed: false });
  assert.equal(
    await readFile(join(dir, 'gh-output'), 'utf8'),
    'changed=false\n',
  );
  await assert.rejects(readFile(opts.patchOut, 'utf8'));
  assert.ok(
    !f.calls.some((c) => c.args.some((a) => a.startsWith('--output='))),
  );
});

test('import: a patch outside the allowlist fails in the import job', async () => {
  const bad = PATCH.replaceAll('copy/a.ts', '.github/workflows/x.yml');
  const f = fakeRun({ names: 'x', patch: bad });
  const { opts } = await importOpts({ run: f.run });
  await assert.rejects(runImportStep(opts), {
    message: 'patch path not allowed .github/workflows/x.yml',
  });
});

// Patch validation.

const hdr = (path: string) => `diff --git a/${path} b/${path}`;
const mk = (...lines: string[]) => `${lines.join('\n')}\n`;

test('parsePatch accepts an allowed change and returns its paths', () => {
  assert.deepEqual(parsePatch(PATCH, PATHS), ['copy/a.ts']);
  const created = mk(
    hdr('copy/n.ts'),
    'new file mode 100644',
    'index 0000000..2222222',
    '--- /dev/null',
    '+++ b/copy/n.ts',
    '@@ -0,0 +1 @@',
    '+x',
  );
  assert.deepEqual(parsePatch(created, PATHS), ['copy/n.ts']);
  const removed = mk(
    hdr('copy/d.ts'),
    'deleted file mode 100644',
    'index 1111111..0000000',
    '--- a/copy/d.ts',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-x',
  );
  assert.deepEqual(parsePatch(removed, PATHS), ['copy/d.ts']);
});

test('parsePatch treats hunk text as data, not as headers', () => {
  const tricky = mk(
    hdr('copy/a.ts'),
    'index 1111111..2222222 100644',
    '--- a/copy/a.ts',
    '+++ b/copy/a.ts',
    '@@ -1 +1,3 @@',
    '-old',
    '+diff --git a/.github/x b/.github/x',
    '+new file mode 120000',
    '+rename from x',
  );
  assert.deepEqual(parsePatch(tricky, PATHS), ['copy/a.ts']);
});

test('parsePatch refuses paths outside the allowlist or under .git and .github', () => {
  const cases: [string, string][] = [
    [
      '.github/workflows/x.yml',
      'patch path not allowed .github/workflows/x.yml',
    ],
    ['.git/config', 'patch path not allowed .git/config'],
    ['copy/.git/hooks/x', 'patch path not allowed copy/.git/hooks/x'],
    ['.gitmodules', 'patch path not allowed .gitmodules'],
    ['copy/.gitattributes', 'patch path not allowed copy/.gitattributes'],
    ['copy/../x.ts', 'patch path not allowed copy/../x.ts'],
    ['src/x.ts', 'patch path not allowed src/x.ts'],
    ['copy/a.js', 'patch path not allowed copy/a.js'],
    ['copy//a.ts', 'patch path not allowed copy//a.ts'],
  ];
  for (const [path, message] of cases) {
    assert.throws(
      () => parsePatch(mk(hdr(path), 'index 1111111..2222222 100644'), PATHS),
      {
        message,
      },
    );
  }
});

test('parsePatch refuses renames, copies, mode changes, symlinks, submodules and binary', () => {
  const at = (...extra: string[]) => mk(hdr('copy/a.ts'), ...extra);
  const unsupported = 'patch has an unsupported change';
  const cases: [string, string][] = [
    [mk('diff --git a/copy/a.ts b/copy/b.ts'), 'patch has a rename'],
    [at('rename from copy/a.ts'), unsupported],
    [at('copy from copy/a.ts'), unsupported],
    [at('similarity index 90%'), unsupported],
    [at('old mode 100644', 'new mode 100755'), unsupported],
    [at('index 1111111..2222222 100755'), unsupported],
    [at('new file mode 100755'), unsupported],
    [at('new file mode 120000'), unsupported],
    [at('new file mode 160000'), unsupported],
    [at('index 1111111..2222222', 'GIT binary patch'), unsupported],
    [at('Binary files a/copy/a.ts and b/copy/a.ts differ'), unsupported],
    [
      mk('diff --git "a/copy/a b.ts" "b/copy/a b.ts"'),
      'patch has an unsupported path',
    ],
    [mk(hdr('copy/a.ts'), hdr('copy/a.ts')), 'patch repeats a path'],
    [mk('--- a/copy/a.ts'), 'patch is malformed'],
    ['', 'patch is empty'],
    ['\n', 'patch is empty'],
  ];
  for (const [patch, message] of cases) {
    assert.throws(() => parsePatch(patch, PATHS), { message });
  }
  assert.throws(() => parsePatch('x'.repeat(LIMITS.maxPatchBytes + 1), PATHS), {
    message: 'patch too large',
  });
});

test('copy path globs: * is one segment, ** crosses, bad globs are refused', () => {
  const g = parseCopyPaths('copy/*.ts\ncopy/**/*.json');
  assert.ok(g.some((re) => re.test('copy/a.ts')));
  assert.ok(!g.some((re) => re.test('copy/x/a.ts')));
  assert.ok(g.some((re) => re.test('copy/x/y/a.json')));
  assert.ok(g.some((re) => re.test('copy/a.json')));
  assert.ok(!g.some((re) => re.test('other/a.ts')));
  assert.ok(!g.some((re) => re.test('copyXa.ts')));
  for (const bad of [
    '',
    '  ',
    'REPLACE_ME',
    '/abs/*.ts',
    '../x',
    'a/../b',
    'a b',
    undefined,
  ]) {
    assert.throws(() => parseCopyPaths(bad), /COPY_PATHS/);
  }
});

// Publish step (job B, token).

test('publish: the token is in the env of push and pr create only', async () => {
  const { f, opts } = await publishOpts();
  const res = await runPublishStep(opts);
  assert.deepEqual(res, { changed: true });
  const withToken = f.calls
    .filter((c) => JSON.stringify(c.env).includes(TOKEN))
    .map(
      (c) => `${c.cmd} ${c.args.find((a) => ['push', 'create'].includes(a))}`,
    );
  assert.deepEqual(withToken, ['git push', 'gh create']);
  for (const c of f.calls) {
    assert.ok(!JSON.stringify(c.env).includes(OTHER));
    assert.ok(!JSON.stringify(c.env).includes('npm-secret'));
    assert.ok(
      !JSON.stringify(c.args).includes(TOKEN),
      'token is never an argument',
    );
  }
});

test('publish: applies the patch, stages only validated paths, no add -A', async () => {
  const { f, opts } = await publishOpts();
  await runPublishStep(opts);
  const lines = f.calls.map((c) => [c.cmd, ...c.args].join(' '));
  assert.ok(!lines.some((l) => /\badd (-A|--all|\.)( |$)/.test(l)));
  assert.ok(lines.some((l) => l === 'git add -- copy/a.ts'));
  assert.ok(
    lines.some((l) => l.startsWith('git apply --whitespace=nowarn -- ')),
  );
  const order = f.calls.map((c) =>
    c.args.find((a) =>
      ['checkout', 'apply', 'add', 'commit', 'push', 'create'].includes(a),
    ),
  );
  assert.deepEqual(order.filter(Boolean), [
    'checkout',
    'apply',
    'add',
    'commit',
    'push',
    'create',
  ]);
});

test('publish: commit and push ignore repo hooks and config', async () => {
  const { f, opts } = await publishOpts();
  await runPublishStep(opts);
  const commit = f.calls.find((c) => c.args.includes('commit'))!;
  const push = f.calls.find((c) => c.args.includes('push'))!;
  for (const c of [commit, push]) {
    assert.ok(c.args.join(' ').includes('-c core.hooksPath=/dev/null'));
    assert.ok(c.args.includes('--no-verify'));
    assert.equal(c.env['GIT_CONFIG_GLOBAL'], '/dev/null');
    assert.equal(c.env['GIT_CONFIG_NOSYSTEM'], '1');
  }
  assert.ok(push.args.includes('https://github.com/org/app.git'));
  assert.ok(push.args.includes(`HEAD:refs/heads/${BRANCH}`));
  assert.ok(!push.args.includes('origin'));
});

test('publish: refuses a bad patch before any git command runs', async () => {
  const dir = await mkdtemp(join(scratch, 'bad-'));
  const patchFile = join(dir, 'p.patch');
  await writeFile(
    patchFile,
    PATCH.replaceAll('copy/a.ts', '.github/workflows/x.yml'),
  );
  const { f, opts } = await publishOpts({ patchFile });
  await assert.rejects(runPublishStep(opts), {
    message: 'patch path not allowed .github/workflows/x.yml',
  });
  assert.equal(f.calls.length, 0);
});

test('publish: fails closed when the applied patch touched other paths', async () => {
  const f = fakeRun({ names: 'copy/a.ts\0copy/extra.ts\0' });
  const { opts } = await publishOpts({ run: f.run });
  await assert.rejects(runPublishStep(opts), {
    message: 'applied patch touched unexpected paths',
  });
  assert.ok(!f.calls.some((c) => c.args.includes('push')));
});

test('publish: nothing staged means no pull request', async () => {
  const f = fakeRun({ names: '' });
  const { opts } = await publishOpts({ run: f.run });
  assert.deepEqual(await runPublishStep(opts), { changed: false });
  assert.ok(!f.calls.some((c) => c.cmd === 'gh' || c.args.includes('push')));
});

test('publish: title and body carry the branch id and never the edit text', async () => {
  const to =
    '$(touch x) `id` ; "q" \'s\' \\ | & > <\nSECRET COPY @someone ${{ secrets.X }}';
  const { f, opts } = await publishOpts({
    editsJson: JSON.stringify([{ key: 'copy/we`ird@key:a', from: 'a', to }]),
    actor: 'ed@1`\n',
  });
  await runPublishStep(opts);
  const pr = f.calls.find((c) => c.cmd === 'gh')!;
  const at = (flag: string) => pr.args[pr.args.indexOf(flag) + 1]!;
  assert.ok(at('--title').includes(BRANCH));
  assert.ok(at('--body').includes(BRANCH));
  assert.equal(at('--head'), BRANCH);
  assert.equal(at('--base'), 'main');
  assert.ok(!at('--body').includes('@'));
  for (const c of f.calls) {
    const all = c.args.join('\n');
    assert.ok(!all.includes('SECRET COPY'));
    assert.ok(!all.includes('touch x'));
  }
  const t = prText({
    branch: BRANCH,
    actor: 'a',
    edits: [edit, { ...edit, key: 'copy/a:k2' }],
  });
  assert.equal(t.title, `copy-edit: 2 edits (${BRANCH})`);
});

// Real child process.

test('the real runner gives a child only the env it is handed', async () => {
  const run = execRunner();
  const out = await run(
    process.execPath,
    ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
    childEnv(parentEnv),
  );
  assert.ok(!out.includes(TOKEN));
  assert.ok(!out.includes(OTHER));
  assert.ok(!out.includes('npm-secret'));
  const seen = JSON.parse(out) as Record<string, string>;
  assert.equal(seen['HOME'], '/home/runner');
  assert.equal(seen['PATH'], '/usr/bin');
});

test('the real runner never puts stderr in an error, and reports the exit code', async () => {
  const run = execRunner();
  await assert.rejects(
    run(
      process.execPath,
      ['-e', `process.stderr.write('${TOKEN}'); process.exit(3)`],
      {},
    ),
    (err: Error) =>
      err.message.endsWith('failed (exit 3)') && !err.message.includes(TOKEN),
  );
});

test('the real runner kills a child past the timeout and survives verbose output', async () => {
  await assert.rejects(
    execRunner({ timeoutMs: 150 })(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 60000)'],
      {},
    ),
    { message: `${process.execPath} timed out` },
  );
  const out = await execRunner({ maxStdoutBytes: 1000 })(
    process.execPath,
    ['-e', "process.stdout.write('x'.repeat(3000000))"],
    {},
  );
  assert.ok(out.length >= 1000 && out.length < 3000000);
});

// Template lint over the YAML text.

const here = dirname(fileURLToPath(import.meta.url));
const yml = await readFile(
  join(here, '../workflow/copy-edit-import.yml'),
  'utf8',
);
const lines = yml.split('\n');
const code = lines.filter((l) => !l.trimStart().startsWith('#')).join('\n');

function jobText(name: string): string {
  const start = lines.findIndex((l) => l === `  ${name}:`);
  assert.ok(start >= 0, `job ${name}`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {0,2}\S/.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function stepsOf(job: string): string[] {
  const out: string[] = [];
  for (const line of job.slice(job.indexOf('    steps:') + 11).split('\n')) {
    if (/^ {6}- /.test(line)) out.push(line);
    else if (out.length > 0) out[out.length - 1] += `\n${line}`;
  }
  return out;
}

function runBodies(): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:- )?run:\s*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    const indent = m[1]!.length;
    let body = m[2]!;
    if (/^[|>]/.test(body)) {
      body = '';
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j]!;
        if (l.trim() !== '' && l.length - l.trimStart().length <= indent) break;
        body += `${l}\n`;
      }
    }
    out.push(body);
  }
  return out;
}

test('template has no github expression inside a run block', () => {
  const bodies = runBodies();
  assert.ok(bodies.length >= 5);
  for (const b of bodies) assert.ok(!b.includes('${{'), b);
  assert.ok(!yml.includes('actions/github-script'));
});

test('template interpolates inputs only in run-name, the concurrency group and env', () => {
  const uses = lines.filter(
    (l) => /\$\{\{\s*inputs\./.test(l) && !l.trimStart().startsWith('#'),
  );
  assert.ok(uses.length >= 5);
  for (const l of uses) {
    assert.ok(
      l === 'run-name: copy-edit ${{ inputs.branch }}' ||
        l === '  group: copy-edit-import-${{ inputs.branch }}' ||
        /^ {10}[A-Z_]+: \$\{\{ inputs\.\w+ \}\}$/.test(l),
      l,
    );
  }
  assert.match(yml, /^run-name: copy-edit \$\{\{ inputs\.branch \}\}$/m);
  assert.match(yml, /cancel-in-progress: false/);
});

test('each job starts with the default-branch guard, before any action', () => {
  for (const name of ['import', 'publish']) {
    const first = stepsOf(jobText(name))[0]!;
    assert.ok(first.includes('run:'), `${name} first step runs a script`);
    assert.ok(!first.includes('uses:'));
    assert.ok(first.includes('REF: ${{ github.ref }}'));
    assert.ok(first.includes('github.event.repository.default_branch'));
    assert.ok(first.includes('refs/heads/$BASE_BRANCH'));
    assert.ok(first.includes('refs/heads/$DEFAULT_BRANCH'));
    assert.ok(first.includes('REPLACE_ME'));
    assert.ok(first.includes('exit 1'));
  }
});

test('placeholders fail loudly and nothing assumes a repo file', () => {
  for (const name of ['NODE_VERSION', 'HOST_MODULE', 'COPY_PATHS']) {
    assert.match(yml, new RegExp(`^  ${name}: REPLACE_ME$`, 'm'));
  }
  assert.match(yml, /node-version: \$\{\{ env\.NODE_VERSION \}\}/);
  assert.ok(!code.includes('.nvmrc'));
  const install = stepsOf(jobText('import')).find((s) =>
    s.includes('name: Install dependencies'),
  )!;
  assert.ok(install.includes('exit 1'));
  assert.ok(!code.includes('IMPORT_COMMAND'));
});

test('the import job never references the token secret; publish does exactly once', () => {
  const imp = jobText('import');
  assert.ok(!imp.includes('secrets.'));
  assert.ok(!imp.includes('PR_TOKEN'));
  assert.ok(!imp.includes('COPY_EDITOR_PR_TOKEN'));
  assert.ok(!/GITHUB_TOKEN|github\.token/.test(imp));
  const secretLines = code.split('\n').filter((l) => l.includes('secrets.'));
  assert.equal(secretLines.length, 1);
  const pub = jobText('publish');
  assert.ok(pub.includes('PR_TOKEN: ${{ secrets.COPY_EDITOR_PR_TOKEN }}'));
  const withToken = stepsOf(pub).filter((s) => s.includes('secrets.'));
  assert.equal(withToken.length, 1);
  assert.ok(withToken[0]!.includes('import-wrapper.mjs publish'));
  assert.ok(stepsOf(imp).some((s) => s.includes('import-wrapper.mjs import')));
});

test('every checkout step sets persist-credentials false', () => {
  for (const name of ['import', 'publish']) {
    const checkouts = stepsOf(jobText(name)).filter((s) =>
      s.includes('actions/checkout@'),
    );
    assert.equal(checkouts.length, 1, name);
    assert.match(checkouts[0]!, /^ {10}persist-credentials: false$/m);
  }
});

test('template is dispatch only, minimal, split in two jobs and pinned', () => {
  assert.ok(!/pull_request_target|workflow_run/.test(code));
  assert.match(yml, /^on:\n {2}workflow_dispatch:/m);
  assert.match(yml, /^permissions:\n {2}contents: read\n/m);
  for (const name of ['import', 'publish']) {
    assert.match(jobText(name), /^ {4}permissions:\n {6}contents: read$/m);
  }
  assert.match(jobText('publish'), /^ {4}needs: import$/m);
  assert.ok(!jobText('import').includes('needs:'));
  const uses = [...code.matchAll(/^\s*- uses: (\S+)$/gm)];
  assert.ok(uses.length >= 6);
  for (const m of uses) assert.match(m[1]!, /@[0-9a-f]{40}$/);
});
