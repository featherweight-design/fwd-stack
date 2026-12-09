#!/usr/bin/env node
// PreToolUse guard for Bash: denies a long wait run in the foreground. A foreground wait holds the
// turn, so the user's messages queue behind it; long waits belong in the background, where the
// completion notification wakes the session (orchestrator §6).
//
// A call made with `run_in_background: true` always passes. Otherwise it denies a command when
// any simple command in it is:
//
//   - `sleep` of 30 seconds or more (suffixes and several operands summed, as GNU sleep does);
//   - any `sleep` inside a `while`, `until`, `for` or `select` loop, however short;
//   - `gh run watch`, or any gh command with `--watch` (`gh pr checks --watch`);
//   - `tail -f`, `tail -F` or `tail --follow`;
//   - `watch <command>`, which repeats until interrupted;
//   - a `while` or `until` loop that runs `gh pr checks` or `gh pr view` with no `sleep` in it,
//     which hammers the GitHub API (the GraphQL quota is shared) instead of waiting between polls.
//     Sending the loop to the background with `&` does not exempt it: it would spend the quota
//     forever. Only a bounded loop passes: a `for` over a fixed list, or a `while read` /
//     `mapfile` loop over a list. Only two literal endless forms are denied: `yes | while read`
//     and `done < <(yes ...)`. Any other endless source is not detected: a substitution at the head
//     (`while read n < <(yes)`), a later command in the substitution (`< <(cat list; yes)`), a
//     wrapped `yes` (`env yes`, `timeout 9 yes`), `/dev/zero`, or `while true; do echo; done |`.
//   - anything nested more than 8 shells deep (`bash -c`, `eval`) inside a loop, since the body
//     can no longer be checked.
//
// The command is split by secret-guard.mjs's parser (pipes, lists, newlines, subshells, `$(...)`,
// backticks), wrappers such as `timeout`, `nohup` and `xargs` are peeled off so the command they
// run is judged, and `bash -c`, `eval` and shell heredocs are parsed again. Quoted text is data, so
// `echo "sleep 60"` passes. A `sleep` whose length is not a literal (`sleep $N`) passes outside a
// loop. Any parse failure or unreadable input allows the call.
import { readFileSync } from 'node:fs';

import { isMain } from '../lib/is-main.mjs';
import {
  SHELLS,
  basename,
  isOption,
  parseCommands,
  unwrap,
} from './secret-guard.mjs';

// The longest foreground sleep allowed outside a loop, in seconds (exclusive).
export const SLEEP_LIMIT = 30;

const LOOP_START = new Set(['while', 'until', 'for', 'select']);
// Reserved words that may precede a loop keyword at the start of a simple command.
const LEADING = new Set(['if', 'then', 'else', 'elif', 'do', '!', '{', 'time']);
const UNIT = { '': 1, s: 1, m: 60, h: 3600, d: 86400 };
const isAssignment = (w) => /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(w);

// gh flags that take their value as the next word, so it is not a positional.
const VALUE_FLAGS = new Set(['-R', '--repo', '--hostname']);

const POLL_LOOP =
  'A loop around `gh pr checks` or `gh pr view` with no `sleep` in it hits the GitHub API as fast as it can, and the GraphQL quota is shared. Poll the REST check-runs (`gh api repos/<owner>/<repo>/commits/<sha>/check-runs`) at 60 seconds or longer, with a `sleep` inside a command run with `run_in_background`.';

const TOO_DEEP =
  'A command nested more than 8 shells deep inside a loop cannot be checked for a poll, so it is denied.';

const BACKGROUND =
  'Run long waits with `run_in_background` on the Bash tool (or with the Monitor tool) so the user can talk to the session; the completion notification wakes you.';

// The total seconds a `sleep` waits, or null when an operand is not a literal duration.
export function sleepSeconds(args) {
  const ops = args.filter((a) => a !== '--');
  if (!ops.length) return null;
  let total = 0;
  for (const a of ops) {
    if (/^inf(inity)?$/i.test(a)) return Infinity;
    const m = /^(\d+(?:\.\d*)?|\.\d+)([smhd]?)$/.exec(a);
    if (!m) return null;
    total += Number(m[1]) * UNIT[m[2]];
  }
  return total;
}

// How a segment's leading reserved words move the loop depth: +1 when it opens a loop, -1 when
// it is `done`, 0 otherwise.
function loopStep(words) {
  for (const w of words) {
    if (w === 'done') return -1;
    if (LOOP_START.has(w)) return 1;
    if (!LEADING.has(w) && !isAssignment(w)) return 0;
  }
  return 0;
}

// The words before the command a segment runs: assignments, reserved words and wrappers. Used to
// spot `watch`, which unwrap() turns into a nested command line.
function runsWatch(words) {
  for (const w of words) {
    if (isAssignment(w) || LEADING.has(w) || LOOP_START.has(w)) continue;
    const name = basename(w);
    if (name === 'watch') return true;
    if (!['nohup', 'nice', 'sudo', 'exec', 'builtin', 'command'].includes(name))
      return false;
  }
  return false;
}

// The reason one simple command (wrappers already peeled) is a long foreground wait, or null.
function judgeWords(words, inLoop) {
  if (!words.length) return null;
  const name = basename(words[0]);
  const args = words.slice(1);
  if (name === 'sleep') {
    if (args.some((a) => a === '--help' || a === '--version')) return null;
    if (inLoop) return '`sleep` inside a loop is a polling wait.';
    const s = sleepSeconds(args);
    return s !== null && s >= SLEEP_LIMIT
      ? `\`sleep ${args.join(' ')}\` waits ${SLEEP_LIMIT} seconds or more.`
      : null;
  }
  if (name === 'gh') {
    if (args.some((a) => a === '--watch' || a.startsWith('--watch=')))
      return '`gh … --watch` waits until the checks finish.';
    const pos = [];
    for (let k = 0; k < args.length; k++) {
      if (VALUE_FLAGS.has(args[k])) k++;
      else if (!isOption(args[k])) pos.push(args[k]);
    }
    if (pos[0] === 'run' && pos[1] === 'watch')
      return '`gh run watch` waits until the run finishes.';
    return null;
  }
  if (name === 'tail') {
    const follow = args.some(
      (a) =>
        a === '--follow' ||
        a.startsWith('--follow=') ||
        /^-[a-zA-Z]*[fF]/.test(a),
    );
    return follow ? '`tail -f` waits until interrupted.' : null;
  }
  return null;
}

// True when a simple command is `gh pr checks` or `gh pr view`, once leading reserved words,
// assignments and wrappers are peeled off.
function isPrPoll(words) {
  let i = 0;
  while (
    i < words.length &&
    (isAssignment(words[i]) ||
      LEADING.has(words[i]) ||
      LOOP_START.has(words[i]))
  )
    i++;
  const un = unwrap(words.slice(i));
  const w = un.words;
  if (un.skip || un.envDump || !w?.length || basename(w[0]) !== 'gh')
    return false;
  const pos = [];
  for (let k = 1; k < w.length; k++) {
    if (VALUE_FLAGS.has(w[k])) k++;
    else if (!isOption(w[k])) pos.push(w[k]);
  }
  return pos[0] === 'pr' && (pos[1] === 'checks' || pos[1] === 'view');
}

function judgeSegment(seg, inLoop, depth, here) {
  if (runsWatch(seg.words)) return '`watch` repeats until interrupted.';
  const unwrapped = unwrap(seg.words);
  if (unwrapped.skip || unwrapped.envDump) return null;
  if (unwrapped.nested !== undefined)
    return judge(unwrapped.nested, inLoop, depth + 1, here);
  const words = unwrapped.words;
  if (!words.length) return null;
  const name = basename(words[0]);
  const args = words.slice(1);
  if (name === 'eval') return judge(args.join(' '), inLoop, depth + 1, here);
  if (SHELLS.has(name)) {
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a))
        return k + 1 < args.length
          ? judge(args[k + 1], inLoop, depth + 1, here)
          : null;
      if (/^[-+][a-zA-Z]*[oO]$/.test(a)) k++;
      else if (!isOption(a) && !a.startsWith('+')) return null; // a script file
    }
    for (const body of seg.heredocs) {
      const r = judge(body, inLoop, depth + 1, here);
      if (r) return r;
    }
    for (const r of seg.redirects)
      if (r.op === '<<<') {
        const out = judge(r.target, inLoop, depth + 1, here);
        if (out) return out;
      }
    return null;
  }
  return judgeWords(words, inLoop);
}

// True when a loop's own words show it reads a bounded list: `while read ...` or `while mapfile ...`.
function readsList(words) {
  let i = 0;
  while (
    i < words.length &&
    (isAssignment(words[i]) ||
      LEADING.has(words[i]) ||
      LOOP_START.has(words[i]))
  )
    i++;
  return ['read', 'mapfile', 'readarray'].includes(basename(words[i] ?? ''));
}

// The loop keyword a segment opens, or null.
function loopWord(words) {
  for (const w of words) {
    if (LOOP_START.has(w)) return w;
    if (!LEADING.has(w) && !isAssignment(w)) return null;
  }
  return null;
}

// `parent.poll` is set to true when anything judged here runs `gh pr checks` or `gh pr view`,
// nested shells, `eval`, `$(...)` and heredocs included, so an enclosing loop learns what its body
// runs.
function judge(command, inLoop = false, depth = 0, parent = { poll: false }) {
  if (depth > 8) return inLoop ? TOO_DEEP : null;
  // One frame per open loop. Only `while` and `until` loops are polled open-endedly: a `for` loop
  // runs a fixed list, and `while read` walks one, so those are bounded and may call gh without a
  // sleep. A `while read` fed by a pipe from `yes` is endless, so it stays open. A sleep in any
  // loop is denied on its own, so a `while` or `until` frame that closes with `poll` set has no
  // sleep.
  const loops = [];
  let prev = null;
  const segs = parseCommands(command);
  for (let at = 0; at < segs.length; at++) {
    const seg = segs[at];
    const step = loopStep(seg.words);
    if (step > 0) {
      const kind = loopWord(seg.words);
      const endless =
        prev?.pipeTo === seg && basename(prev.words[0] ?? '') === 'yes';
      loops.push({
        poll: false,
        open:
          (kind === 'while' || kind === 'until') &&
          (!readsList(seg.words) || endless),
        // A `while read` loop: bounded unless its `done` turns out to read from `< <(yes)`.
        reads: (kind === 'while' || kind === 'until') && readsList(seg.words),
      });
    }
    prev = seg;
    const here = { poll: false };
    // The loop's own condition (`while sleep 5`) runs on every pass, so it counts as inside.
    const reason = judgeSegment(seg, inLoop || loops.length > 0, depth, here);
    if (reason) return reason;
    if (isPrPoll(seg.words)) here.poll = true;
    if (here.poll) {
      parent.poll = true;
      for (const l of loops) l.poll = true;
    }
    if (step < 0 && loops.length) {
      const l = loops.pop();
      // A redirect on `done` or a trailing `&` does not make an open loop bounded: it still polls
      // as fast as it can and spends the shared quota.
      // `done < <(yes)`: the parser puts the substituted command right after the `done` segment.
      const yesFed =
        seg.redirects.some((r) => r.op === '<' && r.target === '/dev/fd/63') &&
        basename(segs[at + 1]?.words[0] ?? '') === 'yes';
      if ((l.open || (l.reads && yesFed)) && l.poll) return POLL_LOOP;
    }
  }
  return null;
}

// Returns the denial message, or null when the call is allowed.
export function foregroundWaitDecision(command, runInBackground = false) {
  if (runInBackground === true) return null;
  if (typeof command !== 'string' || !command.trim()) return null;
  const reason = judge(command);
  return reason ? `${reason} ${BACKGROUND}` : null;
}

if (isMain(import.meta.url)) {
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    process.exit(0);
  }
  if (input?.tool_name !== undefined && input.tool_name !== 'Bash')
    process.exit(0);
  let reason = null;
  try {
    reason = foregroundWaitDecision(
      input?.tool_input?.command,
      input?.tool_input?.run_in_background,
    );
  } catch {
    // A parser failure must never block work; this guard catches habits, it is not a sandbox.
    process.exit(0);
  }
  if (reason)
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `foreground-wait-guard: ${reason}`,
        },
      }),
    );
}
