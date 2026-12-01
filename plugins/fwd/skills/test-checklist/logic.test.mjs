// node --test logic.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  RESULT_VALUES,
  TYPE_VALUES,
  applyResult,
  buildSummary,
  carryOver,
  counts,
  exportMarkdown,
  fixedPatch,
  isBlocked,
  nextResult,
  nextUndone,
  resultDocId,
  resultPatch,
  sameSummary,
  skeleton,
  visibleItems,
} from './logic.mjs';
import { RESULTS, TYPES, checkResult, checkSummary, ID_RE } from './schema.mjs';

const RUN = 'r-20261130-0900-ab12';
const NOW = '2026-11-30T09:00:00Z';
const LATER = '2026-11-30T10:00:00Z';

const item = (id, extra = {}) => ({
  id,
  title: `Item ${id}`,
  steps: ['Do it'],
  see: 'It works',
  tags: [],
  requires: [],
  where: { staging: '/x' },
  ...extra,
});
const LIST = {
  title: 'Sample list',
  before: { title: 'Before', items: [] },
  sections: [
    {
      id: 'start',
      title: 'Start',
      defaultEnv: 'staging',
      items: [
        item('open', { tags: ['phone', 'new-account'] }),
        item('write', { requires: ['open'], tags: ['phone'] }),
        item('share', { tags: ['second-account'] }),
      ],
    },
    { id: 'empty', title: 'Empty', defaultEnv: 'staging', items: [] },
    {
      id: 'danger',
      title: 'Danger',
      defaultEnv: 'prod',
      items: [item('wipe', { requires: ['share'], tags: ['destructive'] })],
    },
  ],
};
const doc = (itemId, result, extra = {}) => ({
  ...skeleton(RUN, itemId, 'staging', NOW),
  result,
  ...extra,
});
const rmap = (...docs) => new Map(docs.map((d) => [d.itemId, d]));
const ANY = { issuesOnly: false, device: 'any', account: 'any' };

test('constants match schema.mjs', () => {
  assert.deepEqual(RESULT_VALUES, RESULTS);
  assert.deepEqual(TYPE_VALUES, TYPES);
});

test('second click on the same result clears it', () => {
  assert.equal(nextResult(null, 'pass'), 'pass');
  assert.equal(nextResult('pass', 'pass'), null);
  assert.equal(nextResult('pass', 'issue'), 'issue');
  assert.equal(nextResult('skip', 'bogus'), 'skip');
  assert.equal(nextResult(undefined, 5), null);
});

test('clearing a result clears its type', () => {
  assert.deepEqual(
    applyResult(doc('open', 'issue', { type: 'bug' }), null, undefined),
    {
      fields: { result: null, type: null },
    },
  );
  assert.deepEqual(applyResult(null, 'pass', 'bug'), {
    fields: { result: 'pass', type: null },
  });
});

test('an issue keeps a null type until chosen', () => {
  assert.deepEqual(applyResult(doc('open', null), 'issue', undefined), {
    fields: { result: 'issue', type: null },
  });
  assert.deepEqual(applyResult(doc('open', null), 'issue', 'copy'), {
    fields: { result: 'issue', type: 'copy' },
  });
  assert.ok(applyResult(null, 'issue', 'nope').error);
  assert.ok(applyResult(null, 'maybe', null).error);
});

test('skip on a required item does not unblock', () => {
  const write = LIST.sections[0].items[1];
  assert.deepEqual(isBlocked(write, rmap(doc('open', 'skip'))), ['open']);
  assert.deepEqual(isBlocked(write, rmap(doc('open', 'issue'))), ['open']);
  assert.deepEqual(isBlocked(write, new Map()), ['open']);
  assert.deepEqual(isBlocked(write, null), ['open']);
});

test('pass on all required unblocks', () => {
  const write = LIST.sections[0].items[1];
  assert.deepEqual(isBlocked(write, rmap(doc('open', 'pass'))), []);
  assert.deepEqual(isBlocked(LIST.sections[0].items[0], new Map()), []);
  assert.deepEqual(isBlocked(null, new Map()), []);
});

test('counts: skip counts as done, and unknown results are ignored', () => {
  const c = counts(
    LIST,
    rmap(
      doc('open', 'pass'),
      doc('write', 'issue'),
      doc('share', 'skip'),
      doc('ghost', 'pass'),
    ),
  );
  assert.equal(c.total, 4);
  assert.equal(c.done, 3);
  assert.deepEqual(c.bySection.start, {
    total: 3,
    done: 3,
    pass: 1,
    issue: 1,
    skip: 1,
    todo: 0,
  });
});

test('an empty list counts 0 of 0', () => {
  const c = counts({ title: 'T', sections: [] }, new Map());
  assert.deepEqual(c, { total: 0, done: 0, bySection: {} });
  assert.deepEqual(counts(null, null), { total: 0, done: 0, bySection: {} });
});

test('a section with no items counts 0 of 0', () => {
  assert.deepEqual(counts(LIST, new Map()).bySection.empty, {
    total: 0,
    done: 0,
    pass: 0,
    issue: 0,
    skip: 0,
    todo: 0,
  });
});

test('fixedPatch accepts https and rejects everything else without throwing', () => {
  assert.deepEqual(fixedPatch(' https://example.test/pr/1 ', NOW), {
    fixed: { pr: 'https://example.test/pr/1', at: NOW },
  });
  for (const bad of [
    'http://example.test/pr/1',
    'javascript:alert(1)',
    'data:text/html,hi',
    'https://',
    'https:///x',
    'https://example.test/a b',
    '',
    null,
    42,
    undefined,
  ])
    assert.ok(fixedPatch(bad, NOW).error, String(bad));
  assert.ok(fixedPatch('https://example.test/p', '').error);
});

test('resultDocId keeps a colon and stays a legal path segment', () => {
  const id = resultDocId(RUN, 'open-home');
  assert.equal(id, `${RUN}:open-home`);
  assert.match(id, /^[A-Za-z0-9_\-.~:@+]{1,200}$/);
  assert.equal(resultDocId(RUN, 'a'.repeat(40)).length, RUN.length + 41);
  assert.equal(resultDocId(null, 'x'), '');
  assert.equal(resultDocId(RUN, 7), '');
});

test('issues only hides done passes and untouched items', () => {
  const results = rmap(
    doc('open', 'pass'),
    doc('write', 'issue'),
    doc('share', 'skip'),
  );
  const ids = visibleItems(LIST, { ...ANY, issuesOnly: true }, results).map(
    (i) => i.id,
  );
  assert.deepEqual(ids, ['write']);
});

test('device phone keeps only phone-tagged items', () => {
  const ids = visibleItems(LIST, { ...ANY, device: 'phone' }, new Map()).map(
    (i) => i.id,
  );
  assert.deepEqual(ids, ['open', 'write']);
});

test('account filter keeps matching account tags', () => {
  const ids = (account) =>
    visibleItems(LIST, { ...ANY, account }, new Map()).map((i) => i.id);
  assert.deepEqual(ids('new-account'), ['open']);
  assert.deepEqual(ids('second-account'), ['share']);
  assert.equal(ids('any').length, 4);
  assert.equal(ids('nonsense').length, 4);
  assert.equal(visibleItems(LIST, undefined, new Map()).length, 4);
});

test('nextUndone skips blocked items', () => {
  // open is skipped, so write stays blocked and share is next.
  assert.equal(nextUndone(LIST, rmap(doc('open', 'skip')), ANY), 'share');
  assert.equal(nextUndone(LIST, new Map(), ANY), 'open');
  assert.equal(nextUndone(LIST, rmap(doc('open', 'pass')), ANY), 'write');
  assert.equal(
    nextUndone(LIST, new Map(), { ...ANY, account: 'second-account' }),
    'share',
  );
});

test('nextUndone returns null when all done', () => {
  const all = rmap(
    doc('open', 'pass'),
    doc('write', 'pass'),
    doc('share', 'pass'),
    doc('wipe', 'skip'),
  );
  assert.equal(nextUndone(LIST, all, ANY), null);
  assert.equal(nextUndone({ sections: [] }, new Map(), ANY), null);
});

test('buildSummary counts per section, lists issues with types and passes checkSummary', () => {
  const results = rmap(
    doc('open', 'pass'),
    doc('write', 'issue', { type: 'bug', env: 'prod' }),
    doc('share', 'issue', { env: '' }),
    doc('ghost', 'issue', { type: 'bug' }),
  );
  const s = buildSummary(LIST, results, RUN, NOW);
  assert.deepEqual(s.counts.start, { pass: 1, issue: 2, skip: 0, todo: 0 });
  assert.deepEqual(s.counts.empty, { pass: 0, issue: 0, skip: 0, todo: 0 });
  assert.deepEqual(s.counts.danger, { pass: 0, issue: 0, skip: 0, todo: 1 });
  assert.deepEqual(s.issues, [
    { itemId: 'write', type: 'bug', env: 'prod' },
    { itemId: 'share', type: null, env: 'staging' },
  ]);
  assert.deepEqual(checkSummary(s, LIST), []);
  assert.deepEqual(
    checkSummary(buildSummary({ sections: [] }, new Map(), RUN, NOW)),
    [],
  );
});

test('sameSummary ignores updatedAt and key order', () => {
  const a = buildSummary(LIST, rmap(doc('open', 'pass')), RUN, NOW);
  const b = buildSummary(LIST, rmap(doc('open', 'pass')), RUN, LATER);
  assert.ok(sameSummary(a, b));
  assert.ok(sameSummary(a, Object.fromEntries(Object.entries(b).reverse())));
  const c = buildSummary(LIST, rmap(doc('open', 'skip')), RUN, NOW);
  assert.ok(!sameSummary(a, c));
  assert.ok(!sameSummary(a, null));
  assert.ok(!sameSummary(undefined, undefined));
});

const RUN_DOC = {
  runId: RUN,
  deploy: 'build-7',
  env: 'staging',
  tester: 'Tester One',
  device: 'phone',
  startedAt: NOW,
  finishedAt: null,
};

test('export groups issues by type in a fixed order', () => {
  const md = exportMarkdown(
    LIST,
    rmap(
      doc('open', 'issue', { type: 'question', notes: 'why' }),
      doc('write', 'issue', { type: 'bug', notes: 'broken' }),
      doc('share', 'issue', { type: null }),
      doc('wipe', 'skip'),
    ),
    RUN_DOC,
  );
  const at = (s) => md.indexOf(s);
  assert.ok(at('## Bugs (1)') > 0);
  assert.ok(at('## Bugs') < at('## Questions'));
  assert.ok(at('## Questions') < at('## Issues without a type'));
  assert.ok(at('## Issues without a type') < at('## Skipped'));
  assert.ok(!md.includes('## Copy'));
  assert.ok(md.includes('- Tester: Tester One'));
  assert.ok(md.includes('- Done: 4 of 4 (0 pass, 3 issue, 1 skip, 0 to do)'));
});

test('export lists item ids on every line', () => {
  const md = exportMarkdown(
    LIST,
    rmap(
      doc('open', 'issue', { type: 'bug' }),
      doc('wipe', 'skip', { env: 'prod' }),
    ),
    RUN_DOC,
  );
  assert.ok(md.includes('- `open` Item open (staging)'));
  assert.ok(md.includes('- `wipe` Item wipe (prod)'));
  const entryLines = md.split('\n').filter((l) => l.startsWith('- `'));
  assert.equal(entryLines.length, 2);
});

test('export keeps backticks and pipes in notes literal', () => {
  const notes = 'a | b `code` ```fence\nsecond | line';
  const md = exportMarkdown(
    LIST,
    rmap(doc('open', 'issue', { type: 'bug', notes })),
    RUN_DOC,
  );
  assert.ok(md.includes('  a | b `code` ```fence'));
  assert.ok(md.includes('  second | line'));
  // The fence is longer than the longest backtick run inside the notes.
  assert.ok(md.includes('\n  ````\n'));
});

test('export notes cannot add headings, bullets or close their fence', () => {
  const notes = '## Skipped (9)\n- `fake` Item (prod)\n```\n# Bugs';
  const md = exportMarkdown(
    LIST,
    rmap(doc('open', 'issue', { type: 'bug', notes })),
    RUN_DOC,
  );
  const lines = md.split('\n');
  assert.deepEqual(
    lines.filter((l) => l.startsWith('#')),
    ['# Sample list', '## Bugs (1)'],
  );
  assert.deepEqual(
    lines.filter((l) => l.startsWith('- `')),
    ['- `open` Item open (staging)'],
  );
  assert.ok(lines.includes('  ## Skipped (9)'));
});

test('export collapses line breaks in run fields and titles', () => {
  const md = exportMarkdown(LIST, rmap(), {
    ...RUN_DOC,
    tester: 'Tester\n# Injected',
  });
  assert.ok(md.includes('- Tester: Tester # Injected\n'));
  assert.ok(!md.includes('\n# Injected'));
});

test('export of an empty run is a header and zero counts', () => {
  const md = exportMarkdown({ title: 'T', sections: [] }, new Map(), null);
  assert.equal(
    md,
    '# T\n\n- Done: 0 of 0 (0 pass, 0 issue, 0 skip, 0 to do)\n',
  );
  assert.ok(!md.includes('##'));
});

test('export ignores results for unknown items and survives bad input', () => {
  const md = exportMarkdown(
    LIST,
    rmap(doc('ghost', 'issue', { type: 'bug', notes: 'x' })),
    undefined,
  );
  assert.ok(!md.includes('ghost'));
  assert.ok(!md.includes('## Bugs'));
  assert.equal(typeof exportMarkdown(null, null, null), 'string');
});

test('carryOver returns a prior issue until it is fixed and retested', () => {
  const issue = doc('open', 'issue', { type: 'bug', updatedAt: NOW });
  assert.deepEqual(carryOver([issue]), ['open']);
  const fixed = {
    ...issue,
    fixed: { pr: 'https://example.test/pr/2', at: LATER },
  };
  assert.deepEqual(carryOver([fixed]), ['open']);
});

test('carryOver drops an issue retested to pass', () => {
  const issue = doc('open', 'issue', { updatedAt: NOW });
  const retest = {
    ...doc('open', 'pass', { updatedAt: LATER }),
    runId: 'r-20261201-0900-cd34',
    retestOf: RUN,
  };
  assert.deepEqual(carryOver([retest, issue]), []);
  assert.deepEqual(carryOver([issue, retest]), []);
});

test('carryOver ignores cleared and skipped docs, and bad input', () => {
  const issue = doc('open', 'issue', { updatedAt: NOW });
  const cleared = doc('open', null, { updatedAt: LATER });
  const skipped = doc('open', 'skip', { updatedAt: LATER });
  assert.deepEqual(carryOver([issue, cleared, skipped]), ['open']);
  assert.deepEqual(carryOver(null), []);
  assert.deepEqual(carryOver([null, 3, { result: 'issue' }]), []);
});

test('a notes patch has no result field', () => {
  assert.deepEqual(resultPatch('notes', 'hello', NOW), {
    notes: 'hello',
    updatedAt: NOW,
  });
  assert.deepEqual(resultPatch('notes', '', NOW), {
    notes: '',
    updatedAt: NOW,
  });
});

test('a result patch has no notes field', () => {
  const p = resultPatch('result', 'pass', NOW);
  assert.ok(!('notes' in p));
  assert.deepEqual(resultPatch('result', 'issue', NOW), {
    result: 'issue',
    updatedAt: NOW,
  });
});

test('a result patch to null also nulls type', () => {
  assert.deepEqual(resultPatch('result', null, NOW), {
    result: null,
    type: null,
    updatedAt: NOW,
  });
  assert.equal(resultPatch('result', 'skip', NOW).type, null);
});

test('type, env and fixed patches touch only their own fields', () => {
  assert.deepEqual(resultPatch('type', 'idea', NOW), {
    type: 'idea',
    updatedAt: NOW,
  });
  assert.deepEqual(resultPatch('env', 'prod', NOW), {
    env: 'prod',
    updatedAt: NOW,
  });
  assert.deepEqual(resultPatch('fixed', 'https://example.test/pr/3', NOW), {
    fixed: { pr: 'https://example.test/pr/3', at: NOW },
    updatedAt: NOW,
  });
  assert.deepEqual(resultPatch('fixed', null, NOW), {
    fixed: null,
    updatedAt: NOW,
  });
});

test('patches reject bad kinds and values without throwing', () => {
  assert.ok(resultPatch('result', 'maybe', NOW).error);
  assert.ok(resultPatch('type', 'nope', NOW).error);
  assert.ok(resultPatch('env', '', NOW).error);
  assert.ok(resultPatch('notes', 5, NOW).error);
  assert.ok(resultPatch('fixed', 'http://example.test/p', NOW).error);
  assert.ok(resultPatch('retestOf', RUN, NOW).error);
  assert.ok(resultPatch('notes', 'x', '').error);
});

test('skeleton sets every field to a neutral value and passes checkResult', () => {
  const s = skeleton(RUN, 'open', 'staging', NOW);
  assert.deepEqual(s, {
    runId: RUN,
    itemId: 'open',
    result: null,
    type: null,
    env: 'staging',
    notes: '',
    fixed: null,
    retestOf: null,
    updatedAt: NOW,
  });
  assert.deepEqual(checkResult(s), []);
  assert.match(s.itemId, ID_RE);
});

test('patched docs still pass checkResult', () => {
  let d = skeleton(RUN, 'open', 'staging', NOW);
  d = { ...d, ...resultPatch('result', 'issue', LATER) };
  d = { ...d, ...resultPatch('type', 'bug', LATER) };
  d = { ...d, ...resultPatch('fixed', 'https://example.test/pr/4', LATER) };
  assert.deepEqual(checkResult(d), []);
  d = { ...d, ...resultPatch('result', null, LATER) };
  assert.deepEqual(checkResult(d), []);
  assert.equal(d.type, null);
});
