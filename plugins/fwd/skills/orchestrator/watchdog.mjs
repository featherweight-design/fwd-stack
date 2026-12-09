#!/usr/bin/env node
// The orchestrator's stall watchdog. Run it with the Bash tool's `run_in_background`: it polls
// GitHub (no model cost) and EXITS only when something needs the orchestrator, and that exit is
// what wakes the session:
//   - an open PR reaches a rung of the quiet ladder (30, 60 and 120 minutes quiet: nudge, second
//     nudge, stalled; rung 4, flag for the user, 45 minutes after rung 3 if still quiet). The state file in
//     the plugin's data folder remembers each PR's rung, so a re-arm continues the ladder rather
//     than restarting it, and any new activity on the PR starts it over; or
//   - a transition since the last poll: a PR's checks finished (passed or failed), a PR merged, a PR
//     was closed unmerged, or a new review or comment arrived, or
//   - the heartbeat (every 2.5 hours by default), so idle lanes with queued work get checked even when nothing stalls.
// Every exit prints its class on the first line, `watchdog [class]: ...`: `event` (a transition),
// `quiet` (a PR past the threshold), `heartbeat` (the timer alone) or `error` (polls failing), so
// the orchestrator can react by class. The watchdog never messages a lane; the orchestrator acts.
// On every exit it prints the stalled PRs, a roadmap stale-check reminder and the lane-context
// table. Re-arm it after acting.
// A GitHub rate limit (GraphQL or REST) is not a failed poll: the watchdog reads the reset time
// from `gh api rate_limit`, waits for it (capped at 65 minutes) and does not count it toward the
// five-failure exit. The lean PR list and the gone-PR lookups use REST; only the checks, reviews
// and comments call still uses GraphQL.
// A foreground wait loop blocks the user's messages behind it; never run this in the foreground.
//
// PRs labelled `dependencies` share one quiet clock and print as one line, so a burst of them
// wakes once, not once each.
//
// `--stall` is only the floor for entering the ladder: a value under 30 has no effect, and one
// above 30 holds a PR out of the ladder until it has been quiet that long, so it lands on the
// highest rung then due.
//
//   node watchdog.mjs [--repo owner/name] [--stall 30] [--heartbeat 150] [--interval 120]
//   (stall and heartbeat are minutes, interval is seconds with a floor of 30)
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { pluginDataDir } from '../../lib/plugin-data.mjs';
import {
  activityNumbers,
  climb,
  describeEvent,
  backoffMs,
  classifyPollError,
  clampToHeartbeat,
  MAX_FAILURES,
  MAX_RATE_LIMITED_MS,
  parseWatchFlags,
  mentionsRateLimit,
  nextPollState,
  describeBackoff,
  describeRung,
  describeStalled,
  fromRestPull,
  heldPrs,
  lookupBatch,
  nextSnapshots,
  quietedNumbers,
  readLadder,
  restState,
  readSnap,
  settle,
  snapshots,
  stalledGroups,
  transitions,
  wakeClass,
} from './watchdog-core.mjs';

const args = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? dflt : args[i + 1];
};
const repo = flag('repo');
// A missing or bad value falls back to the default, and the interval has a floor: NaN, 0 or a tiny
// value would make every poll run back to back.
const flags = parseWatchFlags(flag);
const { stall, heartbeat } = flags;
const interval = flags.interval * 1000;

// The lean list comes from REST (`gh api`, with {owner}/{repo} filled in by gh), which spends the
// core quota and not the shared GraphQL one. Treat a full 1000 as a partial list the orchestrator
// must hear about rather than a complete one.
const LIMIT = 1000;
const ghRepo = () => (repo ? repo : '{owner}/{repo}');
// The latest poll's list, for the held-PR lines in a report.
let lastPrs = [];
const openPrs = () => {
  const pages = JSON.parse(
    execFileSync(
      'gh',
      [
        'api',
        '--paginate',
        '--slurp',
        `repos/${ghRepo()}/pulls?state=open&per_page=100`,
      ],
      { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 },
    ),
  );
  const prs = pages.flat().map(fromRestPull);
  if (prs.length >= LIMIT)
    report(
      'error',
      `${LIMIT}+ open PRs: the list is truncated, so stalls past it are unchecked`,
    );
  lastPrs = prs;
  return prs;
};

// The list above stays lean. Checks, reviews and comments are heavy, so they come from a second
// call capped at RICH_LIMIT; a PR past the cap keeps its last snapshot and raises no event.
const RICH_LIMIT = 100;
const richPrs = () =>
  JSON.parse(
    execFileSync(
      'gh',
      [
        'pr',
        'list',
        '--state',
        'open',
        '--json',
        'number,title,isDraft,labels,statusCheckRollup,reviews,comments',
        '--limit',
        String(RICH_LIMIT),
        ...(repo ? ['--repo', repo] : []),
      ],
      { encoding: 'utf8', timeout: 60_000 },
    ),
  );

// The current login, cached once found. A failed lookup is retried on later polls, three tries in
// all, and until it succeeds only bots are filtered out.
let me;
let loginTries = 0;
const login = () => {
  if (me !== undefined || loginTries >= 3) return me ?? null;
  loginTries++;
  try {
    me = execFileSync('gh', ['api', 'user', '-q', '.login'], {
      encoding: 'utf8',
      timeout: 30_000,
    }).trim();
  } catch {
    return null;
  }
  return me;
};

const laneTable = () => {
  try {
    return execFileSync(
      'node',
      [fileURLToPath(new URL('./lane-context.mjs', import.meta.url))],
      { encoding: 'utf8', timeout: 30_000 },
    );
  } catch {
    return '(lane-context unavailable)\n';
  }
};

// The whole report goes out in one write, and the process exits only once it has drained: a
// piped stdout can be cut short by an early exit, and the PRs in it are already marked reported.
let exiting = false;
const report = (kind, why, stalled = [], events = []) => {
  if (exiting) return; // one report per run
  const lines = [`watchdog [${kind}]: ${why}`, ...events.map(describeEvent)];
  for (const p of stalled) {
    lines.push(describeStalled(p));
    if (p.rung) lines.push(describeRung(p));
  }
  for (const p of heldPrs(lastPrs, Date.now()))
    lines.push(
      `  held #${p.number} quiet ${Math.floor(p.quietMinutes / 60)}h: ${p.title}`,
    );
  exiting = true;
  // The wake is also the roadmap's stale-check benchmark (orchestrator skill §4).
  lines.push(
    'roadmap: run the stale check (orchestrator §4, benchmark 6), if the project has one',
  );
  process.stdout.write(`${lines.join('\n')}\n${laneTable()}`, () =>
    process.exit(0),
  );
};

// Keyed by repository, or by the working directory when gh infers it.
const stateDir = join(pluginDataDir(), 'watchdog');
const seenFile = join(
  stateDir,
  `fwd-watchdog-${(repo ?? process.cwd()).replace(/[^A-Za-z0-9]/g, '-')}.json`,
);
// The file keeps two sibling keys: `snap`, the last poll's snapshot per PR (what transitions are
// detected against), and `ladder`, each quiet PR's rung. Older files also hold PR-number keys
// from before the ladder; they are left alone and no longer read.
const readSeen = () => {
  try {
    const raw = JSON.parse(readFileSync(seenFile, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
};

// The PRs in `tried` left the open list: merged or closed. Only a definite OPEN answer counts a
// miss; a failed lookup is retried next poll without using up the budget (see settle).
const resolveGone = (tried) => {
  const answers = {};
  for (const n of tried)
    try {
      const v = JSON.parse(
        execFileSync('gh', ['api', `repos/${ghRepo()}/pulls/${n}`], {
          encoding: 'utf8',
          timeout: 30_000,
        }),
      );
      answers[n] = restState(v);
    } catch {
      // retried next poll
    }
  return settle(tried, answers);
};

const until = Date.now() + heartbeat * 60_000;
let state = { waits: 0, failures: 0 };
let waitMs = interval;
// `gh api rate_limit` is REST and free, so it answers even while the limit is spent.
const readRateLimit = () => {
  try {
    return JSON.parse(
      execFileSync('gh', ['api', 'rate_limit'], {
        encoding: 'utf8',
        timeout: 30_000,
      }),
    );
  } catch {
    return null;
  }
};
for (;;) {
  waitMs = interval;
  try {
    const prs = openPrs();
    if (exiting) break;
    const seen = readSeen();
    const cur = snapshots(richPrs(), login());
    const prev = readSnap(seen.snap);
    const looked = lookupBatch(
      prev,
      prs.map((p) => p.number),
    );
    const { resolved, open: tried, failed } = resolveGone(looked);
    const events = transitions(prev, cur, resolved);
    const snap = nextSnapshots(
      prev,
      cur,
      resolved,
      tried,
      quietedNumbers(prs),
      failed,
    );
    const { due: stalled, next: ladder } = climb(
      stalledGroups(prs, Date.now(), stall),
      readLadder(seen.ladder),
      activityNumbers(events),
      Date.now(),
    );
    if (
      JSON.stringify(snap) !== JSON.stringify(prev) ||
      JSON.stringify(ladder) !== JSON.stringify(seen.ladder ?? {})
    ) {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(seenFile, `${JSON.stringify({ ...seen, snap, ladder })}\n`);
    }
    if (stalled.length || events.length)
      report(
        wakeClass({ events, stalled }),
        [
          events.length && `${events.length} transition(s)`,
          stalled.length && `${stalled.length} quiet PR(s) climbed a rung`,
        ]
          .filter(Boolean)
          .join(', '),
        stalled,
        events,
      );
    // Only a poll that got all the way through resets the count: a state write that fails every
    // time must still reach the five-failure alarm.
    state = nextPollState(state, 'ok');
  } catch (e) {
    const text = `${e.message}\n${e.stderr ?? ''}${e.stdout ?? ''}`;
    // A rate limit is a wait, not a failure, but only one GitHub confirms (an exhausted bucket or
    // secondary-limit wording): an outage that says "rate limit" is an ordinary failure.
    const found = classifyPollError(
      text,
      mentionsRateLimit(text) ? readRateLimit() : null,
    );
    state = nextPollState(state, found.kind);
    if (found.kind === 'rate-limit' && !state.exit) {
      const wait = backoffMs(found.resetSec, Date.now(), { floorMs: interval });
      process.stderr.write(
        `${describeBackoff(wait, found.resetSec !== null)} (rate-limited poll ${state.waits} running)\n`,
      );
      waitMs = wait.ms;
    }
    // A few failed reads are noise; a run of them is something the orchestrator should hear.
    if (state.exit === 'failure')
      report(
        'error',
        `GitHub unreadable ${MAX_FAILURES} times running (${String(e.message).split('\n')[0]})`,
      );
    else if (state.exit === 'rate-limit')
      report(
        'error',
        `GitHub still rate-limited after ${Math.round(MAX_RATE_LIMITED_MS / 3_600_000)} hours of waiting; giving up`,
      );
  }
  if (!exiting && Date.now() + interval > until)
    report('heartbeat', 'heartbeat');
  if (exiting) break; // the write callback exits once stdout drains
  await new Promise((r) =>
    setTimeout(r, clampToHeartbeat(waitMs, Date.now(), until)),
  );
}
