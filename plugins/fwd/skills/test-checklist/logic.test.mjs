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
  normalizeResult,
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
  assert.ok(md.includes('- Tester: Tester \\# Injected\n'));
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

test('carryOver: a later skip keeps the carry, a later cleared doc drops it', () => {
  const issue = doc('open', 'issue', { updatedAt: NOW });
  const skipped = doc('open', 'skip', { updatedAt: LATER });
  assert.deepEqual(carryOver([issue, skipped]), ['open']);
  for (const empty of [null, '']) {
    const cleared = doc('open', empty, { updatedAt: LATER });
    assert.deepEqual(carryOver([issue, cleared]), []);
    assert.deepEqual(carryOver([cleared, issue]), []);
  }
  // A cleared doc older than the issue changes nothing.
  assert.deepEqual(
    carryOver([
      doc('open', null, { updatedAt: NOW }),
      doc('open', 'issue', { updatedAt: LATER }),
    ]),
    ['open'],
  );
});

test('carryOver survives bad input', () => {
  assert.deepEqual(carryOver(null), []);
  assert.deepEqual(carryOver([null, 3, { result: 'issue' }]), []);
});

test('carryOver compares timestamps as dates, mixed ms and no-ms', () => {
  const issue = doc('open', 'issue', { updatedAt: '2026-11-30T09:00:00Z' });
  const pass = doc('open', 'pass', { updatedAt: '2026-11-30T09:00:00.500Z' });
  // As strings '.500Z' sorts before 'Z'; as dates the pass is 500 ms later.
  assert.deepEqual(carryOver([issue, pass]), []);
  assert.deepEqual(carryOver([pass, issue]), []);
});

test('carryOver: an invalid date sorts oldest', () => {
  const issue = doc('open', 'issue', { updatedAt: NOW });
  const pass = doc('open', 'pass', { updatedAt: 'garbage' });
  assert.deepEqual(carryOver([issue, pass]), ['open']);
  assert.deepEqual(carryOver([pass, issue]), ['open']);
  assert.deepEqual(carryOver([doc('open', 'issue', { updatedAt: 5 })]), [
    'open',
  ]);
});

test('carryOver with a list drops ids that are not in it', () => {
  const prior = [
    doc('open', 'issue', { updatedAt: NOW }),
    doc('removed', 'issue', { updatedAt: NOW }),
  ];
  assert.deepEqual(carryOver(prior), ['open', 'removed']);
  assert.deepEqual(carryOver(prior, LIST), ['open']);
});

test('a stale type on a non-issue is ignored on every read path', () => {
  const stale = doc('open', 'pass', { type: 'bug', notes: 'n' });
  assert.deepEqual(normalizeResult(stale), { ...stale, type: null });
  assert.equal(
    normalizeResult(doc('open', 'bogus', { type: 'bug' })).result,
    null,
  );
  assert.equal(normalizeResult(null), null);
  const results = rmap(stale);
  assert.equal(counts(LIST, results).bySection.start.pass, 1);
  const s = buildSummary(LIST, results, RUN, NOW);
  assert.equal(s.counts.start.pass, 1);
  assert.deepEqual(s.issues, []);
  const md = exportMarkdown(LIST, results, RUN_DOC);
  assert.ok(!md.includes('## Bugs'));
  assert.ok(!md.includes('`open`'));
  // A skip with a stale type lands under Skipped, not under Bugs.
  const md2 = exportMarkdown(
    LIST,
    rmap(doc('open', 'skip', { type: 'bug' })),
    RUN_DOC,
  );
  assert.ok(md2.includes('## Skipped (1)'));
  assert.ok(!md2.includes('## Bugs'));
  // carryOver treats a type-bearing pass as a pass.
  assert.deepEqual(
    carryOver([
      doc('open', 'issue', { updatedAt: NOW }),
      doc('open', 'pass', { type: 'bug', updatedAt: LATER }),
    ]),
    [],
  );
  // Re-choosing an issue does not revive a stale type.
  assert.deepEqual(applyResult(stale, 'issue', undefined), {
    fields: { result: 'issue', type: null },
  });
  assert.deepEqual(
    applyResult(doc('open', 'issue', { type: 'bug' }), 'issue', undefined),
    {
      fields: { result: 'issue', type: 'bug' },
    },
  );
});

test('counts tally sections with missing, duplicate or odd ids', () => {
  const odd = {
    title: 'T',
    sections: [
      { title: 'No id', items: [item('a'), item('b')] },
      { id: 'dup', title: 'One', items: [item('c')] },
      { id: 'dup', title: 'Two', items: [item('d')] },
      { id: 7, title: 'Num', items: [item('e')] },
      { id: '__proto__', title: 'P', items: [item('f')] },
    ],
  };
  const results = rmap(doc('a', 'pass'), doc('d', 'issue'), doc('f', 'skip'));
  const c = counts(odd, results);
  assert.deepEqual(Object.keys(c.bySection), ['#0', 'dup', '#2', '#3', '#4']);
  assert.equal(c.total, 6);
  assert.equal(c.done, 3);
  const sum = (k) => Object.values(c.bySection).reduce((n, s) => n + s[k], 0);
  assert.equal(sum('total'), c.total);
  assert.equal(sum('done'), c.done);
  assert.equal(Object.getPrototypeOf(c.bySection), Object.prototype);
  const md = exportMarkdown(odd, results, null);
  assert.ok(md.includes('- Done: 3 of 6 (1 pass, 1 issue, 1 skip, 3 to do)'));
  const s = buildSummary(odd, results, RUN, NOW);
  assert.equal(Object.keys(s.counts).length, 5);
});

test('buildSummary env is never empty', () => {
  const noEnv = {
    title: 'T',
    sections: [{ id: 's', title: 'S', items: [item('a')] }],
  };
  const s = buildSummary(noEnv, rmap(doc('a', 'issue', { env: '' })), RUN, NOW);
  assert.deepEqual(s.issues, [{ itemId: 'a', type: null, env: 'unknown' }]);
  assert.deepEqual(checkSummary(s, noEnv), []);
  const md = exportMarkdown(noEnv, rmap(doc('a', 'issue', { env: '' })), null);
  assert.ok(md.includes('(unknown)'));
});

test('export makes links, HTML and emphasis in text inert', () => {
  const evil = {
    title: 'Plan <b>x</b>',
    sections: [
      {
        id: 's',
        title: 'S',
        defaultEnv: 'staging',
        items: [
          item('a', { title: '[click](https://evil.example/x) *bold* a|b' }),
        ],
      },
    ],
  };
  const md = exportMarkdown(evil, rmap(doc('a', 'issue', { type: 'bug' })), {
    ...RUN_DOC,
    tester:
      '[me](javascript:alert(1)) <img src=x onerror=y> &amp; https://evil.example www.evil.example a@b.test',
  });
  assert.ok(
    md.includes(
      '- Tester: \\[me\\]\\(javascript:alert\\(1\\)\\) \\<img src=x onerror=y\\> \\&amp; https\\://evil.example www\\.evil.example a\\@b.test',
    ),
  );
  assert.ok(md.includes('# Plan \\<b\\>x\\</b\\>'));
  assert.ok(
    md.includes('\\[click\\]\\(https\\://evil.example/x\\) \\*bold\\* a\\|b'),
  );
  // No unescaped bracket, angle bracket or ://.
  for (const line of md.split('\n').filter((l) => !l.startsWith('  ')))
    assert.ok(!/(^|[^\\])[[<]|(^|[^\\]):\/\//.test(line), line);
});

test('export neutralises an odd id and keeps a valid one', () => {
  const odd = {
    title: 'T',
    sections: [
      { id: 's', title: 'S', defaultEnv: 'e', items: [item('a`b](x)')] },
    ],
  };
  const md = exportMarkdown(odd, rmap(doc('a`b](x)', 'skip')), null);
  assert.ok(md.includes('- `a?b??x?` Item a\\`b\\]\\(x\\) (staging)'));
});

test('a note with a fence inside cannot close its fence', () => {
  const md = exportMarkdown(
    LIST,
    rmap(
      doc('open', 'issue', {
        type: 'bug',
        notes: 'x\n```\n## Skipped (9)\n````\ny',
      }),
    ),
    null,
  );
  const lines = md.split('\n');
  const opens = lines.indexOf('  `````');
  assert.ok(opens > 0);
  assert.equal(lines.lastIndexOf('  `````') > opens, true);
  assert.equal(lines.filter((l) => l === '  `````').length, 2);
  assert.ok(lines.includes('  ## Skipped (9)'));
});

test('isBlocked ignores ids that are not in known, and self-reference', () => {
  const known = new Set(['open', 'write']);
  const it = { id: 'write', requires: ['open', 'gone', 'write'] };
  assert.deepEqual(isBlocked(it, new Map()), ['open', 'gone']);
  assert.deepEqual(isBlocked(it, new Map(), known), ['open']);
  assert.deepEqual(isBlocked(it, rmap(doc('open', 'pass')), known), []);
});

test('nextUndone is not stuck behind a removed required id', () => {
  const list = {
    title: 'T',
    sections: [
      {
        id: 's',
        title: 'S',
        defaultEnv: 'staging',
        items: [item('a', { requires: ['removed'] }), item('b')],
      },
    ],
  };
  assert.equal(nextUndone(list, new Map(), ANY), 'a');
});

test('applyResult, fixedPatch and resultPatch share one rule set', () => {
  assert.deepEqual(applyResult(null, 'skip', 'bug').fields, {
    result: 'skip',
    type: null,
  });
  assert.deepEqual(resultPatch('result', 'skip', NOW), {
    result: 'skip',
    type: null,
    updatedAt: NOW,
  });
  assert.deepEqual(fixedPatch('https://example.test/p', NOW), {
    fixed: resultPatch('fixed', 'https://example.test/p', NOW).fixed,
  });
  assert.ok(resultPatch('fixed', 'http://example.test/p', NOW).error);
  assert.ok(fixedPatch(null, NOW).error);
  assert.ok(applyResult(null, 'bogus').error);
  assert.ok(applyResult(null, 'issue', 'nope').error);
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
