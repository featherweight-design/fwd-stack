// node --test readback.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatReadback, issuesByType, parseRows } from './readback.mjs';
import { checkFixed } from './schema.mjs';

const R1 = 'r-20261201-0900-aaaa';
const R2 = 'r-20261202-0900-bbbb';
const PR = 'https://example.test/pull/1';
const T1 = '2026-12-01T09:00:00Z';
const T2 = '2026-12-02T09:00:00Z';

const doc = (runId, itemId, over = {}) => ({
  runId,
  itemId,
  result: 'issue',
  type: 'bug',
  env: 'staging',
  notes: 'broken',
  fixed: null,
  retestOf: null,
  updatedAt: runId === R2 ? T2 : T1,
  ...over,
});
const row = (d) => ({ id: `${d.runId}:${d.itemId}`, data: d });
const json = (v) => JSON.parse(JSON.stringify(v));
const ids = (rows) => rows.map((r) => r.itemId);
const FIXED = { pr: PR, at: T2 };

test('groups issues by type', () => {
  const g = issuesByType([
    row(doc(R1, 'a', { type: 'copy' })),
    row(doc(R1, 'b', { type: 'bug' })),
    row(doc(R1, 'c', { type: 'idea' })),
    row(doc(R1, 'd', { type: 'question' })),
    row(doc(R1, 'e', { type: 'bug' })),
  ]);
  assert.deepEqual(json(ids(g.bug)), ['b', 'e']);
  assert.deepEqual(ids(g.copy), ['a']);
  assert.deepEqual(ids(g.idea), ['c']);
  assert.deepEqual(ids(g.question), ['d']);
  assert.deepEqual(g.untyped, []);
  assert.equal(g.bug[0].env, 'staging');
  assert.equal(g.bug[0].id, `${R1}:b`);
});

test('excludes passes, skips and cleared results', () => {
  const g = issuesByType([
    row(doc(R1, 'a', { result: 'pass', type: null })),
    row(doc(R1, 'b', { result: 'skip', type: 'bug' })),
    row(doc(R1, 'c', { result: null, type: null })),
    row(doc(R1, 'd')),
  ]);
  assert.deepEqual(ids(Object.values(g).flat()), ['d']);
});

test('a later pass clears an issue and a still-failing item prints once', () => {
  const cleared = issuesByType([
    row(doc(R1, 'a')),
    row(doc(R2, 'a', { result: 'pass', type: null })),
  ]);
  assert.deepEqual(Object.values(cleared).flat(), []);
  assert.equal(formatReadback(cleared), 'No open issues.\n');
  // Rows given newest first still resolve by updatedAt.
  const again = issuesByType([
    row(doc(R2, 'a', { retestOf: R1 })),
    row(doc(R1, 'a')),
  ]);
  assert.equal(again.bug.length, 1);
  assert.equal(again.bug[0].runId, R2);
  assert.equal(again.bug[0].retestOf, R1);
});

test('a later skip does not clear an issue and a later clear does', () => {
  const skip = issuesByType([
    row(doc(R1, 'a')),
    row(doc(R2, 'a', { result: 'skip', type: null })),
  ]);
  assert.deepEqual(ids(skip.bug), ['a']);
  const clear = issuesByType([
    row(doc(R1, 'a')),
    row(doc(R2, 'a', { result: null, type: null })),
  ]);
  assert.deepEqual(Object.values(clear).flat(), []);
});

test('a fixed issue is listed as awaiting retest, not as open and not dropped', () => {
  const rows = [row(doc(R1, 'a', { fixed: FIXED })), row(doc(R1, 'b'))];
  const g = issuesByType(rows);
  assert.deepEqual(ids(g.bug), ['b']);
  assert.deepEqual(ids(g.fixed), ['a']);
  assert.equal(g.fixed[0].type, 'bug');
  assert.deepEqual(json(g.fixed[0].fixed), FIXED);
  assert.deepEqual(g.retested, []);
  const out = formatReadback(g);
  assert.match(out, /## Fixed, awaiting retest \(1\)/);
  assert.match(out, /https\\:\/\/example\.test\/pull\/1/);
  const only = formatReadback(issuesByType([rows[0]]));
  assert.doesNotMatch(only, /No open issues/);
  assert.match(only, /## Fixed, awaiting retest/);
});

test('include-fixed adds fixed issues a later result replaced', () => {
  const rows = [
    row(doc(R1, 'a', { fixed: FIXED })),
    row(doc(R2, 'a', { retestOf: R1 })),
  ];
  const plain = issuesByType(rows);
  assert.deepEqual(plain.retested, []);
  assert.deepEqual(plain.fixed, []);
  const more = issuesByType(rows, { includeFixed: true });
  assert.deepEqual(ids(more.retested), ['a']);
  assert.equal(more.retested[0].runId, R1);
  assert.deepEqual(ids(more.bug), ['a']);
  assert.match(formatReadback(more), /## Fixed and retested \(1\)/);
});

test('an issue with a null type lands in a separate untyped group and is flagged', () => {
  const g = issuesByType([
    row(doc(R1, 'a', { type: null })),
    row(doc(R1, 'b')),
  ]);
  assert.deepEqual(ids(g.untyped), ['a']);
  assert.deepEqual(ids(g.bug), ['b']);
  assert.match(formatReadback(g), /## Issues without a type \(1\)/);
});

test('filters to one run', () => {
  const rows = [row(doc(R1, 'a')), row(doc(R2, 'b'))];
  assert.deepEqual(ids(issuesByType(rows, { runId: R2 }).bug), ['b']);
  assert.deepEqual(ids(issuesByType(rows).bug), ['a', 'b']);
});

test('accepts a doc list shaped as id plus data', () => {
  const d = doc(R1, 'a');
  for (const input of [
    [{ id: `${R1}:a`, data: d }],
    [d],
    { docs: [{ id: 'x', data: d }] },
    { documents: [d] },
    { rows: [d] },
  ])
    assert.equal(parseRows(input).rows.length, 1);
  assert.deepEqual(ids(issuesByType([{ id: 'x', data: d }]).bug), ['a']);
});

test('tester text prints as inert text', () => {
  const evil = '[x](https://e.test) <img src=x> @owner `code` www.e.test';
  const g = issuesByType([
    row(doc(R1, 'a', { notes: `${evil} | a\nb`, env: evil })),
    row(doc(R1, 'b', { fixed: { pr: 'https://e.test/p?x=[y](z)', at: T2 } })),
  ]);
  const out = formatReadback(g, {
    runs: new Map([[R1, { runId: R1, tester: evil, device: evil }]]),
  });
  assert.match(out, /\\\[x\\\]\\\(https\\:\/\/e\.test\\\)/);
  assert.match(out, /\\<img src=x\\>/);
  assert.match(out, /\\@owner/);
  assert.match(out, /\\`code\\`/);
  assert.match(out, /www\\\.e\.test/);
  assert.match(out, /\\\| a b/, 'a pipe and a newline stay in the cell');
  // No character that makes Markdown, HTML or a mention is left unescaped.
  for (const line of out.split('\n'))
    assert.doesNotMatch(line, /(^|[^\\])[`<>@[\]]/, line);
  assert.equal(out.split('\n').filter((l) => l.startsWith('| a ')).length, 1);
});

test('no open issues prints one line', () => {
  assert.equal(formatReadback(issuesByType([])), 'No open issues.\n');
});

test('titles, run records and the skipped count are added when given', () => {
  const g = issuesByType([row(doc(R1, 'a')), row(doc(R1, 'z'))]);
  const out = formatReadback(g, {
    titles: new Map([['a', 'Sign in']]),
    runs: new Map([[R1, { runId: R1, tester: 'T', finishedAt: null }]]),
    skipped: 2,
  });
  assert.match(out, /^Skipped 2 unreadable documents/);
  assert.match(out, /\| Sign in \|/);
  assert.match(out, /\\\(not in the list\\\)/);
  assert.match(out, new RegExp(`${R1}: tester T, not finished`));
  assert.match(
    formatReadback(g, { skipped: 1 }),
    /^Skipped 1 unreadable document /,
  );
});

test('parseRows skips bad rows with every problem and keeps the good ones', () => {
  const { rows, skipped } = parseRows([
    doc(R1, 'ok'),
    null,
    doc('', 'a', { itemId: '' }),
    doc(R1, 'b', { result: 'maybe', type: 'crash' }),
    doc(R1, 'c', { fixed: 'yes' }),
  ]);
  assert.deepEqual(ids(rows.map((r) => r.data)), ['ok']);
  assert.deepEqual(json(skipped), [
    { at: 'results row 2', problems: ['not an object'] },
    {
      at: 'results row 3',
      problems: ['runId is required', 'itemId is required'],
    },
    {
      at: 'results row 4',
      problems: ['unknown result "maybe"', 'unknown type "crash"'],
    },
    { at: 'results row 5', problems: ['fixed must be null or { pr, at }'] },
  ]);
});

test('fixed needs a real https link and a timestamp', () => {
  assert.deepEqual(checkFixed(null), []);
  assert.deepEqual(checkFixed(FIXED), []);
  assert.deepEqual(checkFixed({ pr: 'https://', at: T1 }), [
    'fixed.pr must be an https:// link',
  ]);
  assert.deepEqual(checkFixed({ pr: PR, at: '' }), ['fixed.at is required']);
  assert.deepEqual(checkFixed({ pr: 'http://x.test/1', at: T1 }), [
    'fixed.pr must be an https:// link',
  ]);
  for (const fixed of [
    { pr: 'https://', at: T1 },
    { pr: PR, at: '' },
  ])
    assert.equal(
      parseRows([doc(R1, 'a'), doc(R1, 'b', { fixed })]).skipped.length,
      1,
    );
});

test('parseRows throws when the input itself is unusable', () => {
  assert.throws(() => parseRows('nope'), /expected an array/);
  assert.throws(() => parseRows({}), /expected an array/);
  assert.throws(() => parseRows([]), /no readable documents/);
  assert.throws(
    () => parseRows([null, doc(R1, 'a', { result: 'x' })]),
    /no readable documents\nskipped results row 1: not an object\nskipped results row 2: unknown result "x"/,
  );
});

// CLI
const here = dirname(fileURLToPath(import.meta.url));
const cli = (...args) =>
  spawnSync(process.execPath, [join(here, 'readback.mjs'), ...args], {
    encoding: 'utf8',
  });
const tmp = () => mkdtempSync(join(tmpdir(), 'readback-'));
const put = (dir, name, v) => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v));
  return p;
};
const list = {
  title: 'T',
  sections: [{ id: 's', title: 'S', items: [{ id: 'a', title: 'Sign in' }] }],
};

test('CLI prints one table per non-empty type', () => {
  const dir = tmp();
  const results = put(dir, 'results.json', [
    row(doc(R1, 'a')),
    row(doc(R1, 'b', { type: 'copy', notes: 'typo' })),
  ]);
  const out = cli('--results', results, '--list', put(dir, 'list.json', list));
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stderr, '');
  assert.match(out.stdout, /## Bugs \(1\)/);
  assert.match(out.stdout, /## Copy \(1\)/);
  assert.doesNotMatch(out.stdout, /## Ideas|## Questions/);
  assert.match(out.stdout, /\| a \| Sign in \| staging \|/);
  assert.equal(out.stdout.match(/^## /gm).length, 2);
});

test('CLI --run filters and a fixed issue shows its link by default', () => {
  const dir = tmp();
  const results = put(dir, 'results.json', [
    row(doc(R1, 'a', { fixed: FIXED })),
    row(doc(R2, 'b')),
  ]);
  const one = cli('--results', results, '--run', R1);
  assert.match(one.stdout, /## Fixed, awaiting retest \(1\)/);
  assert.match(one.stdout, /example\.test\/pull\/1/);
  assert.doesNotMatch(one.stdout, new RegExp(R2));
});

test('CLI skips bad documents, says so, and still prints the rest', () => {
  const dir = tmp();
  const results = put(dir, 'results.json', [
    row(doc(R1, 'a')),
    { id: 'bad-one', data: doc(R1, 'b', { result: 'maybe' }) },
  ]);
  const out = cli('--results', results);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(
    out.stderr,
    'skipped results row 2 (bad-one): unknown result "maybe"\n',
  );
  assert.match(out.stdout, /^Skipped 1 unreadable document \(see stderr\)/);
  assert.match(out.stdout, /## Bugs \(1\)/);
});

test('CLI reads a directory: nested, wrapped, stray and broken files', () => {
  const dir = tmp();
  put(dir, 'a-bare.json', doc(R1, 'a'));
  put(dir, 'b-wrap.json', {
    id: 'custom-id',
    data: doc(R1, 'b', { type: 'crash' }),
  });
  put(dir, 'e-ok-wrap.json', { id: 'other-id', data: doc(R1, 'e') });
  put(dir, 'junk.json', '{nope');
  put(dir, 'sub/c-bad.json', doc(R1, 'c', { result: 'maybe' }));
  put(dir, 'summary.json', { runId: R1, counts: {}, issues: [] });
  put(dir, 'notes.txt', 'not json at all');
  const out = cli('--results', dir);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(
    out.stderr,
    [
      'skipped results file junk.json: not readable JSON',
      'skipped results row 2 (custom-id): unknown type "crash"',
      'skipped results row 4 (c-bad): unknown result "maybe"',
      'results: ignored 1 other .json file',
      '',
    ].join('\n'),
  );
  assert.match(out.stdout, /^Skipped 3 unreadable documents/);
  assert.match(out.stdout, /## Bugs \(2\)/);
  assert.match(out.stdout, /\| a \|/);
  assert.match(out.stdout, /\| e \|/);
});

test('CLI --runs reads run documents and ignores other documents in the folder', () => {
  const dir = tmp();
  const results = put(dir, 'results.json', [row(doc(R1, 'a'))]);
  const runs = tmp();
  put(runs, 'runs/run-1.json', {
    runId: R1,
    tester: 'Tess',
    device: 'phone',
    env: 'staging',
    deploy: 'd1',
    startedAt: T1,
    finishedAt: null,
  });
  put(runs, 'summary/s.json', { runId: R2, counts: {}, issues: [] });
  const out = cli('--results', results, '--runs', runs);
  assert.equal(out.status, 0, out.stderr);
  assert.match(
    out.stdout,
    new RegExp(
      `${R1}: tester Tess, device phone, env staging, deploy d1, not finished`,
    ),
  );
  assert.equal(out.stderr, 'runs: ignored 1 other .json file\n');
});

test('CLI exits 2 with a clear message on every unusable input', () => {
  const dir = tmp();
  const bad = (args, re) => {
    const out = cli(...args);
    assert.equal(out.status, 2, `${args.join(' ')}: ${out.stderr}`);
    assert.equal(out.stdout, '', 'nothing on stdout');
    assert.match(out.stderr, re);
  };
  bad([], /usage: node readback\.mjs/);
  bad(['--bogus'], /error: .*\nusage/);
  bad(['--results', join(dir, 'missing.json')], /cannot read/);
  bad(['--results', put(dir, 'junk.json', '{nope')], /not readable JSON/);
  bad(['--results', put(dir, 'obj.json', { a: 1 })], /expected an array/);
  bad(['--results', put(dir, 'empty.json', [])], /no readable documents/);
  bad(
    ['--results', put(dir, 'fields.json', [{ result: 'issue' }])],
    /no readable documents\nskipped results row 1: runId is required; itemId is required/,
  );
  bad(
    ['--results', put(dir, 'type.json', [doc(R1, 'a', { type: 'crash' })])],
    /unknown type "crash"/,
  );
  const empty = tmp();
  put(empty, 'summary.json', { runId: R1, counts: {} });
  bad(['--results', empty], /no readable documents/);
  const ok = put(dir, 'ok.json', [row(doc(R1, 'a'))]);
  bad(['--results', ok, '--run', 'nope'], /--run must match/);
  bad(
    ['--results', ok, '--list', put(dir, 'l.json', { title: 'x' })],
    /list: expected/,
  );
  bad(
    ['--results', ok, '--runs', put(dir, 'r.json', [{ tester: 'x' }])],
    /runs: no readable documents\nskipped runs row 1: runId is required/,
  );
});
