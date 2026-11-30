import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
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
  parsePatchDetailed,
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

function fakeRun(
  opts: { names?: string; patch?: string; raw?: string; ls?: string } = {},
) {
  const calls: Call[] = [];
  const run: Runner = async (cmd, args, env) => {
    calls.push({ cmd, args, env });
    const out = args.find((a) => a.startsWith('--output='));
    if (out)
      await writeFile(out.slice('--output='.length), opts.patch ?? PATCH);
    if (cmd === 'git' && args.includes('--name-only')) return opts.names ?? '';
    if (cmd === 'git' && args.includes('ls-files')) return opts.ls ?? '';
    if (cmd === 'git' && args.includes('--raw')) {
      return (
        opts.raw ??
        (opts.names ?? '')
          .split('\0')
          .filter((p) => p !== '')
          .map((p) => `:100644 100644 aaaaaaa bbbbbbb M\0${p}\0`)
          .join('')
      );
    }
    if (cmd === 'git' && args.includes('status')) {
      return (opts.names ?? '')
        .split('\0')
        .filter((p) => p !== '')
        .map((p) => ` M ${p}\0`)
        .join('');
    }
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
  await mkdir(join(dir, 'copy'), { recursive: true });
  await writeFile(join(dir, 'copy/a.ts'), 'new\n');
  const f = fakeRun({ names: 'copy/a.ts\0' });
  return {
    f,
    opts: {
      cwd: dir,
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
    [`${PATCH}${PATCH}`, 'patch repeats a path'],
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

const EVIL = [
  '--- a/.github/workflows/x.yml',
  '+++ b/.github/workflows/x.yml',
  '@@ -0,0 +1 @@',
  '+evil',
];

test('parsePatch refuses file headers and data after a complete hunk', () => {
  const cases: [string, string][] = [
    [`${PATCH}${EVIL.join('\n')}\n`, 'patch has trailing data'],
    [`${PATCH}junk\n`, 'patch has trailing data'],
    [`${PATCH}+extra\n`, 'patch has trailing data'],
    [`${PATCH}\n`, 'patch has trailing data'],
    [
      PATCH.replace('+++ b/copy/a.ts', '+++ b/.github/workflows/x.yml'),
      'patch file header does not match its path',
    ],
    [
      PATCH.replace('--- a/copy/a.ts', '--- a/copy/other.ts'),
      'patch file header does not match its path',
    ],
    [
      PATCH.replace('--- a/copy/a.ts', '--- /dev/null'),
      'patch file header does not match its path',
    ],
    [
      PATCH.replace('+++ b/copy/a.ts', '+++ /dev/null'),
      'patch file header does not match its path',
    ],
    [PATCH.replace('@@ -1 +1 @@', '@@ -1 +1 junk'), 'patch has a bad hunk'],
    [PATCH.replace('@@ -1 +1 @@', '@@ -1,2 +1 @@'), 'patch hunk is short'],
    [
      PATCH.replace('@@ -1 +1 @@\n-old\n+new\n', '@@ -1 +1 @@\n-old\n'),
      'patch hunk is short',
    ],
    [
      PATCH.replace('-old\n+new\n', '-old\n-old2\n+new\n'),
      'patch hunk is malformed',
    ],
    [PATCH.replace('-old\n', 'old\n'), 'patch hunk is malformed'],
    [PATCH.replace('@@ -1 +1 @@\n-old\n+new\n', ''), 'patch has no hunks'],
  ];
  for (const [patch, message] of cases) {
    assert.throws(() => parsePatch(patch, PATHS), { message }, message);
  }
});

test('parsePatch accepts the exact no-newline marker, mid-hunk or after it, and nothing like it', () => {
  const marker = '\\ No newline at end of file';
  const both = PATCH.replace(
    '-old\n+new\n',
    `-old\n${marker}\n+new\n${marker}\n`,
  );
  assert.deepEqual(parsePatch(both, PATHS), ['copy/a.ts']);
  for (const junk of [
    '\\ other',
    '\\',
    '\\ No newline at end of file ',
    '\\ no newline at end of file',
  ]) {
    assert.throws(() => parsePatch(`${PATCH}${junk}\n`, PATHS), {
      message: 'patch has trailing data',
    });
    assert.throws(
      () => parsePatch(PATCH.replace('-old\n', `-old\n${junk}\n`), PATHS),
      { message: 'patch hunk is malformed' },
    );
  }
});

test('parsePatchDetailed counts added and removed lines and allows the no-newline marker', () => {
  const p = PATCH.replace('+new\n', '+new\n\\ No newline at end of file\n');
  assert.deepEqual(parsePatchDetailed(p, PATHS), {
    paths: ['copy/a.ts'],
    added: 1,
    removed: 1,
  });
  const two = `${PATCH}${PATCH.replaceAll('copy/a.ts', 'copy/b.ts')}`;
  const d = parsePatchDetailed(two, PATHS);
  assert.deepEqual(d.paths, ['copy/a.ts', 'copy/b.ts']);
  assert.equal(d.added, 2);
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
  assert.ok(lines.some((l) => l.endsWith(' add -- copy/a.ts')));
  assert.ok(lines.some((l) => l.includes(' apply --whitespace=nowarn -- ')));
  const order = f.calls.map((c) =>
    c.args.find((a) =>
      [
        'checkout',
        'ls-files',
        'apply',
        'status',
        'add',
        'commit',
        'push',
        'create',
      ].includes(a),
    ),
  );
  assert.deepEqual(order.filter(Boolean), [
    'checkout',
    'ls-files',
    'apply',
    'status',
    'add',
    'commit',
    'push',
    'create',
  ]);
});

test('publish: every git call ignores repo hooks, including checkout', async () => {
  const { f, opts } = await publishOpts();
  await runPublishStep(opts);
  const gits = f.calls.filter((c) => c.cmd === 'git');
  assert.ok(gits.length >= 6);
  for (const c of gits) {
    assert.deepEqual(c.args.slice(0, 2), ['-c', 'core.hooksPath=/dev/null']);
    assert.equal(c.env['GIT_CONFIG_GLOBAL'], '/dev/null');
  }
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

test('publish: an apply that changes nothing is an error, not a silent success', async () => {
  const f = fakeRun({ names: '' });
  const { opts } = await publishOpts({ run: f.run });
  await assert.rejects(runPublishStep(opts), {
    message: 'applied patch changed nothing',
  });
  assert.ok(!f.calls.some((c) => c.cmd === 'gh' || c.args.includes('push')));
});

test('publish: tracked symlinks, submodules and executables are refused before apply', async () => {
  for (const mode of ['120000', '160000', '100755']) {
    const f = fakeRun({
      names: 'copy/a.ts\0',
      ls: `${mode} 1111111111111111111111111111111111111111 0\tcopy/a.ts\0`,
    });
    const { opts } = await publishOpts({ run: f.run });
    await assert.rejects(runPublishStep(opts), {
      message: 'patch targets a non-regular path',
    });
    assert.ok(!f.calls.some((c) => c.args.includes('apply')));
  }
});

test('publish: staged modes other than 100644 or deletion are refused before the commit', async () => {
  for (const raw of [
    ':100644 120000 aaaaaaa bbbbbbb T\0copy/a.ts\0',
    ':100644 100755 aaaaaaa bbbbbbb M\0copy/a.ts\0',
    ':160000 160000 aaaaaaa bbbbbbb M\0copy/a.ts\0',
  ]) {
    const f = fakeRun({ names: 'copy/a.ts\0', raw });
    const { opts } = await publishOpts({ run: f.run });
    await assert.rejects(runPublishStep(opts), {
      message: 'patch changes a file type or mode',
    });
    assert.ok(!f.calls.some((c) => c.args.includes('commit')));
  }
  const missing = fakeRun({ names: 'copy/a.ts\0', raw: '' });
  const { opts } = await publishOpts({ run: missing.run });
  await assert.rejects(runPublishStep(opts), {
    message: 'applied patch touched unexpected paths',
  });
});

test('publish: a path that is a symlink or missing in the working tree is refused', async () => {
  const { f, opts } = await publishOpts();
  const dir = opts.cwd as string;
  await rm(join(dir, 'copy/a.ts'));
  await symlink('/etc/hostname', join(dir, 'copy/a.ts'));
  await assert.rejects(runPublishStep(opts), {
    message: 'patch targets a non-regular path',
  });
  assert.ok(!f.calls.some((c) => c.args.includes('commit')));
  await rm(join(dir, 'copy/a.ts'));
  await assert.rejects(runPublishStep(opts), {
    message: 'patch targets a non-regular path',
  });
});

test('publish: a deletion needs no file on disk', async () => {
  const del = [
    'diff --git a/copy/a.ts b/copy/a.ts',
    'deleted file mode 100644',
    'index 1111111..0000000',
    '--- a/copy/a.ts',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-x',
    '',
  ].join('\n');
  const { opts } = await publishOpts();
  await writeFile(opts.patchFile, del);
  await rm(join(opts.cwd as string, 'copy/a.ts'));
  const fake = fakeRun({
    names: 'copy/a.ts\0',
    raw: ':100644 000000 aaaaaaa 0000000 D\0copy/a.ts\0',
  });
  assert.deepEqual(await runPublishStep({ ...opts, run: fake.run }), {
    changed: true,
  });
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

test('publish: the body counts and file list come from the validated patch', async () => {
  const { f, opts } = await publishOpts();
  await runPublishStep(opts);
  const pr = f.calls.find((c) => c.cmd === 'gh')!;
  const body = pr.args[pr.args.indexOf('--body') + 1]!;
  assert.ok(body.includes('Files changed: 1'));
  assert.ok(body.includes('Patch: +1 -1 lines'));
  assert.ok(body.includes('- `copy/a.ts`'));
  assert.ok(body.includes('Edits dispatched: 1'));
  assert.ok(body.includes('come from the validated patch'));
  assert.ok(body.includes('only for path and shape'));
  assert.ok(body.includes('review the diff'));
  assert.ok(!/content equals|matches the edits/i.test(body));
});

test('publish: the patch file must be a regular file within the size limit', async () => {
  const dir = await mkdtemp(join(scratch, 'lst-'));
  const real = join(dir, 'real.patch');
  await writeFile(real, PATCH);
  const link = join(dir, 'link.patch');
  await symlink(real, link);
  for (const patchFile of [link, dir, join(dir, 'missing.patch')]) {
    const { f, opts } = await publishOpts({ patchFile });
    await assert.rejects(runPublishStep(opts), {
      message: 'patch file is not a regular file',
    });
    assert.equal(f.calls.length, 0);
  }
  const { f, opts } = await publishOpts({
    patchFile: real,
    limits: { ...LIMITS, maxPatchBytes: 10 },
  });
  await assert.rejects(runPublishStep(opts), { message: 'patch too large' });
  assert.equal(f.calls.length, 0);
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

test('a timeout kills grandchildren and does not wait for a stdio-holding one', async () => {
  const dir = await mkdtemp(join(scratch, 'gc-'));
  const marker = join(dir, 'alive');
  const grand = `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'x'), 1500); setInterval(() => {}, 1000)`;
  const parent = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grand)}], { stdio: ['ignore', 'inherit', 'ignore'] }); setInterval(() => {}, 1000)`;
  const started = Date.now();
  await assert.rejects(
    execRunner({ timeoutMs: 200 })(process.execPath, ['-e', parent], {}),
    { message: `${process.execPath} timed out` },
  );
  assert.ok(Date.now() - started < 1400, 'settled at the timeout');
  await new Promise((r) => setTimeout(r, 2200));
  await assert.rejects(readFile(marker, 'utf8'), 'the grandchild was killed');
});

test('a strict call treats stdout overflow as an error; a plain call keeps what fits', async () => {
  const big = ['-e', "process.stdout.write('x'.repeat(3000000))"];
  await assert.rejects(
    execRunner({ maxStdoutBytes: 1000 })(
      process.execPath,
      big,
      {},
      { strict: true },
    ),
    { message: `${process.execPath} -e output too large` },
  );
  const ok = await execRunner({ maxStdoutBytes: 1000 })(
    process.execPath,
    ['-e', "process.stdout.write('x'.repeat(500))"],
    {},
    { strict: true },
  );
  assert.equal(ok.length, 500);
});

// Real git: no fake runner for the git steps. Only the network calls are stubbed.

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
}

async function realRepo() {
  const dir = await mkdtemp(join(scratch, 'repo-'));
  git(dir, 'init', '-q', '-b', 'main');
  await mkdir(join(dir, 'copy'), { recursive: true });
  await writeFile(join(dir, 'copy/a.ts'), 'old\n');
  git(dir, 'add', '-A');
  git(
    dir,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.com',
    'commit',
    '-q',
    '-m',
    'base',
  );
  const pushes: string[][] = [];
  const real = execRunner({ cwd: dir });
  const run: Runner = async (cmd, args, env) => {
    if (cmd === 'gh' || args.includes('push')) {
      pushes.push([cmd, ...args]);
      return '';
    }
    return real(cmd, args, env);
  };
  return { dir, pushes, run };
}

async function realOpts(dir: string, run: Runner, patch: string) {
  const patchFile = join(dir, '..', `p-${Date.now()}-${Math.random()}.patch`);
  await writeFile(patchFile, patch);
  return {
    editsJson: JSON.stringify([edit]),
    branch: BRANCH,
    baseBranch: 'main',
    repo: 'org/app',
    actor: 'ed1',
    token: TOKEN,
    copyPaths: PATHS,
    patchFile,
    cwd: dir,
    env: { PATH: process.env['PATH'], HOME: dir },
    run,
  };
}

test('real git: a valid patch is applied, committed on the branch and pushed', async () => {
  const { dir, pushes, run } = await realRepo();
  const res = await runPublishStep(await realOpts(dir, run, PATCH));
  assert.deepEqual(res, { changed: true });
  assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), BRANCH);
  assert.equal(await readFile(join(dir, 'copy/a.ts'), 'utf8'), 'new\n');
  assert.equal(
    git(dir, 'show', '--name-only', '--format=', 'HEAD').trim(),
    'copy/a.ts',
  );
  assert.equal(git(dir, 'status', '--porcelain').trim(), '');
  assert.deepEqual(
    pushes.map((p) => p[0]),
    ['git', 'gh'],
  );
});

const verbatimPatch = (added: string[]) =>
  [
    'diff --git a/copy/a.ts b/copy/a.ts',
    'index 1111111..2222222 100644',
    '--- a/copy/a.ts',
    '+++ b/copy/a.ts',
    `@@ -1 +1,${added.length} @@`,
    '-old',
    ...added.map((l) => `+${l}`),
    '',
  ].join('\n');

test('real git: shell metacharacters in edit text are written verbatim', async () => {
  const { dir, run } = await realRepo();
  const line = `$(x) \`y\`; "q" 'r' | & > <`;
  const res = await runPublishStep(
    await realOpts(dir, run, verbatimPatch([line])),
  );
  assert.deepEqual(res, { changed: true });
  assert.equal(await readFile(join(dir, 'copy/a.ts'), 'utf8'), `${line}\n`);
});

test('real git: newlines and backticks in edit text are written verbatim', async () => {
  const { dir, run } = await realRepo();
  const lines = ['first `a`', '```', 'third ${y} $(z)'];
  await runPublishStep(await realOpts(dir, run, verbatimPatch(lines)));
  assert.equal(
    await readFile(join(dir, 'copy/a.ts'), 'utf8'),
    `${lines.join('\n')}\n`,
  );
});

const NO_NL = '\\ No newline at end of file';

function commitAll(dir: string, message: string) {
  git(dir, 'add', '-A');
  git(
    dir,
    ...['-c', 'user.name=t', '-c', 'user.email=t@example.com'],
    ...['commit', '-q', '-m', message],
  );
}

test('real git: a file without a trailing newline imports', async () => {
  const { dir, pushes, run } = await realRepo();
  await writeFile(join(dir, 'copy/a.ts'), 'old');
  commitAll(dir, 'nonl');
  const patch = PATCH.replace(
    '-old\n+new\n',
    `-old\n${NO_NL}\n+new\n${NO_NL}\n`,
  );
  const res = await runPublishStep(await realOpts(dir, run, patch));
  assert.deepEqual(res, { changed: true });
  assert.equal(await readFile(join(dir, 'copy/a.ts'), 'utf8'), 'new');
  assert.equal(pushes.length, 2);
  // A file that gains its newline: the marker only after the removed line.
  const second = await realRepo();
  await writeFile(join(second.dir, 'copy/a.ts'), 'old');
  commitAll(second.dir, 'nonl');
  const patch2 = PATCH.replace('-old\n', `-old\n${NO_NL}\n`);
  await runPublishStep(await realOpts(second.dir, second.run, patch2));
  assert.equal(await readFile(join(second.dir, 'copy/a.ts'), 'utf8'), 'new\n');
});

test('real git: a tracked symlink or executable at an allowed path is refused before apply', async () => {
  for (const kind of ['symlink', 'exec']) {
    const { dir, pushes, run } = await realRepo();
    await rm(join(dir, 'copy/a.ts'));
    if (kind === 'symlink') {
      await writeFile(join(dir, 'target.txt'), 'old\n');
      await symlink('../target.txt', join(dir, 'copy/a.ts'));
    } else {
      await writeFile(join(dir, 'copy/a.ts'), 'old\n', { mode: 0o755 });
    }
    commitAll(dir, kind);
    await assert.rejects(runPublishStep(await realOpts(dir, run, PATCH)), {
      message: 'patch targets a non-regular path',
    });
    assert.equal(git(dir, 'status', '--porcelain').trim(), '');
    assert.equal(pushes.length, 0);
    if (kind === 'symlink') {
      assert.equal(await readFile(join(dir, 'target.txt'), 'utf8'), 'old\n');
    }
  }
});

test('real git: a second file block aimed at a workflow is refused and nothing is written', async () => {
  const { dir, pushes, run } = await realRepo();
  const evil = `${PATCH}${EVIL.join('\n')}\n`;
  await assert.rejects(runPublishStep(await realOpts(dir, run, evil)), {
    message: 'patch has trailing data',
  });
  await assert.rejects(readFile(join(dir, '.github/workflows/x.yml'), 'utf8'));
  assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main');
  assert.equal(pushes.length, 0);
});

test('real git: a mismatched +++ header is refused before git runs', async () => {
  const { dir, pushes, run } = await realRepo();
  const bad = PATCH.replace('+++ b/copy/a.ts', '+++ b/.github/workflows/x.yml');
  await assert.rejects(runPublishStep(await realOpts(dir, run, bad)), {
    message: 'patch file header does not match its path',
  });
  await assert.rejects(readFile(join(dir, '.github/workflows/x.yml'), 'utf8'));
  assert.equal(pushes.length, 0);
});

test('real git: a tree with extra changes after apply aborts before the commit', async () => {
  for (const extra of ['copy/extra.ts', '.github/workflows/x.yml']) {
    const { dir, pushes, run: base } = await realRepo();
    const run: Runner = async (cmd, args, env) => {
      const out = await base(cmd, args, env);
      if (cmd === 'git' && args.includes('apply')) {
        await mkdir(dirname(join(dir, extra)), { recursive: true });
        await writeFile(join(dir, extra), 'x\n');
      }
      return out;
    };
    await assert.rejects(runPublishStep(await realOpts(dir, run, PATCH)), {
      message: 'applied patch touched unexpected paths',
    });
    assert.equal(git(dir, 'log', '--format=%s').trim(), 'base');
    assert.equal(pushes.length, 0);
  }
});

// Template lint, over the parsed structure of the YAML text. Indentation does not matter.

const yml = await readFile(
  join(
    dirname(fileURLToPath(import.meta.url)),
    '../workflow/copy-edit-import.yml',
  ),
  'utf8',
);

type Line = { indent: number; text: string };
const all: Line[] = yml
  .split('\n')
  .filter((l) => l.trim() !== '' && !l.trimStart().startsWith('#'))
  .map((l) => ({ indent: l.length - l.trimStart().length, text: l.trim() }));

function childrenOf(lines: Line[], index: number): Line[] {
  const base = lines[index]!.indent;
  const out: Line[] = [];
  for (let i = index + 1; i < lines.length && lines[i]!.indent > base; i++) {
    out.push(lines[i]!);
  }
  return out;
}

function topBlock(name: string): Line[] {
  const i = all.findIndex((l) => l.indent === 0 && l.text === `${name}:`);
  assert.ok(i >= 0, name);
  return childrenOf(all, i);
}

/** Lines directly under a block, one level in. */
function direct(lines: Line[]): string[] {
  const base = lines[0]!.indent;
  return lines.filter((l) => l.indent === base).map((l) => l.text);
}

type Job = { name: string; lines: Line[]; props: string[]; steps: Line[][] };
const jobsBlock = topBlock('jobs');
const jobs: Job[] = [];
for (let i = 0; i < jobsBlock.length; i++) {
  const l = jobsBlock[i]!;
  if (l.indent !== jobsBlock[0]!.indent) continue;
  const lines = childrenOf(jobsBlock, i);
  const stepsAt = lines.findIndex(
    (x) => x.indent === lines[0]!.indent && x.text === 'steps:',
  );
  const items = childrenOf(lines, stepsAt);
  const steps: Line[][] = [];
  for (const it of items) {
    if (it.indent === items[0]!.indent && it.text.startsWith('- '))
      steps.push([]);
    steps[steps.length - 1]!.push(it);
  }
  jobs.push({ name: l.text.slice(0, -1), lines, props: direct(lines), steps });
}
const job = (name: string): Job => jobs.find((j) => j.name === name)!;
const text = (lines: Line[]): string => lines.map((l) => l.text).join('\n');
const bare = (l: Line): string => l.text.replace(/^- /, '');

function runBody(step: Line[]): string | undefined {
  const i = step.findIndex((l) => /^(- )?run:/.test(l.text));
  if (i < 0) return undefined;
  const first = step[i]!;
  const keyIndent = first.indent + (first.text.startsWith('- ') ? 2 : 0);
  const value = bare(first).slice('run:'.length).trim();
  if (!/^[|>]/.test(value)) return value;
  return text(step.slice(i + 1).filter((l) => l.indent > keyIndent));
}

const stepUses = (s: Line[]) => /^(?:- )?uses: (\S+)$/.exec(s[0]!.text)?.[1];

test('template has no github expression inside a run block', () => {
  let count = 0;
  for (const j of jobs) {
    for (const s of j.steps) {
      const body = runBody(s);
      if (body === undefined) continue;
      count++;
      assert.ok(!body.includes('${{'), body);
    }
  }
  assert.ok(count >= 5);
  assert.ok(!yml.includes('actions/github-script'));
});

test('template interpolates inputs only in run-name, the concurrency group and env', () => {
  const uses = all.filter((l) => /\$\{\{\s*inputs\./.test(l.text));
  assert.ok(uses.length >= 5);
  for (const l of uses) {
    assert.ok(
      l.text === 'run-name: copy-edit ${{ inputs.branch }}' ||
        l.text === 'group: copy-edit-import-${{ inputs.branch }}' ||
        /^[A-Z_]+: \$\{\{ inputs\.\w+ \}\}$/.test(l.text),
      l.text,
    );
  }
  assert.ok(
    all.some(
      (l) =>
        l.indent === 0 && l.text === 'run-name: copy-edit ${{ inputs.branch }}',
    ),
  );
  assert.ok(
    text(topBlock('concurrency')).includes('cancel-in-progress: false'),
  );
});

test('each job starts with the default-branch guard, before any action', () => {
  assert.deepEqual(
    jobs.map((j) => j.name),
    ['import', 'publish'],
  );
  for (const j of jobs) {
    const first = text(j.steps[0]!);
    assert.equal(stepUses(j.steps[0]!), undefined, j.name);
    assert.ok(runBody(j.steps[0]!) !== undefined);
    assert.ok(first.includes('REF: ${{ github.ref }}'));
    assert.ok(first.includes('github.event.repository.default_branch'));
    assert.ok(first.includes('refs/heads/$BASE_BRANCH'));
    assert.ok(first.includes('refs/heads/$DEFAULT_BRANCH'));
    assert.ok(first.includes('REPLACE_ME'));
    assert.ok(first.includes('exit 1'));
  }
});

test('placeholders fail loudly and nothing assumes a repo file', () => {
  const top = direct(topBlock('env'));
  for (const name of ['NODE_VERSION', 'HOST_MODULE', 'COPY_PATHS']) {
    assert.ok(top.includes(`${name}: REPLACE_ME`), name);
  }
  assert.ok(
    all.some((l) => l.text === 'node-version: ${{ env.NODE_VERSION }}'),
  );
  assert.ok(!yml.includes('.nvmrc'));
  assert.ok(!yml.includes('IMPORT_COMMAND'));
  const install = job('import').steps.find((s) =>
    text(s).includes('Install dependencies'),
  )!;
  assert.ok(runBody(install)!.includes('exit 1'));
  assert.ok(yml.includes('--ignore-scripts'));
});

test('the token secret is referenced once, in the publish job, which declares an environment', () => {
  const imp = text(job('import').lines);
  assert.ok(!imp.includes('secrets.'));
  assert.ok(!imp.includes('PR_TOKEN'));
  assert.ok(!/GITHUB_TOKEN|github\.token/.test(imp));
  const secretLines = all.filter((l) => l.text.includes('secrets.'));
  assert.equal(secretLines.length, 1);
  assert.equal(
    secretLines[0]!.text,
    'PR_TOKEN: ${{ secrets.COPY_EDITOR_PR_TOKEN }}',
  );
  const pub = job('publish');
  assert.ok(text(pub.lines).includes('secrets.'));
  assert.ok(pub.props.includes('environment: copy-editor'));
  assert.ok(!job('import').props.some((p) => p.startsWith('environment:')));
  const withToken = pub.steps.filter((s) => text(s).includes('secrets.'));
  assert.equal(withToken.length, 1);
  assert.ok(runBody(withToken[0]!)!.includes('import-wrapper.mjs publish'));
  assert.ok(
    job('import').steps.some((s) =>
      runBody(s)?.includes('import-wrapper.mjs import'),
    ),
  );
  // The header says what really protects the token.
  assert.ok(yml.includes('deployment branch policy'));
});

test('every checkout step sets persist-credentials false', () => {
  for (const j of jobs) {
    const checkouts = j.steps.filter((s) =>
      stepUses(s)?.startsWith('actions/checkout@'),
    );
    assert.equal(checkouts.length, 1, j.name);
    assert.ok(
      checkouts[0]!.some((l) => l.text === 'persist-credentials: false'),
    );
  }
});

test('template is dispatch only, minimal, split in two jobs and pinned', () => {
  assert.ok(
    !/pull_request_target|workflow_run/.test(
      text(all.filter((l) => !l.text.startsWith('#'))),
    ),
  );
  assert.deepEqual(direct(topBlock('on')), ['workflow_dispatch:']);
  assert.deepEqual(direct(topBlock('permissions')), ['contents: read']);
  for (const j of jobs) {
    const i = j.lines.findIndex(
      (l) => l.text === 'permissions:' && l.indent === j.lines[0]!.indent,
    );
    assert.deepEqual(
      direct(childrenOf(j.lines, i)),
      ['contents: read'],
      j.name,
    );
  }
  assert.ok(job('publish').props.includes('needs: import'));
  assert.ok(!job('import').props.some((p) => p.startsWith('needs:')));
  const uses = jobs
    .flatMap((j) => j.steps.map(stepUses))
    .filter((u): u is string => !!u);
  assert.ok(uses.length >= 6);
  for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/);
});
