// node --test watchdog-core.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  activityNumbers,
  BACKOFF_CAP_MS,
  BACKOFF_FALLBACK_MS,
  BACKOFF_PAD_MS,
  backoffMs,
  describeBackoff,
  fromRestPull,
  classifyPollError,
  clampToHeartbeat,
  hasSecondaryLimit,
  MAX_FAILURES,
  MAX_RATE_LIMITED_MS,
  positiveOr,
  parseWatchFlags,
  WATCH_DEFAULTS,
  MIN_INTERVAL_S,
  mentionsRateLimit,
  nextPollState,
  rateLimitReset,
  restState,
  checksState,
  climb,
  describeRung,
  describeStalled,
  FLAG_GRACE_MINUTES,
  FLAG_RUNG,
  GROUP_KEY,
  describeEvent,
  heldPrs,
  lookupBatch,
  MAX_LOOKUPS,
  MAX_ERRORS,
  MAX_MISS,
  nextSnapshots,
  quietedNumbers,
  readLadder,
  readSnap,
  settle,
  snapshots,
  stalledGroups,
  stalledPrs,
  transitions,
  wakeClass,
} from './watchdog-core.mjs';

const now = Date.parse('2026-10-27T21:00:00Z');
const pr = (number, updatedAt, isDraft = false) => ({
  number,
  updatedAt,
  isDraft,
});

test('an open PR quiet for 30 minutes or more is stalled, the quietest first', () => {
  const out = stalledPrs(
    [
      pr(1, '2026-10-27T20:45:00Z'),
      pr(2, '2026-10-27T20:30:00Z'),
      pr(3, '2026-10-27T19:00:00Z'),
    ],
    now,
  );
  assert.deepEqual(
    out.map((p) => [p.number, p.quietMinutes]),
    [
      [3, 120],
      [2, 30],
    ],
  );
});

test('a draft is not a lane waiting on anything', () => {
  assert.deepEqual(stalledPrs([pr(4, '2026-10-27T10:00:00Z', true)], now), []);
});

test('a PR labelled hold is waiting on purpose, not stalled', () => {
  const quiet = '2026-10-27T10:00:00Z';
  assert.deepEqual(
    stalledPrs(
      [
        { ...pr(6, quiet), labels: [{ name: 'hold' }] },
        { ...pr(7, quiet), labels: [{ name: 'Hold' }] },
      ],
      now,
    ),
    [],
  );
  assert.equal(
    stalledPrs([{ ...pr(8, quiet), labels: [{ name: 'bug' }] }], now).length,
    1,
  );
  assert.deepEqual(
    heldPrs(
      [
        { ...pr(6, quiet), labels: [{ name: 'hold' }] },
        { ...pr(8, quiet), labels: [] },
      ],
      now,
    ).map((p) => p.number),
    [6],
  );
});

const dep = (n, at, extra = {}) => ({
  ...pr(n, at),
  title: `bump ${n}`,
  headRefName: `dependabot/${n}`,
  labels: [{ name: 'dependencies' }],
  author: { login: 'app/dependabot', is_bot: true },
  ...extra,
});

test('dependency PRs are one stalled item, quiet only when the newest is', () => {
  const out = stalledGroups(
    [
      dep(12, '2026-10-27T19:00:00Z'),
      dep(10, '2026-10-27T20:00:00Z'),
      dep(11, '2026-10-27T19:30:00Z', { author: { login: 'x[bot]' } }),
      pr(5, '2026-10-27T18:00:00Z'),
      dep(13, '2026-10-27T10:00:00Z', { isDraft: true }),
      dep(14, '2026-10-27T10:00:00Z', {
        labels: [{ name: 'dependencies' }, { name: 'hold' }],
      }),
    ],
    now,
  );
  assert.deepEqual(
    out.map((p) => [p.number, p.quietMinutes]),
    [
      [5, 180],
      [GROUP_KEY, 60],
    ],
  );
  assert.deepEqual(out[1].numbers, [10, 11, 12]);
  assert.equal(
    describeStalled(out[1]),
    '  3 dependency PRs quiet, numbers #10 #11 #12 (rung clock 60m)',
  );
  assert.equal(out[0].numbers, undefined);
  // One member touched 10 minutes ago keeps the whole group out of the list.
  assert.deepEqual(
    stalledGroups(
      [dep(10, '2026-10-27T20:00:00Z'), dep(11, '2026-10-27T20:50:00Z')],
      now,
    ),
    [],
  );
});

test('a lone dependency PR keeps the group key but prints as itself', () => {
  const [one] = stalledGroups([dep(10, '2026-10-27T19:00:00Z')], now);
  assert.equal(one.number, GROUP_KEY);
  assert.deepEqual(one.numbers, [10]);
  assert.equal(one.title, 'bump 10');
  assert.equal(
    describeStalled(one),
    '  #10 quiet 120m (rung clock): bump 10 (dependabot/10)',
  );
});

test('only a bot-authored dependencies PR joins the group', () => {
  const out = stalledGroups(
    [
      dep(20, '2026-10-27T19:00:00Z', {
        author: { login: 'alice', is_bot: false },
      }),
      dep(21, '2026-10-27T19:00:00Z', { author: undefined }),
      dep(10, '2026-10-27T19:00:00Z'),
      dep(11, '2026-10-27T19:00:00Z'),
    ],
    now,
  );
  assert.deepEqual(out.map((p) => p.number).sort(), [20, 21, GROUP_KEY]);
  assert.deepEqual(out.find((p) => p.number === GROUP_KEY).numbers, [10, 11]);
  assert.equal(out.find((p) => p.number === 20).numbers, undefined);
});

const run = (status, conclusion) => ({ status, conclusion });
const ctx = (state) => ({ __typename: 'StatusContext', state });

test('checksState names the checks: none, pending, success or failure', () => {
  const cases = [
    [undefined, 'none'],
    [[], 'none'],
    [[run('COMPLETED', 'SUCCESS'), run('COMPLETED', 'SKIPPED')], 'success'],
    [[run('COMPLETED', 'SUCCESS'), run('IN_PROGRESS', '')], 'pending'],
    // Deliberate: pending wins over a red check until every check has finished.
    [[run('COMPLETED', 'FAILURE'), run('QUEUED', '')], 'pending'],
    [[run('COMPLETED', 'SUCCESS'), run('COMPLETED', 'FAILURE')], 'failure'],
    [[run('COMPLETED', 'CANCELLED')], 'failure'],
    [[ctx('SUCCESS')], 'success'],
    [[ctx('PENDING')], 'pending'],
    [[ctx('ERROR')], 'failure'],
  ];
  for (const [rollup, want] of cases) assert.equal(checksState(rollup), want);
});

const snap = (checks, talk = 0, title = 't') => ({ title, checks, talk });
const kinds = (events) => events.map((e) => [e.number, e.kind]);

test('transitions: each change between two polls is one event', () => {
  const cases = [
    [
      'pending to success',
      snap('pending'),
      snap('success'),
      [[1, 'checks-passed']],
    ],
    [
      'pending to failure',
      snap('pending'),
      snap('failure'),
      [[1, 'checks-failed']],
    ],
    [
      'success to failure on a rerun',
      snap('success'),
      snap('failure'),
      [[1, 'checks-failed']],
    ],
    ['none to pending is not an event', snap('none'), snap('pending'), []],
    [
      'success to pending is not an event',
      snap('success'),
      snap('pending'),
      [],
    ],
    ['unchanged', snap('success', 2), snap('success', 2), []],
    [
      'a new comment',
      snap('success', 1),
      snap('success', 2),
      [[1, 'new-talk']],
    ],
    [
      'fewer comments is not an event',
      snap('success', 2),
      snap('success', 1),
      [],
    ],
    [
      'checks and a comment together',
      snap('pending', 0),
      snap('success', 1),
      [
        [1, 'checks-passed'],
        [1, 'new-talk'],
      ],
    ],
  ];
  for (const [name, was, now, want] of cases)
    assert.deepEqual(kinds(transitions({ 1: was }, { 1: now })), want, name);
});

test('transitions: a PR that left the open list is merged or closed, once resolved', () => {
  const prev = { 1: snap('success'), 2: snap('pending') };
  assert.deepEqual(kinds(transitions(prev, {}, { 1: 'merged', 2: 'closed' })), [
    [1, 'merged'],
    [2, 'closed'],
  ]);
  // A failed lookup yields nothing now, and the PR stays remembered for the next poll.
  assert.deepEqual(transitions(prev, {}, {}), []);
  assert.deepEqual(nextSnapshots(prev, {}, {}), prev);
  assert.deepEqual(nextSnapshots(prev, {}, { 1: 'merged', 2: 'closed' }), {});
});

test('transitions: a new PR and a first poll are baselines, and a replay is silent', () => {
  assert.deepEqual(transitions(undefined, { 1: snap('success') }), []);
  assert.deepEqual(transitions({}, { 1: snap('failure', 3) }), []);
  const prev = { 1: snap('pending') };
  const cur = { 1: snap('success') };
  assert.equal(transitions(prev, cur).length, 1);
  assert.deepEqual(transitions(nextSnapshots(prev, cur), cur), []);
});

test('snapshots count reviews and comments and read the checks', () => {
  assert.deepEqual(
    snapshots([
      {
        number: 9,
        title: 'x',
        statusCheckRollup: [run('COMPLETED', 'SUCCESS')],
        reviews: [{}],
        comments: [{}, {}],
      },
      { number: 10, title: 'y' },
    ]),
    {
      9: { ...snap('success', 3, 'x'), talkKnown: false },
      10: { ...snap('none', 0, 'y'), talkKnown: false },
    },
  );
});

test('snapshots skip drafts and held PRs, so they raise no events', () => {
  const base = { title: 't', statusCheckRollup: [] };
  const out = snapshots([
    { ...base, number: 1 },
    { ...base, number: 2, isDraft: true },
    { ...base, number: 3, labels: [{ name: 'hold' }] },
    { ...base, number: 4, labels: [{ name: 'bug' }] },
  ]);
  assert.deepEqual(Object.keys(out), ['1', '4']);
});

test('a PR that turns draft or held forgets its snapshot, so a later merge raises no event', () => {
  const prs = [
    { number: 1, isDraft: true },
    { number: 2, labels: [{ name: 'hold' }] },
    { number: 3, labels: [] },
  ];
  assert.deepEqual(quietedNumbers(prs), [1, 2]);
  const prev = { 1: snap('success'), 2: snap('success'), 3: snap('success') };
  assert.deepEqual(
    Object.keys(nextSnapshots(prev, {}, {}, [], quietedNumbers(prs))),
    ['3'],
  );
});

test('snapshots do not count the user or bot authors as new talk', () => {
  const by = (login) => ({ author: login ? { login } : undefined });
  const p = {
    number: 1,
    title: 't',
    reviews: [by('me'), by('ci-helper[bot]'), by('other')],
    comments: [by('Me'), by('dependabot[bot]'), by('other'), by(null)],
  };
  const talk = (me) => snapshots([p], me)[1].talk;
  assert.equal(talk('me'), 3); // other review, other comment, authorless comment
  assert.equal(talk(null), 5); // login lookup failed: only bots are filtered
});

test('a gone PR that never resolves is dropped after five misses, five lookups at a time', () => {
  let snaps = { 1: snap('success') };
  for (let i = 1; i < MAX_MISS; i++) {
    assert.deepEqual(lookupBatch(snaps, []), ['1']);
    snaps = nextSnapshots(snaps, {}, {}, ['1']);
    assert.equal(snaps[1].miss, i);
  }
  assert.deepEqual(nextSnapshots(snaps, {}, {}, ['1']), {});
  // Untried PRs are kept as they were; an open PR is never looked up.
  assert.deepEqual(nextSnapshots(snaps, {}, {}, []), snaps);
  assert.deepEqual(lookupBatch({ 1: snap('success') }, [1]), []);
  const many = Object.fromEntries(
    [1, 2, 3, 4, 5, 6, 7].map((n) => [n, snap('success')]),
  );
  assert.equal(lookupBatch(many, []).length, MAX_LOOKUPS);
  assert.deepEqual(
    lookupBatch({ 1: { ...snap('x'), miss: 3 }, 2: snap('x') }, []),
    ['2', '1'],
  );
});

test('wakeClass: quiet, then event, then the timer alone', () => {
  const ev = [{ number: 1, kind: 'merged' }];
  const st = [{ number: 2 }];
  const cases = [
    [{ events: ev, stalled: st }, 'quiet'], // a due rung is never hidden under event
    [{ events: ev }, 'event'],
    [{ stalled: st }, 'quiet'],
    [{}, 'heartbeat'],
  ];
  for (const [input, want] of cases) assert.equal(wakeClass(input), want);
});

test('describeEvent reads as one line naming the PR and the change', () => {
  assert.equal(
    describeEvent({ number: 7, title: 'Add x', kind: 'closed' }),
    '  #7 closed without merging: Add x',
  );
});

const T0 = Date.parse('2026-10-27T21:00:00Z');
const MIN = 60_000;
const quiet = (number, minutes, at = 'u1') => ({
  number,
  updatedAt: at,
  quietMinutes: minutes,
});
const entry = (rung, ts = T0, extra = {}) => ({
  rung,
  at: 'u1',
  ts,
  ...extra,
});

test('climb: a PR reaches rungs 1 to 3 as it stays quiet, once each', () => {
  const cases = [
    [29, undefined, null],
    [30, undefined, 1],
    [45, entry(1), null],
    [60, entry(1), 2],
    [119, entry(2), null],
    [120, entry(2), 3],
    [500, undefined, 3], // first seen long after: highest timed rung only
  ];
  for (const [minutes, was, want] of cases) {
    const { due, next } = climb([quiet(1, minutes)], was && { 1: was }, [], T0);
    assert.equal(due[0]?.rung ?? null, want, `${minutes}m after ${was?.rung}`);
    assert.equal(next[1]?.rung ?? 0, want ?? was?.rung ?? 0);
  }
});

test('climb: rung 4 waits out the grace after rung 3, then stays put', () => {
  const at3 = { 1: entry(3) };
  const grace = FLAG_GRACE_MINUTES * MIN;
  assert.deepEqual(climb([quiet(1, 130)], at3, [], T0 + 2 * MIN).due, []);
  assert.deepEqual(climb([quiet(1, 130)], at3, [], T0 + grace - 1).due, []);
  const { due, next } = climb([quiet(1, 130)], at3, [], T0 + grace);
  assert.deepEqual(
    due.map((p) => p.rung),
    [FLAG_RUNG],
  );
  assert.deepEqual(climb([quiet(1, 400)], next, [], T0 + 2 * grace).due, []);
});

test('climb: a PR first seen long quiet reports rung 3, and rung 4 only after grace', () => {
  const first = climb([quiet(1, 900)], {}, [], T0);
  assert.deepEqual(
    first.due.map((p) => p.rung),
    [3],
  );
  assert.deepEqual(
    climb([quiet(1, 900)], first.next, [], T0 + 2 * MIN).due,
    [],
  );
});

test('climb: new activity or leaving the stalled list resets the rung', () => {
  const was = { 1: entry(3), 2: entry(2) };
  assert.equal(climb([quiet(1, 35, 'u2')], was, [], T0).due[0].rung, 1);
  assert.equal(
    climb([quiet(1, 35, 'u2')], was, [], T0 + 99 * 60 * MIN).due[0].rung,
    1,
  ); // never straight to 4
  assert.deepEqual(climb([], was, [], T0).next, {});
});

test('climb: an event with the same updatedAt counts quiet from the event', () => {
  const was = { 1: entry(3, T0 - 90 * MIN) };
  const hit = climb([quiet(1, 300)], was, [1], T0);
  assert.deepEqual(hit.due, []); // no replay of rungs 3 and 4
  assert.equal(hit.next[1].rung, 0);
  // 29 minutes on: nothing; 30: rung 1; later rungs follow the event time.
  assert.deepEqual(climb([quiet(1, 329)], hit.next, [], T0 + 29 * MIN).due, []);
  const r1 = climb([quiet(1, 330)], hit.next, [], T0 + 30 * MIN);
  assert.deepEqual(
    r1.due.map((p) => p.rung),
    [1],
  );
  const r2 = climb([quiet(1, 361)], r1.next, [], T0 + 61 * MIN);
  assert.deepEqual(
    r2.due.map((p) => p.rung),
    [2],
  );
});

test('readLadder keeps good entries and starts over on damage', () => {
  assert.deepEqual(readLadder({ 1: { rung: 2, at: 'u', ts: 5 } }), {
    1: { rung: 2, at: 'u', ts: 5 },
  });
  for (const bad of [
    undefined,
    null,
    'x',
    [],
    { 1: { rung: 9, at: 'u', ts: 5 } },
    { 1: { rung: 2, at: 'u' } },
    { 1: 3 },
  ])
    assert.deepEqual(readLadder(bad), {});
});

test('the rung and its instruction are named for the orchestrator', () => {
  assert.match(describeRung({ rung: 1 }), /^ {4}rung 1: nudge: tell the lane/);
  assert.match(describeRung({ rung: 4 }), /flag for the user/);
});

test('readSnap treats a null or damaged snap as empty and keeps good entries', () => {
  for (const bad of [undefined, null, 'x', 3, []]) {
    assert.deepEqual(readSnap(bad), {});
    // The calls the watchdog makes on it must not throw.
    assert.deepEqual(lookupBatch(readSnap(bad), []), []);
    assert.deepEqual(transitions(readSnap(bad), {}), []);
  }
  assert.deepEqual(readSnap({ 1: snap('success'), 2: null, 3: 'x' }), {
    1: snap('success'),
  });
});

test('settle: only a definite OPEN is a miss; a failed lookup is neither miss nor resolution', () => {
  const { resolved, open } = settle(['1', '2', '3', '4'], {
    1: 'MERGED',
    2: 'CLOSED',
    3: 'OPEN',
  }); // 4: lookup failed
  assert.deepEqual(resolved, { 1: 'merged', 2: 'closed' });
  assert.deepEqual(open, ['3']);
  // Five failed lookups in a row leave the snapshot untouched, so the merge still fires.
  let snaps = { 4: snap('success') };
  for (let i = 0; i < MAX_MISS + 1; i++) {
    const s = settle(['4'], {});
    snaps = nextSnapshots(snaps, {}, s.resolved, s.open, [], s.failed);
  }
  assert.equal(snaps[4].miss, undefined); // no miss was counted
  const done = settle(['4'], { 4: 'MERGED' }).resolved;
  assert.deepEqual(
    transitions(snaps, {}, done).map((e) => e.kind),
    ['merged'],
  );
});

test('a lookup that always errors is dropped after MAX_ERRORS, and does not starve the rest', () => {
  let snaps = { 4: snap('success') };
  for (let i = 1; i < MAX_ERRORS; i++) {
    snaps = nextSnapshots(snaps, {}, {}, [], [], ['4']);
    assert.equal(snaps[4].err, i);
  }
  assert.deepEqual(nextSnapshots(snaps, {}, {}, [], [], ['4']), {});
  // PRs with errors sort after fresh ones, so six failing PRs cannot hide a seventh.
  const many = Object.fromEntries(
    [1, 2, 3, 4, 5, 6].map((n) => [n, { ...snap('x'), err: 10 }]),
  );
  many[7] = snap('x');
  assert.ok(lookupBatch(many, []).includes('7'));
});

test('a check flip alone does not restart the quiet clock; talk does', () => {
  const evs = [
    { number: 1, kind: 'checks-failed' },
    { number: 2, kind: 'checks-passed' },
    { number: 3, kind: 'new-talk' },
    { number: 4, kind: 'merged' },
  ];
  assert.deepEqual(activityNumbers(evs), [3]);
  // A flaky check flipping every hour keeps the ladder climbing to rung 1.
  const was = { 1: entry(0, T0 - 60 * MIN, { since: T0 - 31 * MIN }) };
  const hit = climb([quiet(1, 31)], was, activityNumbers(evs.slice(0, 1)), T0);
  assert.deepEqual(
    hit.due.map((p) => p.rung),
    [1],
  );
});

test('talk is skipped only on the poll where the login first resolves', () => {
  const unknown = (talk) => ({ ...snap('success', talk), talkKnown: false });
  // Unknown on both polls: all talk counts, so a new comment still raises an event.
  assert.deepEqual(
    transitions({ 1: unknown(2) }, { 1: unknown(3) }).map((e) => e.kind),
    ['new-talk'],
  );
  // Unknown then known: not comparable, so no event.
  assert.deepEqual(
    transitions({ 1: unknown(2) }, { 1: snap('success', 3) }),
    [],
  );
});

test('a baseline taken without the login skips one talk compare', () => {
  const p = {
    number: 1,
    title: 't',
    reviews: [],
    comments: [
      { author: { login: 'me' } },
      { author: { login: 'me' } },
      { author: { login: 'other' } },
    ],
  };
  const first = snapshots([p], null)[1]; // login lookup failed: talk 3, unknown
  assert.equal(first.talkKnown, false);
  const second = snapshots([p], 'me')[1]; // talk 1
  assert.deepEqual(transitions({ 1: first }, { 1: second }), []);
  // Once known, a real new comment is an event again.
  const third = {
    ...second,
    talk: second.talk + 1,
  };
  assert.deepEqual(
    transitions({ 1: second }, { 1: third }).map((e) => e.kind),
    ['new-talk'],
  );
  // An old snapshot without the flag is read as known.
  assert.equal(
    transitions({ 1: snap('success', 1) }, { 1: snap('success', 2) }).length,
    1,
  );
});

test('climb: a due PR carries the rung-clock minutes, not the updatedAt age', () => {
  const was = { 1: entry(0, T0 - 60 * MIN, { since: T0 - 31 * MIN }) };
  const { due } = climb([quiet(1, 500)], was, [], T0);
  assert.equal(due[0].quietMinutes, 31);
});

test('climb: a dependency group keeps one ladder as members come and go', () => {
  const at = (h) => `2026-10-27T${h}Z`;
  const poll = (prs, ladder = {}, reset = []) =>
    climb(stalledGroups(prs, now), ladder, reset, T0);
  // (a) the lowest member merges after rung 3: no re-fire, the entry stays under the group key.
  const first = poll([dep(10, at('19:00:00')), dep(11, at('19:00:00'))]);
  assert.equal(first.due[0].rung, 3);
  assert.deepEqual(Object.keys(first.next), [GROUP_KEY]);
  const afterMerge = poll([dep(11, at('19:00:00'))], first.next);
  assert.deepEqual(afterMerge.due, []);
  assert.equal(afterMerge.next[GROUP_KEY].rung, 3);
  // (b) the newest member leaves, so updatedAt regresses: the rung and stored time are kept.
  const held3 = { [GROUP_KEY]: entry(3, T0, { at: at('19:30:00') }) };
  const regressed = poll([dep(10, at('19:00:00'))], held3);
  assert.deepEqual(regressed.due, []);
  assert.equal(regressed.next[GROUP_KEY].rung, 3);
  assert.equal(regressed.next[GROUP_KEY].at, at('19:30:00'));
  // A forward move is real activity and starts the group over: 60 minutes quiet is rung 2.
  const forward = poll([dep(10, at('20:00:00'))], held3);
  assert.equal(forward.due[0].rung, 2);
  assert.equal(forward.next[GROUP_KEY].at, at('20:00:00'));
  // (c) an event on a member that is not the lowest resets the group; another PR's does not (the ladder
  // continues to rung 3).
  const two = { [GROUP_KEY]: entry(2, T0, { at: at('19:00:00') }) };
  const members = [
    dep(10, at('19:00:00')),
    dep(11, at('19:00:00')),
    dep(12, at('19:00:00')),
  ];
  const reset = poll(members, two, [12]);
  assert.deepEqual(reset.due, []);
  assert.deepEqual(reset.next[GROUP_KEY], {
    rung: 0,
    at: at('19:00:00'),
    ts: T0,
    since: T0,
  });
  assert.equal(poll(members, two, [99]).next[GROUP_KEY].rung, 3);
  // (d) shrinking to one member and growing back never re-fires a rung already reported.
  const lone = poll([dep(11, at('19:00:00'))], first.next);
  const again = poll(members.slice(0, 2), lone.next);
  assert.deepEqual([lone.due, again.due], [[], []]);
});

test('mentionsRateLimit and hasSecondaryLimit read the error text', () => {
  for (const m of [
    'GraphQL: API rate limit already exceeded for user ID 1. (graphql)',
    'gh: API rate limit exceeded for user ID 1. (HTTP 403)',
    'You have exceeded a secondary rate limit. Please wait',
    'gh: You have triggered an abuse detection mechanism (HTTP 403)',
    '{"errors":[{"type":"RATE_LIMITED"}]}',
  ])
    assert.equal(mentionsRateLimit(m), true, m);
  for (const m of [
    '',
    undefined,
    'gh: Not Found (HTTP 404)',
    'connection reset by peer',
    'Please retry later (HTTP 503)',
  ])
    assert.equal(mentionsRateLimit(m), false, String(m));
  assert.equal(
    hasSecondaryLimit('You have exceeded a secondary rate limit'),
    true,
  );
  assert.equal(hasSecondaryLimit('gh: abuse detection mechanism'), true);
  assert.equal(
    hasSecondaryLimit('API rate limit exceeded for user ID 1'),
    false,
  );
  assert.equal(hasSecondaryLimit('retry later'), false);
});

const exhausted = (resetSec) => ({
  resources: {
    core: { remaining: 0, reset: resetSec },
    graphql: { remaining: 9, reset: 1 },
  },
});
const healthy = {
  resources: {
    core: { remaining: 4000, reset: 5 },
    graphql: { remaining: 4000, reset: 5 },
  },
};

test('classifyPollError: a rate limit needs an exhausted bucket or secondary wording', () => {
  // an exhausted bucket wins, whatever the text says
  assert.deepEqual(
    classifyPollError(
      'gh: API rate limit exceeded (HTTP 403)',
      exhausted(1234),
    ),
    {
      kind: 'rate-limit',
      resetSec: 1234,
    },
  );
  assert.equal(
    classifyPollError('connection reset', exhausted(1234)).kind,
    'rate-limit',
  );
  // secondary wording has no reset time
  assert.deepEqual(
    classifyPollError('You have exceeded a secondary rate limit', healthy),
    {
      kind: 'rate-limit',
      resetSec: null,
    },
  );
  assert.equal(
    classifyPollError('abuse detection mechanism', null).kind,
    'rate-limit',
  );
  // an outage that merely says "rate limit" or "retry later" is an ordinary failure
  assert.equal(
    classifyPollError('API rate limit exceeded', healthy).kind,
    'failure',
  );
  assert.equal(
    classifyPollError('API rate limit exceeded', null).kind,
    'failure',
  );
  assert.equal(
    classifyPollError('Please retry later (HTTP 503)', null).kind,
    'failure',
  );
  assert.equal(classifyPollError('', undefined).kind, 'failure');
});

test('nextPollState: a rate limit counts a wait, never a failure, and ends after three hours', () => {
  assert.equal(MAX_RATE_LIMITED_MS, 3 * 60 * 60_000);
  const t0 = 1_000_000;
  let st = nextPollState({ waits: 0, failures: 3 }, 'rate-limit', t0);
  assert.deepEqual(st, { waits: 1, failures: 3, since: t0, exit: null });
  // 65-minute waits: the second and third polls are inside the window, the fourth is not
  st = nextPollState(st, 'rate-limit', t0 + 65 * 60_000);
  st = nextPollState(st, 'rate-limit', t0 + 130 * 60_000);
  assert.deepEqual([st.waits, st.since, st.exit], [3, t0, null]);
  st = nextPollState(st, 'rate-limit', t0 + 195 * 60_000);
  assert.equal(st.exit, 'rate-limit');
  assert.equal(st.failures, 3);
  // the cutoff is exact
  assert.equal(
    nextPollState({ since: t0 }, 'rate-limit', t0 + MAX_RATE_LIMITED_MS - 1)
      .exit,
    null,
  );
  assert.equal(
    nextPollState({ since: t0 }, 'rate-limit', t0 + MAX_RATE_LIMITED_MS).exit,
    'rate-limit',
  );
});

test('nextPollState: a successful poll resets the counters and the clock', () => {
  assert.deepEqual(
    nextPollState({ waits: 11, failures: 4, since: 5 }, 'ok', 99),
    { waits: 0, failures: 0, since: null, exit: null },
  );
  // so a limit that lifts and returns starts its three hours over
  const t0 = 1_000_000;
  let st = nextPollState({}, 'rate-limit', t0);
  st = nextPollState(st, 'ok', t0 + 2 * 3_600_000);
  st = nextPollState(st, 'rate-limit', t0 + 4 * 3_600_000);
  assert.deepEqual(st, {
    waits: 1,
    failures: 0,
    since: t0 + 4 * 3_600_000,
    exit: null,
  });
});

test('nextPollState: failures end the run at five, and break a run of waits', () => {
  let st = { waits: 0, failures: 0 };
  for (let i = 1; i < MAX_FAILURES; i++) {
    st = nextPollState(st, 'failure', 1);
    assert.deepEqual(st, { waits: 0, failures: i, since: null, exit: null });
  }
  assert.equal(nextPollState(st, 'failure', 1).exit, 'failure');
  // a failure between limits ends the run of waits: only consecutive ones count
  const broken = nextPollState({ waits: 8, since: 1 }, 'failure', 2);
  assert.deepEqual([broken.waits, broken.since], [0, null]);
});

test('parseWatchFlags applies the real defaults, rejects bad values and floors the interval', () => {
  const parse = (o) => parseWatchFlags((name) => o[name]);
  assert.deepEqual(parse({}), WATCH_DEFAULTS);
  assert.equal(MIN_INTERVAL_S, 30);
  for (const bad of ['abc', '0', '-1', '', 'NaN']) {
    assert.deepEqual(
      parse({ stall: bad, heartbeat: bad, interval: bad }),
      WATCH_DEFAULTS,
      bad,
    );
  }
  assert.equal(parse({ interval: '0.01' }).interval, 30);
  assert.equal(parse({ interval: '29' }).interval, 30);
  assert.equal(parse({ interval: '30' }).interval, 30);
  assert.equal(parse({ interval: '90' }).interval, 90);
  assert.equal(parse({ stall: '45', heartbeat: '60' }).stall, 45);
});

test('positiveOr keeps a positive finite number and falls back otherwise', () => {
  assert.equal(positiveOr('90', 150), 90);
  assert.equal(positiveOr(45, 150), 45);
  assert.equal(positiveOr('0.5', 150), 0.5);
  for (const bad of [
    undefined,
    null,
    '',
    'soon',
    NaN,
    Infinity,
    '0',
    0,
    '-5',
    -5,
  ])
    assert.equal(positiveOr(bad, 150), 150, String(bad));
});

test('clampToHeartbeat cuts a wait to the time left, and never goes negative', () => {
  const now = 1_000_000;
  assert.equal(clampToHeartbeat(120_000, now, now + 600_000), 120_000);
  assert.equal(
    clampToHeartbeat(65 * 60_000, now, now + 10 * 60_000),
    10 * 60_000,
  );
  assert.equal(clampToHeartbeat(120_000, now, now), 0);
  assert.equal(clampToHeartbeat(120_000, now, now - 5_000), 0);
  // a heartbeat that is not a finite time cannot clamp: the wait stands
  for (const bad of [NaN, undefined, Infinity])
    assert.equal(clampToHeartbeat(120_000, now, bad), 120_000, String(bad));
});

test('rateLimitReset is the latest reset among the exhausted polled buckets', () => {
  const answer = (core, graphql, search) => ({
    resources: {
      core: { remaining: core[0], reset: core[1] },
      graphql: { remaining: graphql[0], reset: graphql[1] },
      search: { remaining: search[0], reset: search[1] },
    },
  });
  assert.equal(rateLimitReset(answer([0, 1000], [10, 2000], [0, 9000])), 1000);
  assert.equal(rateLimitReset(answer([10, 1000], [0, 2000], [5, 9000])), 2000);
  assert.equal(rateLimitReset(answer([0, 1000], [0, 2000], [5, 9000])), 2000);
  assert.equal(rateLimitReset(answer([10, 1000], [10, 2000], [0, 9000])), null);
  assert.equal(rateLimitReset({}), null);
  assert.equal(rateLimitReset(null), null);
  assert.equal(
    rateLimitReset({ resources: { core: { remaining: 0, reset: 'soon' } } }),
    null,
  );
});

test('backoffMs waits for the reset plus a pad, within the floor and the cap', () => {
  const t = 1_000_000_000_000;
  const reset = t / 1000 + 600;
  assert.deepEqual(backoffMs(reset, t), {
    ms: 600_000 + BACKOFF_PAD_MS,
    capped: false,
  });
  // a reset already past waits at least the floor (the poll interval)
  assert.deepEqual(backoffMs(t / 1000 - 30, t, { floorMs: 120_000 }), {
    ms: 120_000,
    capped: false,
  });
  // a reset further away than the cap is cut to it, and says so
  assert.deepEqual(backoffMs(t / 1000 + 4 * 3600, t), {
    ms: BACKOFF_CAP_MS,
    capped: true,
  });
  // no reset time (a secondary limit) uses the fixed wait
  assert.deepEqual(backoffMs(null, t), {
    ms: BACKOFF_FALLBACK_MS,
    capped: false,
  });
  assert.equal(backoffMs(undefined, t).ms, BACKOFF_FALLBACK_MS);
});

test('describeBackoff says how long, why, and that it is not a failure', () => {
  const known = describeBackoff({ ms: 600_000, capped: false }, true);
  assert.match(known, /waiting 10m until the limit resets/);
  assert.match(known, /Not counted as a failed poll/);
  assert.match(
    describeBackoff({ ms: 300_000, capped: false }, false),
    /no reset time given/,
  );
  assert.match(
    describeBackoff({ ms: BACKOFF_CAP_MS, capped: true }, true),
    /capped/,
  );
});

test('fromRestPull maps a REST pull request to the lean list shape', () => {
  const rest = {
    number: 7,
    title: 'Bump x',
    updated_at: '2026-12-09T10:00:00Z',
    draft: false,
    head: { ref: 'dependabot/x' },
    labels: [{ name: 'dependencies', id: 1 }],
    user: { login: 'dependabot[bot]', type: 'Bot' },
  };
  assert.deepEqual(fromRestPull(rest), {
    number: 7,
    title: 'Bump x',
    updatedAt: '2026-12-09T10:00:00Z',
    isDraft: false,
    headRefName: 'dependabot/x',
    labels: [{ name: 'dependencies' }],
    author: { login: 'dependabot[bot]', is_bot: true },
  });
  const sparse = fromRestPull({
    number: 8,
    draft: true,
    user: { login: 'hugh', type: 'User' },
  });
  assert.equal(sparse.isDraft, true);
  assert.deepEqual(sparse.labels, []);
  assert.equal(sparse.author.is_bot, false);
  // the mapped shape feeds the existing logic: a dependency bot PR is grouped
  assert.equal(
    stalledGroups([fromRestPull(rest)], Date.parse('2026-12-09T12:00:00Z'))[0]
      .number,
    GROUP_KEY,
  );
});

test('restState uses the gh vocabulary: MERGED, CLOSED, OPEN, or undefined', () => {
  assert.equal(
    restState({ state: 'closed', merged_at: '2026-12-09T10:00:00Z' }),
    'MERGED',
  );
  assert.equal(restState({ state: 'closed', merged: true }), 'MERGED');
  assert.equal(restState({ state: 'closed', merged_at: null }), 'CLOSED');
  assert.equal(restState({ state: 'open' }), 'OPEN');
  assert.equal(restState({}), undefined);
  assert.equal(restState(null), undefined);
});
