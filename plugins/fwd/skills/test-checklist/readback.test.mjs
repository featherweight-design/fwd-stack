// node --test readback.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatReadback, issuesByType, parseRows } from './readback.mjs';

const R1 = 'r-20261201-0900-aaaa';
const R2 = 'r-20261202-0900-bbbb';
const PR = 'https://example.test/pull/1';

const doc = (runId, itemId, over = {}) => ({
  runId,
  itemId,
  result: 'issue',
  type: 'bug',
  env: 'staging',
  notes: 'broken',
  fixed: null,
  retestOf: null,
  updatedAt: '2026-12-01T09:00:00Z',
  ...over,
});
const row = (d) => ({ id: `${d.runId}:${d.itemId}`, data: d });
const json = (v) => JSON.parse(JSON.stringify(v));
const ids = (rows) => rows.map((r) => r.itemId);

test('groups issues by type', () => {
  const g = issuesByType([
    row(doc(R1, 'a', { type: 'copy' })),
    row(doc(R1, 'b', { type: 'bug' })),
    row(doc(R1, 'c', { type: 'idea' })),
    row(doc(R1, 'd', { type: 'question' })),
    row(doc(R1, 'e', { type: 'bug' })),
  ]);
  assert.deepEqual(json(g.bug.map((r) => r.itemId)), ['b', 'e']);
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

test('excludes fixed issues unless asked', () => {
  const rows = [
    row(doc(R1, 'a', { fixed: { pr: PR, at: '2026-12-02T10:00:00Z' } })),
    row(doc(R1, 'b')),
  ];
  assert.deepEqual(ids(issuesByType(rows).bug), ['b']);
  const all = issuesByType(rows, { includeFixed: true }).bug;
  assert.deepEqual(ids(all), ['a', 'b']);
  assert.deepEqual(json(all[0].fixed), { pr: PR, at: '2026-12-02T10:00:00Z' });
  assert.equal(all[1].fixed, null);
});

test('keeps retestOf on a carried-over issue', () => {
  const g = issuesByType([row(doc(R2, 'a', { retestOf: R1 }))]);
  assert.equal(g.bug[0].retestOf, R1);
});

test('an issue with a null type lands in a separate untyped group and is flagged', () => {
  const rows = [row(doc(R1, 'a', { type: null })), row(doc(R1, 'b'))];
  const g = issuesByType(rows);
  assert.deepEqual(ids(g.untyped), ['a']);
  assert.deepEqual(ids(g.bug), ['b']);
  assert.match(formatReadback(g), /## Issues without a type[^\n]*\(1\)/);
});

test('filters to one run', () => {
  const rows = [row(doc(R1, 'a')), row(doc(R2, 'b'))];
  assert.deepEqual(ids(issuesByType(rows, { runId: R2 }).bug), ['b']);
  assert.deepEqual(ids(issuesByType(rows).bug), ['a', 'b']);
});

test('accepts a doc list shaped as id plus data', () => {
  const d = doc(R1, 'a');
  assert.equal(parseRows([{ id: `${R1}:a`, data: d }]).length, 1);
  assert.equal(parseRows([d]).length, 1, 'a bare document too');
  assert.equal(parseRows({ docs: [{ id: 'x', data: d }] }).length, 1);
  assert.deepEqual(ids(issuesByType([{ id: 'x', data: d }]).bug), ['a']);
});

test('a note with a pipe or a newline stays in its cell', () => {
  const g = issuesByType([row(doc(R1, 'a', { notes: 'a | b\nc' }))]);
  const out = formatReadback(g);
  assert.match(out, /a \\\| b c/);
  assert.equal(out.split('\n').filter((l) => l.startsWith('| a ')).length, 1);
});

test('no open issues prints one line', () => {
  assert.equal(formatReadback(issuesByType([])), 'No open issues.\n');
});

test('titles and run records are added when given', () => {
  const g = issuesByType([row(doc(R1, 'a')), row(doc(R1, 'z'))]);
  const out = formatReadback(g, {
    titles: new Map([['a', 'Sign in']]),
    runs: new Map([[R1, { runId: R1, tester: 'T', finishedAt: null }]]),
  });
  assert.match(out, /Title/);
  assert.match(out, /\| Sign in \|/);
  assert.match(out, /\(not in the list\)/);
  assert.match(out, new RegExp(`${R1}: tester T, not finished`));
});

test('parseRows rejects every bad shape with one clear error', () => {
  assert.throws(() => parseRows('nope'), /expected an array/);
  assert.throws(() => parseRows({}), /expected an array/);
  assert.throws(() => parseRows([]), /no documents/);
  assert.throws(() => parseRows([null]), /row 1: not an object/);
  assert.throws(
    () => parseRows([doc(R1, 'a', { itemId: '' })]),
    /itemId is required/,
  );
  assert.throws(() => parseRows([doc('', 'a')]), /runId is required/);
  assert.throws(
    () => parseRows([doc(R1, 'a', { result: 'maybe' })]),
    /unknown result "maybe"/,
  );
  assert.throws(
    () => parseRows([doc(R1, 'a', { type: 'crash' })]),
    /unknown type "crash"/,
  );
  assert.throws(
    () => parseRows([doc(R1, 'a', { fixed: { pr: 'javascript:1' } })]),
    /fixed must be/,
  );
  assert.throws(
    () => parseRows([doc(R1, 'a', { fixed: 'yes' })]),
    /fixed must be/,
  );
  try {
    parseRows([doc(R1, 'a', { type: 'x' }), doc(R1, 'b', { result: 'y' })]);
    assert.fail('should throw');
  } catch (e) {
    assert.match(
      e.message,
      /row 1[^\n]*\nresults row 2/,
      'one line per problem',
    );
  }
});

// CLI
const here = dirname(fileURLToPath(import.meta.url));
const cli = (...args) =>
  spawnSync(process.execPath, [join(here, 'readback.mjs'), ...args], {
    encoding: 'utf8',
  });
const tmp = () => mkdtempSync(join(tmpdir(), 'readback-'));
const put = (dir, name, v) => {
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
  assert.match(out.stdout, /## Bugs \(1\)/);
  assert.match(out.stdout, /## Copy \(1\)/);
  assert.doesNotMatch(out.stdout, /## Ideas|## Questions/);
  assert.match(out.stdout, /\| a \| Sign in \| staging \|/);
  assert.equal(out.stdout.match(/^## /gm).length, 2);
});

test('CLI --run filters and --include-fixed shows fixed links', () => {
  const dir = tmp();
  const results = put(dir, 'results.json', [
    row(doc(R1, 'a', { fixed: { pr: PR, at: '2026-12-02T10:00:00Z' } })),
    row(doc(R2, 'b')),
  ]);
  const one = cli('--results', results, '--run', R1);
  assert.match(one.stdout, /No open issues/);
  const all = cli('--results', results, '--run', R1, '--include-fixed');
  assert.match(all.stdout, /https:\/\/example\.test\/pull\/1/);
  assert.doesNotMatch(all.stdout, new RegExp(R2));
});

test('CLI reads a directory of one document per file', () => {
  const dir = tmp();
  mkdirSync(join(dir, 'results'));
  put(join(dir, 'results'), `${R1}:a.json`, doc(R1, 'a'));
  const out = cli('--results', dir);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /## Bugs \(1\)/);
  assert.match(out.stdout, new RegExp(`${R1}:a|\\| a \\|`));
});

test('CLI exits 2 with a clear message on every failure path', () => {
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
  bad(['--results', put(dir, 'empty.json', [])], /no documents/);
  bad(
    ['--results', put(dir, 'fields.json', [{ result: 'issue' }])],
    /runId is required[\s\S]*itemId is required/,
  );
  bad(
    ['--results', put(dir, 'type.json', [doc(R1, 'a', { type: 'crash' })])],
    /unknown type "crash"/,
  );
  const ok = put(dir, 'ok.json', [row(doc(R1, 'a'))]);
  bad(['--results', ok, '--run', 'nope'], /--run must match/);
  bad(
    ['--results', ok, '--list', put(dir, 'l.json', { title: 'x' })],
    /list: expected/,
  );
  bad(
    ['--results', ok, '--runs', put(dir, 'r.json', [{ tester: 'x' }])],
    /runs row 1[^\n]*runId is required/,
  );
});
