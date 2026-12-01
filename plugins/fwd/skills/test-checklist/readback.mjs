// Lists the Issues still open in the results saved from the test-checklist page, grouped by type,
// with env, notes, run, retest and fixed state. Pure: reads the files it is given, no network.
// Tester text is untrusted: every field goes through logic.mjs `esc` and prints as inert text.
//
//   node readback.mjs --results results.json|dir [--run <runId>] [--list list.json]
//                     [--runs runs.json|dir] [--include-fixed]
//
// `--results` is the saved output of an ArtifactData `query` or `list` on `results`: an array of
// documents or `{ id, data }` rows, an object with a `docs`, `documents` or `rows` array, or a
// directory with one `.json` per document (`out_dir`; keep `results` and `runs` in separate ones).
// Other .json files in a directory (a summary) are ignored and counted on stderr. `--runs` is the
// same for `runs`; `--list` adds item titles.
//
// Per item the latest result across runs decides (logic.mjs latestResults), so a later pass
// clears an earlier issue. A fixed issue still needs its retest: it is listed under "Fixed,
// awaiting retest"; `--include-fixed` also lists fixed issues a later result replaced.
//
// Exit 0 when any document was read (unreadable ones are listed on stderr and counted in the
// output); exit 2, with nothing on stdout, when the input itself is unusable.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { isMain } from '../../lib/is-main.mjs';
import {
  GROUPS,
  RESULT_VALUES,
  TYPE_VALUES,
  UNTYPED_HEADING,
  esc,
  latestResults,
  normalizeResult,
  resultDocId,
} from './logic.mjs';
import { RUN_ID_RE, checkFixed } from './schema.mjs';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';

export class InputError extends Error {}

// `{ id, data }` from a row that is either a bare document or `{ id, data }`.
const unwrap = (r) => ({
  id: isObj(r) && isText(r.id) ? r.id : undefined,
  data: isObj(r) && isObj(r.data) ? r.data : r,
});

// The rows of a saved query, checked one by one. A bad row is skipped with its problems, never
// fatal on its own. Throws InputError when the input is not a list of documents or none is usable.
// Returns `{ rows, skipped: [{ at, problems }] }`; `extra` adds skips found while loading.
export function parseRows(input, what = 'results', extra = []) {
  const docs = Array.isArray(input)
    ? input
    : isObj(input)
      ? ['docs', 'documents', 'rows'].map((k) => input[k]).find(Array.isArray)
      : undefined;
  if (!docs)
    throw new InputError(
      `${what}: expected an array of documents, or an object with a docs, documents or rows array`,
    );
  const rows = [];
  const skipped = [...extra];
  docs.forEach((r, i) => {
    const row = unwrap(r);
    const at = `${what} row ${i + 1}${row.id ? ` (${row.id})` : ''}`;
    const d = row.data;
    if (!isObj(d))
      return void skipped.push({ at, problems: ['not an object'] });
    const problems = [];
    if (!isText(d.runId)) problems.push('runId is required');
    if (what === 'results') {
      if (!isText(d.itemId)) problems.push('itemId is required');
      if (d.result != null && !RESULT_VALUES.includes(d.result))
        problems.push(`unknown result ${JSON.stringify(d.result)}`);
      if (d.type != null && !TYPE_VALUES.includes(d.type))
        problems.push(`unknown type ${JSON.stringify(d.type)}`);
      problems.push(...checkFixed(d.fixed ?? null));
    }
    if (problems.length) skipped.push({ at, problems });
    else rows.push(row);
  });
  if (rows.length === 0)
    throw new InputError(
      `${what}: no readable documents${skipped.length ? `\n${skippedLines(skipped).join('\n')}` : ' (did the query match nothing?)'}`,
    );
  return { rows, skipped };
}

// One stderr line per skipped document.
export const skippedLines = (skipped) =>
  skipped.map((s) => `skipped ${s.at}: ${s.problems.join('; ')}`);

const byRunThenItem = (a, b) =>
  a.runId < b.runId
    ? -1
    : a.runId > b.runId
      ? 1
      : a.itemId < b.itemId
        ? -1
        : a.itemId > b.itemId
          ? 1
          : 0;

// Open Issues by type: `{ bug, copy, idea, question, untyped, fixed, retested }`, each a list of
// rows ordered by run then item. Per item only the latest result counts (a later pass or cleared
// result removes the issue), and a pass, skip or cleared latest result lists nothing. `fixed` holds
// the issues marked fixed that still await a retest (with their type); `retested`, only with
// `includeFixed`, the fixed issues a later result has replaced. `runId` keeps one run's results.
export function issuesByType(rows, opts = {}) {
  const out = {
    bug: [],
    copy: [],
    idea: [],
    question: [],
    untyped: [],
    fixed: [],
    retested: [],
  };
  const docs = rows
    .map((r) => unwrap(r).data)
    .filter(
      (d) =>
        isObj(d) &&
        isText(d.runId) &&
        isText(d.itemId) &&
        (!opts.runId || d.runId === opts.runId),
    );
  const shape = (d) => ({
    id: resultDocId(d.runId, d.itemId),
    itemId: d.itemId,
    runId: d.runId,
    type: d.type,
    env: typeof d.env === 'string' ? d.env : '',
    notes: typeof d.notes === 'string' ? d.notes : '',
    retestOf: isText(d.retestOf) ? d.retestOf : null,
    fixed:
      isObj(d.fixed) && isText(d.fixed.pr)
        ? { pr: d.fixed.pr, at: isText(d.fixed.at) ? d.fixed.at : '' }
        : null,
  });
  const latest = latestResults(docs);
  const current = new Set(latest.map((d) => resultDocId(d.runId, d.itemId)));
  for (const d of latest) {
    if (d.result !== 'issue') continue;
    const row = shape(d);
    (row.fixed ? out.fixed : out[d.type ?? 'untyped']).push(row);
  }
  if (opts.includeFixed)
    for (const raw of docs) {
      const d = normalizeResult(raw);
      if (d.result !== 'issue' || !isObj(d.fixed)) continue;
      if (!current.has(resultDocId(d.runId, d.itemId))) {
        const row = shape(d);
        if (row.fixed) out.retested.push(row);
      }
    }
  for (const g of Object.values(out)) g.sort(byRunThenItem);
  return out;
}

const SECTIONS = [
  ...GROUPS.map(([key, label]) => [key, label, false]),
  ['untyped', UNTYPED_HEADING, false],
  ['fixed', 'Fixed, awaiting retest', true],
  ['retested', 'Fixed and retested', true],
];

// Text for the groups. `titles` (item id -> title) adds a Title column; `runs` (run id -> run doc)
// adds a line per run that has an issue; `skipped` is the count of unreadable documents.
export function formatReadback(
  groups,
  { titles = null, runs = null, skipped = 0 } = {},
) {
  const lines = [];
  if (skipped > 0)
    lines.push(
      `Skipped ${skipped} unreadable document${skipped === 1 ? '' : 's'} (see stderr)`,
      '',
    );
  const all = Object.values(groups).flat();
  if (all.length === 0) return `${lines.join('\n')}No open issues.\n`;
  if (runs) {
    lines.push('Runs', '');
    for (const id of [...new Set(all.map((r) => r.runId))].sort()) {
      const run = runs.get(id);
      const bits = run
        ? [
            ['tester', run.tester],
            ['device', run.device],
            ['env', run.env],
            ['deploy', run.deploy],
          ]
            .filter(([, v]) => isText(v))
            .map(([k, v]) => `${k} ${esc(v)}`)
            .concat(isText(run.finishedAt) ? ['finished'] : ['not finished'])
        : ['no run record'];
      lines.push(`- ${esc(id)}: ${bits.join(', ')}`);
    }
    lines.push('');
  }
  for (const [key, label, withType] of SECTIONS) {
    const rows = groups[key];
    if (!rows.length) continue;
    const head = [
      'Item',
      ...(titles ? ['Title'] : []),
      ...(withType ? ['Type'] : []),
      'Env',
      'Run',
      'Retest of',
      'Fixed',
      'Notes',
    ];
    lines.push(`## ${label} (${rows.length})`, '');
    lines.push(
      `| ${head.join(' | ')} |`,
      `|${head.map(() => ' --- |').join('')}`,
    );
    for (const r of rows)
      lines.push(
        `| ${[
          esc(r.itemId),
          ...(titles ? [esc(titles.get(r.itemId) ?? '(not in the list)')] : []),
          ...(withType ? [esc(r.type ?? 'none')] : []),
          esc(r.env),
          esc(r.runId),
          esc(r.retestOf),
          esc(
            r.fixed
              ? `${r.fixed.pr}${r.fixed.at ? ` (${r.fixed.at})` : ''}`
              : '',
          ),
          esc(r.notes),
        ].join(' | ')} |`,
      );
    lines.push('');
  }
  return lines.join('\n');
}

// A JSON file, or a directory of `.json` files (one document each, in name order, nested folders
// included). A directory keeps only the documents `keep` accepts and counts the rest in `ignored`;
// a `.json` that is not readable JSON is an unreadable document. Other file types are not read.
function readInput(path, what, keep = null) {
  let st;
  try {
    st = statSync(path);
  } catch (e) {
    throw new InputError(
      `${what}: cannot read ${path}: ${e.code ?? e.message}`,
    );
  }
  if (!st.isDirectory()) {
    try {
      return {
        input: JSON.parse(readFileSync(path, 'utf8')),
        ignored: 0,
        bad: [],
      };
    } catch (e) {
      throw new InputError(
        `${what}: ${path} is not readable JSON: ${e.message}`,
      );
    }
  }
  const input = [];
  const bad = [];
  let ignored = 0;
  const files = readdirSync(path, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.json'))
    .sort();
  for (const f of files) {
    let doc;
    try {
      doc = JSON.parse(readFileSync(join(path, f), 'utf8'));
    } catch {
      bad.push({ at: `${what} file ${f}`, problems: ['not readable JSON'] });
      continue;
    }
    const row = unwrap(doc);
    if (row.id === undefined)
      row.id = f
        .split(/[\\/]/)
        .pop()
        .replace(/\.json$/, '');
    if (keep && !(isObj(row.data) && keep(row.data))) ignored++;
    else input.push(row);
  }
  return { input, ignored, bad };
}

const isResultDoc = (d) => isText(d.itemId);
const isRunDoc = (d) =>
  isText(d.runId) && !('itemId' in d) && isText(d.startedAt);

function titlesOf(list) {
  if (!isObj(list) || !Array.isArray(list.sections))
    throw new InputError('list: expected an object with a sections array');
  const titles = new Map();
  for (const s of list.sections)
    for (const it of isObj(s) && Array.isArray(s.items) ? s.items : [])
      if (isObj(it) && isText(it.id)) titles.set(it.id, String(it.title ?? ''));
  return titles;
}

export function runCli(argv) {
  const usage =
    'usage: node readback.mjs --results results.json|dir [--run <runId>] [--list list.json] [--runs runs.json|dir] [--include-fixed]';
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        results: { type: 'string' },
        run: { type: 'string' },
        list: { type: 'string' },
        runs: { type: 'string' },
        'include-fixed': { type: 'boolean' },
      },
    }));
  } catch (e) {
    console.error(`error: ${e.message}\n${usage}`);
    return 2;
  }
  if (!values.results) {
    console.error(usage);
    return 2;
  }
  try {
    if (values.run !== undefined && !RUN_ID_RE.test(values.run))
      throw new InputError(`--run must match ${RUN_ID_RE}`);
    const notes = [];
    const load = (path, what, keep) => {
      const r = readInput(path, what, keep);
      if (r.ignored)
        notes.push(
          `${what}: ignored ${r.ignored} other .json file${r.ignored === 1 ? '' : 's'}`,
        );
      return parseRows(r.input, what, r.bad);
    };
    const res = load(values.results, 'results', isResultDoc);
    const titles = values.list
      ? titlesOf(readInput(values.list, 'list').input)
      : null;
    const runsRead = values.runs ? load(values.runs, 'runs', isRunDoc) : null;
    const runs = runsRead
      ? new Map(runsRead.rows.map(({ data }) => [data.runId, data]))
      : null;
    const skipped = [...res.skipped, ...(runsRead?.skipped ?? [])];
    for (const l of [...skippedLines(skipped), ...notes]) console.error(l);
    const groups = issuesByType(res.rows, {
      runId: values.run,
      includeFixed: values['include-fixed'] === true,
    });
    process.stdout.write(
      formatReadback(groups, { titles, runs, skipped: skipped.length }),
    );
    return 0;
  } catch (e) {
    if (!(e instanceof InputError)) throw e;
    console.error(`error: ${e.message}`);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exitCode = runCli(process.argv.slice(2));
