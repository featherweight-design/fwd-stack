import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { CopyString } from '../src/core/types.ts';
import {
  childEnv,
  LIMITS,
  parseEdits,
  prText,
  runImport,
  scrubEnv,
  type Runner,
} from '../workflow/import-wrapper.mjs';

const TOKEN = 'tok-secret-123';
const BRANCH = 'copy-edit/abc123-ff00';
const edit = { key: 'k1', from: 'Hello', to: 'Hi' };

type Call = {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  file?: string;
};

function fakeRun(opts: { dirty?: boolean } = {}) {
  const calls: Call[] = [];
  const run: Runner = async (cmd, args, env) => {
    const call: Call = { cmd, args, env };
    if (cmd === 'sh' && env['COPY_EDITS_FILE']) {
      call.file = await readFile(env['COPY_EDITS_FILE'], 'utf8');
    }
    calls.push(call);
    if (cmd === 'git' && args[0] === 'status') {
      return opts.dirty === false ? '' : ' M copy/a.ts\n';
    }
    return '';
  };
  return { run, calls };
}

const parentEnv = {
  PATH: '/usr/bin',
  HOME: '/home/runner',
  PR_TOKEN: TOKEN,
  GITHUB_TOKEN: 'other-secret',
  NPM_TOKEN: 'npm-secret',
};

function base(over: Record<string, unknown> = {}) {
  const f = fakeRun();
  return {
    f,
    opts: {
      editsJson: JSON.stringify([edit]),
      branch: BRANCH,
      baseBranch: 'main',
      repo: 'org/app',
      actor: 'ed1',
      token: TOKEN,
      importCommand: 'run-import',
      env: parentEnv,
      run: f.run,
      ...over,
    },
  };
}

async function rejects(over: Record<string, unknown>, msg: RegExp) {
  const { f, opts } = base(over);
  await assert.rejects(runImport(opts), msg);
  assert.equal(f.calls.length, 0, 'nothing ran before the rejection');
}

test('rejects a branch outside the allowed pattern', async () => {
  for (const b of [
    'main',
    'copy-edit/',
    'copy-edit/A',
    'copy-edit/a;rm',
    'copy-edit/a b',
    'copy-edit/a\nb',
    'x/copy-edit/a',
    '-copy-edit/a',
    undefined,
  ]) {
    await rejects({ branch: b }, /branch/);
  }
});

test('rejects a bad base branch, repo, actor or token', async () => {
  await rejects({ baseBranch: '--upload-pack=x' }, /base branch/);
  await rejects({ baseBranch: 'a b' }, /base branch/);
  await rejects({ repo: 'org/app; x' }, /repository/);
  await rejects({ actor: undefined }, /actor/);
  await rejects({ token: '' }, /token/);
});

test('rejects malformed edit shapes', async () => {
  for (const bad of [
    'not json',
    '{}',
    '[]',
    '[1]',
    '[null]',
    '[[]]',
    JSON.stringify([{ key: 'a', from: 'b' }]),
    JSON.stringify([{ key: 'a', from: 'b', to: 1 }]),
    JSON.stringify([{ key: 'a', from: 'b', to: 'c', extra: 'd' }]),
    JSON.stringify([{ key: '', from: 'b', to: 'c' }]),
  ]) {
    await rejects({ editsJson: bad }, /edits|edit|key/);
  }
});

test('rejects duplicate keys', async () => {
  const dup = JSON.stringify([edit, { ...edit, to: 'Yo' }]);
  await rejects({ editsJson: dup }, /duplicate key/);
});

test('rejects oversize input, count and text', async () => {
  assert.throws(
    () => parseEdits('x'.repeat(LIMITS.maxInputChars + 1)),
    /too large/,
  );
  const many = Array.from({ length: LIMITS.maxEdits + 1 }, (_, i) => ({
    key: `k${i}`,
    from: 'a',
    to: 'b',
  }));
  assert.throws(() => parseEdits(JSON.stringify(many)), /too many/);
  const big = [
    { key: 'k', from: 'a', to: 'x'.repeat(LIMITS.maxTextChars + 1) },
  ];
  assert.throws(() => parseEdits(JSON.stringify(big)), /text too large/);
  const longKey = [
    { key: 'k'.repeat(LIMITS.maxKeyChars + 1), from: 'a', to: 'b' },
  ];
  assert.throws(() => parseEdits(JSON.stringify(longKey)), /bad key/);
});

const rows: CopyString[] = [
  {
    key: 'k1',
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
    readOnlyReason: 'arrow function',
  },
];

test('rejects edits that fail the row checks', async () => {
  const host = {
    listStrings: async () => rows,
    validate: () => [],
    applyEdits: async () => ({ files: 0, edits: 0 }),
  };
  const cases: [unknown[], RegExp][] = [
    [[{ key: 'zz', from: 'a', to: 'b' }], /unknown key/],
    [[{ key: 'ro', from: 'Fixed', to: 'b' }], /read-only/],
    [[{ key: 'k1', from: 'Old', to: 'b' }], /stale/],
    [[{ key: 'k1', from: 'Hello', to: 'Hello' }], /no change/],
  ];
  for (const [list, msg] of cases) {
    const { opts } = base({
      host,
      importCommand: undefined,
      editsJson: JSON.stringify(list),
    });
    await assert.rejects(runImport(opts), msg);
  }
  const strict = { ...host, validate: () => ['nope'] };
  const { opts } = base({ host: strict });
  await assert.rejects(runImport(opts), /rule failure/);
});

test('child env has no token except for fetch, push and pr create', async () => {
  const { f, opts } = base();
  const res = await runImport(opts);
  assert.equal(res.changed, true);
  const withToken = f.calls
    .filter((c) => JSON.stringify(c.env).includes(TOKEN))
    .map(
      (c) => `${c.cmd} ${c.args[0]}${c.args[1] === 'create' ? ' create' : ''}`,
    );
  assert.deepEqual(withToken, ['git fetch', 'git push', 'gh pr create']);
  for (const c of f.calls) {
    assert.ok(!JSON.stringify(c.env).includes('other-secret'));
    assert.ok(!JSON.stringify(c.env).includes('npm-secret'));
    assert.ok(
      !JSON.stringify(c.args).includes(TOKEN),
      'token is never an argument',
    );
  }
  const imp = f.calls.find((c) => c.cmd === 'sh')!;
  assert.deepEqual(Object.keys(imp.env).sort(), [
    'COPY_BRANCH',
    'COPY_EDITS_FILE',
    'HOME',
    'PATH',
  ]);
});

test('in-process applyEdits sees no token in the scrubbed environment', async () => {
  const env: Record<string, string | undefined> = { ...parentEnv };
  scrubEnv(env);
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH']);
  assert.deepEqual(childEnv(parentEnv), {
    PATH: '/usr/bin',
    HOME: '/home/runner',
  });
  let applied = 0;
  const { opts } = base({
    importCommand: undefined,
    host: { applyEdits: async () => ((applied += 1), { files: 1, edits: 1 }) },
  });
  await runImport(opts);
  assert.equal(applied, 1);
});

test('edit text with shell metacharacters is passed as data in a file', async () => {
  const to =
    '$(touch x) `id` ; "q" \'s\' \\ | & > <\nline two\n\tTab ${{ secrets.X }}';
  const { f, opts } = base({
    editsJson: JSON.stringify([{ key: 'k1', from: 'a', to }]),
  });
  await runImport(opts);
  const imp = f.calls.find((c) => c.cmd === 'sh')!;
  assert.deepEqual(imp.args, ['-c', 'run-import']);
  assert.equal(JSON.parse(imp.file!)[0].to, to);
  for (const c of f.calls) {
    assert.ok(
      !c.args.join('\n').includes('touch x'),
      `${c.cmd} args carry no edit text`,
    );
  }
});

test('no change produces no pull request', async () => {
  const f = fakeRun({ dirty: false });
  const { opts } = base({ run: f.run });
  const res = await runImport(opts);
  assert.equal(res.changed, false);
  assert.ok(!f.calls.some((c) => c.cmd === 'gh' || c.args[0] === 'push'));
});

test('title and body carry the branch id and never the edit text', async () => {
  const secretText = 'SECRET COPY @someone `x`';
  const { f, opts } = base({
    editsJson: JSON.stringify([
      { key: 'we`ird@key', from: 'a', to: secretText },
    ]),
    actor: 'ed@1`\n',
  });
  await runImport(opts);
  const pr = f.calls.find((c) => c.cmd === 'gh')!;
  const at = (flag: string) => pr.args[pr.args.indexOf(flag) + 1]!;
  assert.ok(at('--title').includes(BRANCH));
  assert.ok(at('--body').includes(BRANCH));
  assert.equal(at('--head'), BRANCH);
  assert.equal(at('--base'), 'main');
  assert.ok(!pr.args.join('\n').includes('SECRET COPY'));
  assert.ok(!at('--body').includes('@'));
  const t = prText({
    branch: BRANCH,
    actor: 'a',
    edits: [edit, { ...edit, key: 'k2' }],
  });
  assert.equal(t.title, `copy-edit: 2 edits (${BRANCH})`);
});

test('the pull request is the last step and follows the push', async () => {
  const { f, opts } = base();
  await runImport(opts);
  const order = f.calls.map((c) => `${c.cmd} ${c.args[0]}`);
  assert.deepEqual(order.slice(-2), ['git push', 'gh pr']);
  assert.ok(order.indexOf('git checkout') < order.indexOf('sh -c'));
});

// Template lint over the YAML text.
const here = dirname(fileURLToPath(import.meta.url));
const yml = await readFile(
  join(here, '../workflow/copy-edit-import.yml'),
  'utf8',
);
const lines = yml.split('\n');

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
  assert.ok(bodies.length >= 2);
  for (const b of bodies) assert.ok(!b.includes('${{'), b);
  assert.ok(!yml.includes('actions/github-script'));
});

test('template interpolates inputs only in run-name and env', () => {
  const uses = lines.filter(
    (l) => /\$\{\{\s*inputs\./.test(l) && !l.trimStart().startsWith('#'),
  );
  for (const l of uses) {
    assert.ok(
      /^run-name: copy-edit \$\{\{ inputs\.branch \}\}$/.test(l) ||
        /^\s+[A-Z_]+: \$\{\{ inputs\.\w+ \}\}$/.test(l),
      l,
    );
  }
});

test('template has run-name and checks the default branch first', () => {
  assert.match(yml, /^run-name: copy-edit \$\{\{ inputs\.branch \}\}$/m);
  const stepAt = yml.indexOf('steps:');
  const firstRun = yml.indexOf('run:', stepAt);
  const firstUses = yml.indexOf('uses:', stepAt);
  assert.ok(firstRun < firstUses, 'the guard runs before any action');
  const guard = yml.slice(stepAt, firstUses);
  assert.ok(guard.includes('github.event.repository.default_branch'));
  assert.ok(guard.includes('github.ref'));
  assert.ok(guard.includes('exit 1'));
});

test('template is dispatch only, minimal and pinned', () => {
  assert.ok(
    !/pull_request_target|workflow_run/.test(yml.replace(/^\s*#.*$/gm, '')),
  );
  assert.match(yml, /^on:\n {2}workflow_dispatch:/m);
  assert.match(yml, /^permissions:\n {2}contents: read\n/m);
  for (const m of yml.matchAll(/^\s*- uses: (\S+)$/gm)) {
    assert.match(m[1]!, /@[0-9a-f]{40}$/);
  }
  assert.match(yml, /persist-credentials: false/);
  const tokenLines = lines.filter((l) => l.includes('secrets.'));
  assert.equal(
    tokenLines.filter((l) => !l.trimStart().startsWith('#')).length,
    1,
  );
});
