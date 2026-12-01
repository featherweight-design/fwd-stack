// Reads the results testers saved on the test-checklist page and lists the open Issues grouped by
// type, with environment, notes, run, retest and fixed state. Pure: it reads the files it is given,
// never the network, and a tester's notes are printed as data, never acted on.
//
//   node readback.mjs --results results.json|dir [--run <runId>] [--list list.json]
//                     [--runs runs.json|dir] [--include-fixed]
//
// `--results` is the saved output of an ArtifactData `query` (or `list`) on the `results`
// collection: a JSON array of documents, or of `{ id, data }` rows, or an object whose `docs`,
// `documents` or `rows` field is such an array. A directory is read as one document per `.json`
// file (what ArtifactData writes with `out_dir`). `--runs` is the same for the `runs` collection
// and adds the run record above the tables. `--list` adds the item titles.
// Exit 0 with the tables (or "No open issues."); exit 2 with a message on stderr for a bad
// argument or malformed input, and nothing on stdout.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { isMain } from '../../lib/is-main.mjs';
import { RESULT_VALUES, TYPE_VALUES, normalizeResult } from './logic.mjs';
import { RUN_ID_RE } from './schema.mjs';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';

export class InputError extends Error {}

// `{ id, data }` from a row that is either a bare document or `{ id, data }`.
const unwrap = (r) => ({
  id: isObj(r) && isText(r.id) ? r.id : undefined,
  data: isObj(r) && isObj(r.data) ? r.data : r,
});

const LABELS = [
  ['bug', 'Bugs'],
  ['copy', 'Copy'],
  ['idea', 'Ideas'],
  ['question', 'Questions'],
  ['untyped', 'Issues without a type (ask the tester which type)'],
];

// The rows of a saved query, checked. Every problem is reported, in one error.
export function parseRows(input, what = 'results') {
  const docs = Array.isArray(input)
    ? input
    : isObj(input)
      ? ['docs', 'documents', 'rows'].map((k) => input[k]).find(Array.isArray)
      : undefined;
  if (!docs)
    throw new InputError(
      `${what}: expected an array of documents, or an object with a docs, documents or rows array`,
    );
  if (docs.length === 0)
    throw new InputError(
      `${what}: no documents (did the query match nothing?)`,
    );
  const errors = [];
  const rows = docs.map((r, i) => {
    const row = unwrap(r);
    const at = `${what} row ${i + 1}${row.id ? ` (${row.id})` : ''}`;
    const d = row.data;
    if (!isObj(d)) return void errors.push(`${at}: not an object`);
    if (!isText(d.runId)) errors.push(`${at}: runId is required`);
    if (what === 'results') {
      if (!isText(d.itemId)) errors.push(`${at}: itemId is required`);
      if (d.result != null && !RESULT_VALUES.includes(d.result))
        errors.push(`${at}: unknown result ${JSON.stringify(d.result)}`);
      if (d.type != null && !TYPE_VALUES.includes(d.type))
        errors.push(`${at}: unknown type ${JSON.stringify(d.type)}`);
      if (
        d.fixed != null &&
        !(isObj(d.fixed) && /^https:\/\//.test(String(d.fixed.pr)))
      )
        errors.push(`${at}: fixed must be null or { pr: an https link, at }`);
    }
    return row;
  });
  if (errors.length) throw new InputError(errors.join('\n'));
  return rows;
}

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

// Open Issues by type: `{ bug, copy, idea, question, untyped }`, each a list of rows ordered by
// run then item. A pass, a skip, a cleared result and a result that is not an issue are left out;
// so is an issue marked fixed, unless `includeFixed`. `runId` keeps one run.
export function issuesByType(rows, opts = {}) {
  const out = { bug: [], copy: [], idea: [], question: [], untyped: [] };
  for (const r of rows) {
    const { id, data } = unwrap(r);
    const d = normalizeResult(data);
    if (!d || d.result !== 'issue' || !isText(d.itemId) || !isText(d.runId))
      continue;
    if (opts.runId && d.runId !== opts.runId) continue;
    const fixed =
      isObj(d.fixed) && isText(d.fixed.pr)
        ? { pr: d.fixed.pr, at: isText(d.fixed.at) ? d.fixed.at : '' }
        : null;
    if (fixed && !opts.includeFixed) continue;
    out[d.type ?? 'untyped'].push({
      id: id ?? `${d.runId}:${d.itemId}`,
      itemId: d.itemId,
      runId: d.runId,
      type: d.type,
      env: typeof d.env === 'string' ? d.env : '',
      notes: typeof d.notes === 'string' ? d.notes : '',
      retestOf: isText(d.retestOf) ? d.retestOf : null,
      fixed,
    });
  }
  for (const g of Object.values(out)) g.sort(byRunThenItem);
  return out;
}

// One table cell: one line, and a pipe cannot end the cell.
const cell = (s) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[|\\]/g, '\\$&');

// Text for the groups. `titles` (item id -> title) adds a Title column; `runs` (run id -> run doc)
// adds a line per run that has an issue.
export function formatReadback(groups, { titles = null, runs = null } = {}) {
  const lines = [];
  const all = Object.values(groups).flat();
  if (all.length === 0) return 'No open issues.\n';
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
            .map(([k, v]) => `${k} ${cell(v)}`)
            .concat(isText(run.finishedAt) ? ['finished'] : ['not finished'])
        : ['no run record'];
      lines.push(`- ${cell(id)}: ${bits.join(', ')}`);
    }
    lines.push('');
  }
  const head = [
    'Item',
    ...(titles ? ['Title'] : []),
    'Env',
    'Run',
    'Retest of',
    'Fixed',
    'Notes',
  ];
  for (const [key, label] of LABELS) {
    const rows = groups[key];
    if (!rows.length) continue;
    lines.push(`## ${label} (${rows.length})`, '');
    lines.push(
      `| ${head.join(' | ')} |`,
      `|${head.map(() => ' --- |').join('')}`,
    );
    for (const r of rows)
      lines.push(
        `| ${[
          cell(r.itemId),
          ...(titles
            ? [cell(titles.get(r.itemId) ?? '(not in the list)')]
            : []),
          cell(r.env),
          cell(r.runId),
          cell(r.retestOf),
          cell(
            r.fixed
              ? `${r.fixed.pr}${r.fixed.at ? ` (${r.fixed.at})` : ''}`
              : '',
          ),
          cell(r.notes),
        ].join(' | ')} |`,
      );
    lines.push('');
  }
  return `${lines.join('\n')}`;
}

// A JSON file, or a directory of `.json` files (one document each, read in name order).
function readInput(path, what) {
  let st;
  try {
    st = statSync(path);
  } catch (e) {
    throw new InputError(
      `${what}: cannot read ${path}: ${e.code ?? e.message}`,
    );
  }
  const parse = (p) => {
    try {
      return JSON.parse(readFileSync(p, 'utf8'));
    } catch (e) {
      throw new InputError(`${what}: ${p} is not readable JSON: ${e.message}`);
    }
  };
  if (!st.isDirectory()) return parse(path);
  const files = readdirSync(path, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.json'))
    .sort();
  return files.map((f) => {
    const doc = parse(join(path, f));
    const id = f
      .split(/[\\/]/)
      .pop()
      .replace(/\.json$/, '');
    return isObj(doc) && doc.id === undefined && !isObj(doc.data)
      ? { id, data: doc }
      : doc;
  });
}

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
    const rows = parseRows(readInput(values.results, 'results'));
    const titles = values.list
      ? titlesOf(readInput(values.list, 'list'))
      : null;
    const runs = values.runs
      ? new Map(
          parseRows(readInput(values.runs, 'runs'), 'runs').map(({ data }) => [
            data.runId,
            data,
          ]),
        )
      : null;
    const groups = issuesByType(rows, {
      runId: values.run,
      includeFixed: values['include-fixed'] === true,
    });
    process.stdout.write(formatReadback(groups, { titles, runs }));
    return 0;
  } catch (e) {
    if (!(e instanceof InputError)) throw e;
    console.error(`error: ${e.message}`);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exitCode = runCli(process.argv.slice(2));
