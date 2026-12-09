// Which open PRs have gone quiet, kept pure so it is testable. A PR is quiet when nothing has
// touched it (a push, a review, a comment) for `stallMinutes`: the sign a lane has stopped,
// or is waiting on something that will never notify it.

// A PR held on purpose carries this label: it is not a lane that stopped.
export const HOLD_LABEL = 'hold';
const hasLabel = (p, name) =>
  (p.labels ?? []).some((l) => (l?.name ?? l).toLowerCase() === name);
export const held = (p) => hasLabel(p, HOLD_LABEL);

// Dependency-bot PRs (the `dependencies` label, bot author) land in bursts, so they share one
// quiet clock and one ladder entry.
export const DEPENDENCY_LABEL = 'dependencies';
// The group's ladder key. A string, so it never collides with a PR number.
export const GROUP_KEY = 'dependencies';
const fromBot = (p) =>
  p.author?.is_bot === true ||
  (p.author?.login ?? '').toLowerCase().endsWith('[bot]');
export const dependency = (p) => hasLabel(p, DEPENDENCY_LABEL) && fromBot(p);

export function stalledPrs(prs, now, stallMinutes = 30) {
  return prs
    .filter((p) => !p.isDraft && !held(p))
    .map((p) => ({
      ...p,
      quietMinutes: Math.floor((now - Date.parse(p.updatedAt)) / 60_000),
    }))
    .filter((p) => p.quietMinutes >= stallMinutes)
    .sort((a, b) => b.quietMinutes - a.quietMinutes);
}

/**
 * Collapses the open, non-draft, non-held, bot-authored `dependencies` PRs into one item under the
 * fixed GROUP_KEY, so its ladder survives members merging, closing, being held or drafted. It
 * lists `numbers`, and its `updatedAt` is the newest member's, so it is quiet only once every
 * member is. One member keeps its own title and branch; two or more are titled as a group. Other
 * PRs pass through unchanged.
 */
export function groupDependencies(prs) {
  const deps = prs.filter((p) => !p.isDraft && !held(p) && dependency(p));
  if (!deps.length) return prs;
  const numbers = deps.map((p) => p.number).sort((a, b) => a - b);
  const newest = deps.reduce((a, b) =>
    Date.parse(b.updatedAt) > Date.parse(a.updatedAt) ? b : a,
  );
  return [
    ...prs.filter((p) => !deps.includes(p)),
    {
      ...newest,
      number: GROUP_KEY,
      numbers,
      ...(numbers.length > 1 && { title: `${numbers.length} dependency PRs` }),
    },
  ];
}

/** stalledPrs with the dependency PRs counted as one item, so a burst climbs the ladder once. */
export const stalledGroups = (prs, now, stallMinutes = 30) =>
  stalledPrs(groupDependencies(prs), now, stallMinutes);

/** The report line for a stalled item: a group of two or more is one line listing its numbers. */
export const describeStalled = (p) =>
  p.numbers?.length > 1
    ? `  ${p.numbers.length} dependency PRs quiet, numbers ${p.numbers.map((n) => `#${n}`).join(' ')} (rung clock ${p.quietMinutes}m)`
    : `  #${p.numbers?.[0] ?? p.number} quiet ${p.quietMinutes}m (rung clock): ${p.title} (${p.headRefName})`;

/** The open PRs held on purpose, the quietest first, so every report shows a hold left behind. */
export function heldPrs(prs, now) {
  return prs
    .filter((p) => !p.isDraft && held(p))
    .map((p) => ({
      ...p,
      quietMinutes: Math.floor((now - Date.parse(p.updatedAt)) / 60_000),
    }))
    .sort((a, b) => b.quietMinutes - a.quietMinutes);
}

// State transitions seen between two polls. The state file keeps one small snapshot per PR, and
// a wake reports what changed since the last one: checks finished, a merge, a close, new talk.

const FAILED = new Set([
  'FAILURE',
  'TIMED_OUT',
  'CANCELLED',
  'STARTUP_FAILURE',
  'ACTION_REQUIRED',
  'ERROR',
]);

/** One word for a PR's checks: none, pending, success or failure (pending wins until all finish). */
export function checksState(rollup = []) {
  if (!rollup?.length) return 'none';
  const result = (c) => (c.conclusion ?? c.state ?? '').toUpperCase();
  const done = (c) =>
    c.__typename === 'StatusContext'
      ? !['PENDING', 'EXPECTED', ''].includes(result(c))
      : (c.status ?? '').toUpperCase() === 'COMPLETED';
  // Deliberate: a red check is not news until every check has finished, so pending wins first.
  if (!rollup.every(done)) return 'pending';
  return rollup.some((c) => FAILED.has(result(c))) ? 'failure' : 'success';
}

// Talk from the user's own login or a [bot] author is not news to the orchestrator.
const fromOthers = (me) => (x) => {
  const login = (x?.author?.login ?? '').toLowerCase();
  return !login.endsWith('[bot]') && (!me || login !== me.toLowerCase());
};

/**
 * What a poll remembers about each open PR, by number. `talk` counts reviews plus comments by
 * anyone but `me` and bots. Drafts and held PRs get no snapshot, so they raise no events.
 */
export function snapshots(prs, me = null) {
  return Object.fromEntries(
    prs
      .filter((p) => !p.isDraft && !held(p))
      .map((p) => [
        p.number,
        {
          title: p.title,
          checks: checksState(p.statusCheckRollup),
          talk:
            (p.reviews ?? []).filter(fromOthers(me)).length +
            (p.comments ?? []).filter(fromOthers(me)).length,
          // Without a login the count includes the user's own talk: not comparable later.
          ...(me ? {} : { talkKnown: false }),
        },
      ]),
  );
}

/** The numbers of open PRs that are drafts or held: they raise no events. */
export const quietedNumbers = (prs) =>
  prs.filter((p) => p.isDraft || held(p)).map((p) => p.number);

/** The snapshots from the state file, or {} when missing or damaged (a null `snap` included). */
export function readSnap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw).filter(
      ([, e]) => e && typeof e === 'object' && !Array.isArray(e),
    ),
  );
}

export const MAX_MISS = 5;
export const MAX_ERRORS = 20;
export const MAX_LOOKUPS = 5;

/** The remembered PRs missing from the open list to look up this poll, the fewest misses first. */
export function lookupBatch(prev = {}, open = [], cap = MAX_LOOKUPS) {
  const isOpen = new Set(open.map(String));
  return Object.keys(prev)
    .filter((n) => !isOpen.has(n))
    .sort(
      (a, b) =>
        (prev[a].miss ?? 0) +
        (prev[a].err ?? 0) -
        ((prev[b].miss ?? 0) + (prev[b].err ?? 0)),
    )
    .slice(0, cap);
}

/**
 * The events between the previous snapshots and now. `cur` is the open PRs; `resolved` maps a
 * number that left the open list to 'merged' or 'closed' (absent when it could not be looked up,
 * so it is tried again next poll). A PR with no previous snapshot is a baseline, not an event.
 */
export function transitions(prev = {}, cur = {}, resolved = {}) {
  const events = [];
  for (const [n, was] of Object.entries(prev)) {
    const number = Number(n);
    const now = cur[n];
    if (!now) {
      if (resolved[n])
        events.push({ number, title: was.title, kind: resolved[n] });
      continue;
    }
    if (
      now.checks !== was.checks &&
      ['success', 'failure'].includes(now.checks)
    )
      events.push({
        number,
        title: now.title,
        kind: now.checks === 'success' ? 'checks-passed' : 'checks-failed',
      });
    // A baseline taken before the login was known counted the user's own talk, so the one poll
    // where the login first resolves is not comparable. Unknown on both sides: count all talk.
    const loginJustResolved =
      was.talkKnown === false && now.talkKnown !== false;
    if (!loginJustResolved && now.talk > was.talk)
      events.push({ number, title: now.title, kind: 'new-talk' });
  }
  return events;
}

/**
 * Sorts the `gh pr view` answers for the gone PRs (number to 'MERGED', 'CLOSED', 'OPEN', or
 * undefined for a failed lookup). Only a definite OPEN is a miss. A failure is neither a miss nor
 * a resolution: it is listed in `failed`, which nextSnapshots counts against a separate, larger
 * error budget (MAX_ERRORS), so a transient error does not use up the miss budget but a lookup
 * that never works is still dropped.
 */
export function settle(tried = [], answers = {}) {
  const resolved = {};
  const open = [];
  const failed = [];
  for (const n of tried) {
    if (answers[n] === 'MERGED') resolved[n] = 'merged';
    else if (answers[n] === 'CLOSED') resolved[n] = 'closed';
    else if (answers[n] === 'OPEN') open.push(n);
    else failed.push(n);
  }
  return { resolved, open, failed };
}

/**
 * The PR numbers whose quiet clock restarts: new talk only, not a check-state flip alone. A check
 * finishing does not move a PR's `updatedAt` (seen on a real PR: `updatedAt` matched the push, and
 * the checks completed after it), so a flip alone leaves the ladder climbing.
 */
export const activityNumbers = (events = []) =>
  events.filter((e) => e.kind === 'new-talk').map((e) => e.number);

/**
 * The snapshots to store: the open PRs, plus those not seen this poll. A PR in `tried` (looked up
 * as gone) that came back unresolved gains a `miss`, and is dropped after MAX_MISS of them so a
 * lookup that never resolves is not retried forever. A PR in `failed` (the lookup itself errored)
 * gains an `err` instead, and is dropped after MAX_ERRORS of them. A PR in `quieted` (open, but now a draft
 * or held) loses its snapshot, so its later merge or close raises no event.
 */
export function nextSnapshots(
  prev = {},
  cur = {},
  resolved = {},
  tried = [],
  quieted = [],
  failed = [],
) {
  const out = {};
  for (const [n, was] of Object.entries(prev)) {
    if (cur[n] || resolved[n] || quieted.map(String).includes(n)) continue;
    if (failed.map(String).includes(n)) {
      if ((was.err ?? 0) + 1 < MAX_ERRORS)
        out[n] = { ...was, err: (was.err ?? 0) + 1 };
    } else if (!tried.map(String).includes(n)) out[n] = was;
    else if ((was.miss ?? 0) + 1 < MAX_MISS)
      out[n] = { ...was, miss: (was.miss ?? 0) + 1 };
  }
  return { ...out, ...cur };
}

const WORDS = {
  'checks-passed': 'checks passed',
  'checks-failed': 'checks failed',
  merged: 'merged',
  closed: 'closed without merging',
  'new-talk': 'new review or comment',
};
export const describeEvent = (e) =>
  `  #${e.number} ${WORDS[e.kind]}: ${e.title}`;

/**
 * The class of a poll wake: quiet (a rung is due, so its instruction is never hidden under
 * another class), then event, then the timer alone. Errors are reported directly.
 */
export function wakeClass({ events = [], stalled = [] } = {}) {
  if (stalled.length) return 'quiet';
  return events.length ? 'event' : 'heartbeat';
}

// The escalation ladder for a PR that stays quiet. Each rung is a stage of the same stall, and the
// watchdog only names it: the orchestrator does the nudging, the checking and the flagging.
export const NUDGE_MINUTES = 30;
export const SECOND_NUDGE_MINUTES = 60;
export const STALLED_MINUTES = 120;
export const FLAG_RUNG = 4;
// Rung 4 waits this long after rung 3, so the orchestrator has time to act first.
export const FLAG_GRACE_MINUTES = 45;

export const RUNGS = [
  {
    rung: 1,
    minutes: NUDGE_MINUTES,
    text: 'nudge: tell the lane this PR has been quiet and ask for a one-line status',
  },
  {
    rung: 2,
    minutes: SECOND_NUDGE_MINUTES,
    text: 'second nudge: tell the lane again, ask what it is blocked on, and say you will check its session next',
  },
  {
    rung: 3,
    minutes: STALLED_MINUTES,
    text: 'stalled: check the lane session yourself, then unblock, restart or reassign it',
  },
  {
    rung: FLAG_RUNG,
    minutes: null,
    text: 'flag for the user: list it as a user item and a run-report line; the lane did not recover',
  },
];

/** The ladder memory from the state file, or {} when it is missing or damaged. */
export function readLadder(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw).filter(
      ([, e]) =>
        Number.isInteger(e?.rung) &&
        e.rung >= 0 &&
        e.rung <= FLAG_RUNG &&
        typeof e.at === 'string' &&
        Number.isFinite(e.ts) &&
        (e.since === undefined || Number.isFinite(e.since)),
    ),
  );
}

/**
 * Where each stalled PR stands. `ladder` maps a PR number to { rung, at, ts, since }: the last
 * rung reported, the `updatedAt` it was reported at, when that rung was reached, and (after an
 * event) when quiet is counted from. Returns `due`, the PRs reaching a new rung this poll (with
 * `rung` set), and `next`, the ladder to store. A moved `updatedAt` or a PR no longer stalled
 * starts over (a group: only when `updatedAt` moves forward; it is keyed GROUP_KEY and resets when
 * any member is in `reset`). A PR that raised an event (`reset` numbers, the PRs with new talk) while its `updatedAt` stayed put
 * counts its quiet from `now`, so old quiet time does not replay rungs 3 and 4. Rung 4 comes
 * only once rung 3 is FLAG_GRACE_MINUTES old and the PR is still quiet. A PR with no entry
 * reports at most rung 3, however old.
 */
export function climb(stalled, ladder = {}, reset = [], now = Date.now()) {
  const due = [];
  const next = {};
  for (const p of stalled) {
    const was = ladder[p.number];
    // A group's `updatedAt` is the newest member's and can regress when that member leaves, so it
    // starts over only when it moves forward (real new activity); a normal PR on any change.
    const group = Array.isArray(p.numbers);
    const fresh = group
      ? was !== undefined && Date.parse(p.updatedAt) <= Date.parse(was.at)
      : was?.at === p.updatedAt;
    const at = group && fresh ? was.at : p.updatedAt;
    if ((group ? p.numbers : [p.number]).some((n) => reset.includes(n))) {
      next[p.number] = { rung: 0, at, ts: now, since: now };
      continue;
    }
    const prior = fresh ? was.rung : 0;
    const since = fresh ? was.since : undefined;
    const quietNow =
      since === undefined ? p.quietMinutes : Math.floor((now - since) / 60_000);
    const reached = RUNGS.filter(
      (r) => r.minutes !== null && quietNow >= r.minutes,
    ).length;
    const graceOver = fresh && now - was.ts >= FLAG_GRACE_MINUTES * 60_000;
    const rung = prior >= 3 && graceOver ? FLAG_RUNG : Math.max(reached, prior);
    const ts = rung > prior || !fresh ? now : was.ts;
    if (rung > prior) due.push({ ...p, rung, quietMinutes: quietNow });
    if (rung > 0 || since !== undefined)
      next[p.number] = {
        rung,
        at,
        ts,
        ...(since === undefined ? {} : { since }),
      };
  }
  return { due, next };
}

/** The lines a wake prints for a PR on a rung: the instruction for the orchestrator. */
export const describeRung = (p) =>
  `    rung ${p.rung}: ${RUNGS[p.rung - 1].text}`;

// GitHub rate limits. A limit is not a failed poll: the watchdog waits for the reset rather than
// counting it toward the five-failure exit.

/** True when an error text talks about a rate limit at all: worth asking `gh api rate_limit`. */
export const mentionsRateLimit = (text = '') =>
  /rate.?limit|abuse detection|secondary/i.test(String(text));

/** True when an error text carries secondary-limit wording, which has no reset time to read. */
export const hasSecondaryLimit = (text = '') =>
  /secondary rate limit|secondary limit|abuse detection/i.test(String(text));

// The `gh api rate_limit` buckets that PR polling spends.
const POLLED = ['core', 'graphql'];

/**
 * The reset time, in epoch seconds, of the `gh api rate_limit` answer's exhausted buckets (the
 * latest one, since the poll needs both), or null when none is exhausted or the answer is unusable.
 */
export function rateLimitReset(answer) {
  const out = POLLED.map((k) => answer?.resources?.[k])
    .filter((r) => r && r.remaining === 0 && Number.isFinite(r.reset))
    .map((r) => r.reset);
  return out.length ? Math.max(...out) : null;
}

export const BACKOFF_PAD_MS = 5_000;
export const BACKOFF_CAP_MS = 65 * 60_000;
// Used when GitHub gave no reset time (a secondary limit has none).
export const BACKOFF_FALLBACK_MS = 5 * 60_000;

/**
 * How long to wait after a rate limit: until the reset plus a small pad, never less than
 * `floorMs` (the poll interval) and never more than `capMs`. `resetSec` null means the reset is
 * unknown, so the fallback applies. Returns the wait and whether the cap cut it short.
 */
export function backoffMs(
  resetSec,
  now,
  {
    floorMs = 0,
    capMs = BACKOFF_CAP_MS,
    fallbackMs = BACKOFF_FALLBACK_MS,
  } = {},
) {
  const wanted =
    resetSec === null || resetSec === undefined
      ? fallbackMs
      : resetSec * 1000 - now + BACKOFF_PAD_MS;
  const ms = Math.min(capMs, Math.max(floorMs, wanted));
  return { ms, capped: wanted > capMs };
}

/** The stderr line for a back-off, so a long silence is explained. */
export const describeBackoff = ({ ms, capped }, known) =>
  `watchdog: GitHub rate limit hit; waiting ${Math.ceil(ms / 60_000)}m ${
    known
      ? 'until the limit resets'
      : '(no reset time given, using a fixed wait)'
  }${capped ? ', capped, will re-check then' : ''}. Not counted as a failed poll.`;

// REST shapes (`gh api repos/{owner}/{repo}/pulls`) mapped to the `gh pr list --json` shape the
// rest of the watchdog reads, so the PR polling spends REST quota and not GraphQL.

/** One REST pull request as the lean list shape. */
export const fromRestPull = (p) => ({
  number: p.number,
  title: p.title,
  updatedAt: p.updated_at,
  isDraft: p.draft === true,
  headRefName: p.head?.ref,
  labels: (p.labels ?? []).map((l) => ({ name: l.name })),
  author: {
    login: p.user?.login,
    is_bot: p.user?.type === 'Bot',
  },
});

/** A REST pull request's state in the `gh pr view --json state` vocabulary. */
export const restState = (p) =>
  p?.merged_at || p?.merged === true
    ? 'MERGED'
    : (p?.state ?? '').toUpperCase() || undefined;

/**
 * Sorts a failed poll: a rate limit only when `gh api rate_limit` (`answer`) shows an exhausted
 * bucket, or the error carries secondary-limit wording; anything else, an outage included, is an
 * ordinary failure even if its text says "rate limit". `resetSec` is null when none is known.
 */
export function classifyPollError(text, answer = null) {
  const resetSec = rateLimitReset(answer);
  if (resetSec !== null) return { kind: 'rate-limit', resetSec };
  if (hasSecondaryLimit(text)) return { kind: 'rate-limit', resetSec: null };
  return { kind: 'failure', resetSec: null };
}

export const MAX_FAILURES = 5;
// Rate-limit waits follow the reset (up to 65 minutes each), so the ceiling is elapsed time, not a
// count: once a run of consecutive rate-limited polls spans this long, the watch gives up.
export const MAX_RATE_LIMITED_MS = 3 * 60 * 60_000;

/**
 * The run's counters after a poll. `outcome` is 'ok' (a poll that got all the way through),
 * 'rate-limit' or 'failure'; `now` is epoch ms. A rate limit counts a consecutive wait and starts
 * (or continues) the clock in `since`, never a failure; a failure counts a failure and ends the
 * run of waits; an ok poll resets everything. `exit` is 'failure' after MAX_FAILURES failures
 * running, 'rate-limit' once the run of rate-limited polls has lasted MAX_RATE_LIMITED_MS, else
 * null.
 */
export function nextPollState(
  { waits = 0, failures = 0, since = null } = {},
  outcome,
  now = Date.now(),
) {
  if (outcome === 'ok')
    return { waits: 0, failures: 0, since: null, exit: null };
  if (outcome === 'rate-limit') {
    const start = since ?? now;
    return {
      waits: waits + 1,
      failures,
      since: start,
      exit: now - start >= MAX_RATE_LIMITED_MS ? 'rate-limit' : null,
    };
  }
  const f = failures + 1;
  return {
    waits: 0,
    failures: f,
    since: null,
    exit: f >= MAX_FAILURES ? 'failure' : null,
  };
}

/** A flag value as a positive finite number, or `dflt` when it is missing, not a number or <= 0. */
export const positiveOr = (value, dflt) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

/** Flag defaults: `stall` and `heartbeat` in minutes, `interval` in seconds. */
export const WATCH_DEFAULTS = { stall: 30, heartbeat: 150, interval: 120 };

/** The poll interval never goes below this many seconds, so a typo cannot hammer the API. */
export const MIN_INTERVAL_S = 30;

/**
 * The watchdog's numeric flags from `get(name)` (the raw flag value or undefined). A missing or bad
 * value falls back to its default, and `interval` is raised to MIN_INTERVAL_S.
 */
export const parseWatchFlags = (get) => ({
  stall: positiveOr(get('stall'), WATCH_DEFAULTS.stall),
  heartbeat: positiveOr(get('heartbeat'), WATCH_DEFAULTS.heartbeat),
  interval: Math.max(
    MIN_INTERVAL_S,
    positiveOr(get('interval'), WATCH_DEFAULTS.interval),
  ),
});

/**
 * The wait before the next poll, cut to the time left until the heartbeat (`until`, epoch ms) so
 * a long back-off cannot make the heartbeat late. Never negative. A `until` that is not a finite
 * number cannot clamp anything, so the wait is returned as it is.
 */
export const clampToHeartbeat = (waitMs, now, until) =>
  Number.isFinite(until) ? Math.max(0, Math.min(waitMs, until - now)) : waitMs;
