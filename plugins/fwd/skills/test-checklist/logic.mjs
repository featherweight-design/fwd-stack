// Pure page logic for the test-checklist page. No imports: render.mjs inlines this file into the
// page with the leading `export ` removed, so every name here shares one scope with the page
// script. Dates are always passed in as `now`; nothing here reads the clock.
//
// `results` is a Map of item id -> result doc for the current run. A result for an id that is
// not in the list is ignored everywhere, so a stale doc never breaks the page. Invalid input
// returns a defined value (`{ error }`, `[]`, `''` or `null`) and never throws.

// Copies of the schema.mjs constants; logic.test.mjs checks they stay equal.
export const RESULT_VALUES = ['pass', 'issue', 'skip'];
export const TYPE_VALUES = ['bug', 'copy', 'idea', 'question'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const sectionsOf = (list) =>
  isObj(list) && Array.isArray(list.sections)
    ? list.sections.filter(isObj)
    : [];
const itemsOf = (section) =>
  Array.isArray(section.items) ? section.items.filter(isObj) : [];
const allItems = (list) => sectionsOf(list).flatMap(itemsOf);

// A copy of a result doc that cannot disagree with itself: `result` is one of the known values
// or null, and `type` is null unless `result` is an issue. Two devices writing `result` and
// `type` as separate field-level updates can leave a stale type behind (a pass that still says
// bug); every read path goes through this so such a doc never shapes the output. null when `doc`
// is not an object.
export function normalizeResult(doc) {
  if (!isObj(doc)) return null;
  const result = RESULT_VALUES.includes(doc.result) ? doc.result : null;
  const type =
    result === 'issue' && TYPE_VALUES.includes(doc.type) ? doc.type : null;
  return { ...doc, result, type };
}
const docOf = (results, id) =>
  normalizeResult(results instanceof Map ? results.get(id) : undefined);
const resultOf = (results, id) => docOf(results, id)?.result ?? null;

// `runId:itemId`. Both ids are limited to letters, digits and `-`, so the colon is the only
// separator and the whole id is a legal path segment. '' when either part is not text.
export function resultDocId(runId, itemId) {
  if (!isText(runId) || !isText(itemId)) return '';
  return `${runId}:${itemId}`;
}

// A second click on the current result clears it. An unknown click changes nothing.
export function nextResult(current, clicked) {
  const cur = RESULT_VALUES.includes(current) ? current : null;
  if (!RESULT_VALUES.includes(clicked)) return cur;
  return cur === clicked ? null : clicked;
}

// The field-level patch for choosing a result, built by the same rules as resultPatch. An issue
// without a type keeps the doc's (normalised) type, or null until the tester picks one.
export function applyResult(doc, result, type) {
  const r = fieldsFor('result', result);
  if (r.error || result !== 'issue') return r;
  if (type === undefined || type === null)
    return { fields: { result, type: normalizeResult(doc)?.type ?? null } };
  const t = fieldsFor('type', type);
  return t.error ? t : { fields: { result, type: t.fields.type } };
}

// Required ids that are not `pass` yet. A skip does not unblock. A required id with no result
// is unmet. With `known` (a Set of the list's ids), a required id that is not in it is ignored,
// so a removed item never blocks forever; an item never blocks on itself. A requires cycle is
// not handled here: validate.mjs rejects it.
export function isBlocked(item, results, known) {
  const req = isObj(item) && Array.isArray(item.requires) ? item.requires : [];
  return req.filter(
    (id) =>
      id !== item.id &&
      (!(known instanceof Set) || known.has(id)) &&
      resultOf(results, id) !== 'pass',
  );
}

const tally = () => ({ pass: 0, issue: 0, skip: 0, todo: 0 });

// Sections with their `bySection` key: the section id, or `#<index>` when the id is missing, not
// text, `__proto__` or already used, so every section is tallied and the totals always equal the
// sum of `bySection`.
function keyedSections(list) {
  const seen = new Set();
  return sectionsOf(list).map((s, i) => {
    const ok = isText(s.id) && s.id !== '__proto__' && !seen.has(s.id);
    const key = ok ? s.id : `#${i}`;
    seen.add(key);
    return { s, key };
  });
}

// Counts per section and overall. `done` is pass, issue or skip. Results for ids that are not in
// the list are ignored.
export function counts(list, results) {
  const bySection = {};
  let total = 0;
  let done = 0;
  for (const { s, key } of keyedSections(list)) {
    const c = { total: 0, done: 0, ...tally() };
    for (const it of itemsOf(s)) {
      const r = resultOf(results, it.id);
      c.total += 1;
      c[r ?? 'todo'] += 1;
      if (r) c.done += 1;
    }
    bySection[key] = c;
    total += c.total;
    done += c.done;
  }
  return { total, done, bySection };
}

// The one place that decides which fields a kind of change touches, shared by resultPatch,
// applyResult and fixedPatch: choosing anything but an issue nulls `type`, and a PR link must be
// https://. `{ fields }` or `{ error }`; `now` is only needed for `fixed`.
function fieldsFor(kind, value, now) {
  if (kind === 'result') {
    if (value !== null && !RESULT_VALUES.includes(value))
      return { error: `unknown result ${String(value)}` };
    return {
      fields:
        value === 'issue' ? { result: value } : { result: value, type: null },
    };
  }
  if (kind === 'type') {
    // Field-level on purpose: the page cannot see the doc when it writes, so it never also
    // writes `result`. normalizeResult hides a type left on a non-issue.
    if (value !== null && !TYPE_VALUES.includes(value))
      return { error: `unknown type ${String(value)}` };
    return { fields: { type: value } };
  }
  if (kind === 'env' || kind === 'notes') {
    if (typeof value !== 'string' || (kind === 'env' && !isText(value)))
      return { error: `${kind} must be text` };
    return { fields: { [kind]: value } };
  }
  if (kind === 'fixed') {
    if (value === null) return { fields: { fixed: null } };
    if (typeof value !== 'string') return { error: 'the PR link must be text' };
    const link = value.trim();
    // Only an https:// link with a host and no whitespace: http:, javascript: and data: are refused.
    if (!isPrLink(link))
      return { error: 'the PR link must start with https://' };
    if (!isText(now)) return { error: 'a timestamp is required' };
    return { fields: { fixed: { pr: link, at: now } } };
  }
  return { error: `unknown patch kind ${String(kind)}` };
}

// An https:// link with a host and no whitespace: http:, javascript: and data: are refused.
export const isPrLink = (v) =>
  typeof v === 'string' && /^https:\/\/[^\s/?#]+\S*$/i.test(v);

// `{ fixed: { pr, at } }`, or `{ error }`.
export function fixedPatch(pr, now) {
  if (pr === null) return { error: 'the PR link must be text' };
  const r = fieldsFor('fixed', pr, now);
  return r.error ? r : r.fields;
}

// The items the current view shows, in list order. Unknown view values apply no filter.
export function visibleItems(list, view, results) {
  const v = isObj(view) ? view : {};
  return allItems(list).filter((it) => {
    const tags = Array.isArray(it.tags) ? it.tags : [];
    if (v.device === 'phone' && !tags.includes('phone')) return false;
    if (
      (v.account === 'new-account' || v.account === 'second-account') &&
      !tags.includes(v.account)
    )
      return false;
    if (v.issuesOnly === true && resultOf(results, it.id) !== 'issue')
      return false;
    return true;
  });
}

// The first visible item with no result that nothing blocks, or null.
export function nextUndone(list, results, view) {
  const known = new Set(allItems(list).map((it) => it.id));
  const hit = visibleItems(list, view, results).find(
    (it) =>
      resultOf(results, it.id) === null &&
      isBlocked(it, results, known).length === 0,
  );
  return hit ? hit.id : null;
}

const envFor = (doc, section) =>
  isText(doc.env)
    ? doc.env
    : isText(section.defaultEnv)
      ? section.defaultEnv
      : 'unknown';

// A summary doc that passes schema.mjs checkSummary. An issue with no env of its own takes the
// section's defaultEnv, then 'unknown'; never ''.
export function buildSummary(list, results, runId, now) {
  const countsBySection = {};
  const issues = [];
  for (const { s, key } of keyedSections(list)) {
    const c = tally();
    for (const it of itemsOf(s)) {
      const doc = docOf(results, it.id);
      const r = doc?.result ?? null;
      c[r ?? 'todo'] += 1;
      if (r === 'issue')
        issues.push({ itemId: it.id, type: doc.type, env: envFor(doc, s) });
    }
    countsBySection[key] = c;
  }
  return { runId, counts: countsBySection, issues, updatedAt: now };
}

const canon = (v) =>
  Array.isArray(v)
    ? `[${v.map(canon).join(',')}]`
    : isObj(v)
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canon(v[k])}`)
          .join(',')}}`
      : (JSON.stringify(v) ?? 'null');

// Equal apart from `updatedAt` and key order.
export function sameSummary(a, b) {
  if (!isObj(a) || !isObj(b)) return false;
  const strip = (d) =>
    Object.fromEntries(Object.entries(d).filter(([k]) => k !== 'updatedAt'));
  return canon(strip(a)) === canon(strip(b));
}

const oneLine = (s) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();

// Text from the list or the tester goes into the export on one line with inline Markdown and
// HTML made inert: each of \ ` * _ [ ] ( ) < > # | & ~ @ is backslash-escaped, and so is the colon
// of `://` and the dot of `www.`, so no link, autolink, tag, entity or emphasis survives.
export const esc = (s) =>
  oneLine(s)
    .replace(/[\\`*_[\]()<>#|&~@]/g, '\\$&')
    .replace(/:(?=\/\/)/g, '\\:')
    .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}\\.`);

// An item id sits in a code span, which cannot hold a backtick: anything outside letters, digits
// and . _ : - becomes `?`. A valid id (see schema.mjs ID_RE) is unchanged.
const codeId = (id) => String(id ?? '').replace(/[^A-Za-z0-9._:-]/g, '?');

// Notes go in a code fence, so a note line such as `# Heading` or `- bullet` cannot add structure
// to the export. The fence is longer than any backtick run in the notes, so no line of the notes
// can close it. Markdown and pipes in notes stay literal.
function fenced(notes) {
  const text = notes.replace(/\r\n?/g, '\n').replace(/\s+$/, '');
  if (!text.trim()) return [];
  const longest = Math.max(
    0,
    ...(text.match(/`+/g) ?? []).map((m) => m.length),
  );
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return [fence, ...text.split('\n'), fence].map((l) => `  ${l}`);
}

export const GROUPS = [
  ['bug', 'Bugs'],
  ['copy', 'Copy'],
  ['idea', 'Ideas'],
  ['question', 'Questions'],
];
export const UNTYPED_HEADING = 'Issues without a type';

// Markdown for a run: a header, then issues grouped by type in a fixed order (an issue with no
// type last), then skipped items. Every line carries the item id. `run` may be null.
export function exportMarkdown(list, results, run) {
  const c = counts(list, results);
  const lines = [`# ${esc(isObj(list) ? list.title : '') || 'Test run'}`, ''];
  if (isObj(run)) {
    if (isText(run.runId)) lines.push(`- Run: ${esc(run.runId)}`);
    for (const [k, label] of [
      ['deploy', 'Deploy'],
      ['env', 'Environment'],
      ['tester', 'Tester'],
      ['device', 'Device'],
      ['startedAt', 'Started'],
      ['finishedAt', 'Finished'],
    ])
      if (isText(run[k])) lines.push(`- ${label}: ${esc(run[k])}`);
  }
  const t = tally();
  for (const s of Object.values(c.bySection))
    for (const k of Object.keys(t)) t[k] += s[k];
  lines.push(
    `- Done: ${c.done} of ${c.total} (${t.pass} pass, ${t.issue} issue, ${t.skip} skip, ${t.todo} to do)`,
  );
  const entries = [];
  for (const s of sectionsOf(list))
    for (const it of itemsOf(s)) {
      const doc = docOf(results, it.id);
      if (doc?.result !== 'issue' && doc?.result !== 'skip') continue;
      entries.push({ it, doc, env: envFor(doc, s) });
    }
  const section = (heading, rows) => {
    if (rows.length === 0) return;
    lines.push('', `## ${heading} (${rows.length})`, '');
    for (const { it, doc, env } of rows) {
      lines.push(`- \`${codeId(it.id)}\` ${esc(it.title)} (${esc(env)})`);
      lines.push(...fenced(typeof doc.notes === 'string' ? doc.notes : ''));
    }
  };
  const issues = entries.filter((e) => e.doc.result === 'issue');
  for (const [type, heading] of GROUPS)
    section(
      heading,
      issues.filter((e) => e.doc.type === type),
    );
  section(
    UNTYPED_HEADING,
    issues.filter((e) => e.doc.type === null),
  );
  section(
    'Skipped',
    entries.filter((e) => e.doc.result === 'skip'),
  );
  return `${lines.join('\n')}\n`;
}

// Item ids to retest in a new run, from result docs of earlier runs (any order). Rules, per item:
// a skipped doc is ignored (a skip is not a retest, so the carry stays); of the remaining docs the
// latest decides, and it carries only when it is an issue. So a later pass drops the carry, and
// so does a later cleared doc (result null or ''). An issue stays carried over, fixed or not,
// because an issue marked fixed still needs its retest. "Latest" compares `updatedAt` as dates
// (`Date.parse`, so `...:00Z` and `...:00.500Z` order correctly); an invalid date sorts oldest,
// and a tie goes to the later array position. With `list`, ids that are not in it are dropped.
export function carryOver(priorResults, list) {
  const inList = isObj(list) ? new Set(allItems(list).map((i) => i.id)) : null;
  return latestResults(priorResults)
    .filter((d) => d.result === 'issue' && (!inList || inList.has(d.itemId)))
    .map((d) => d.itemId);
}

// The deciding result doc for each item id, from result docs of any runs (any order), each
// normalized. A skipped doc is ignored; of the rest the latest by `updatedAt` wins (the ordering
// carryOver documents above), so a later pass or cleared doc replaces an earlier issue. Order is
// the first sighting of each item id. Not an array, or a doc without an itemId: ignored.
export function latestResults(results) {
  if (!Array.isArray(results)) return [];
  const latest = new Map();
  for (const raw of results) {
    const doc = normalizeResult(raw);
    if (!doc || typeof doc.itemId !== 'string' || doc.result === 'skip')
      continue;
    const ms =
      typeof doc.updatedAt === 'string' ? Date.parse(doc.updatedAt) : NaN;
    const at = Number.isNaN(ms) ? -Infinity : ms;
    const cur = latest.get(doc.itemId);
    if (!cur || at >= cur.at) latest.set(doc.itemId, { at, doc });
  }
  return [...latest.values()].map((v) => v.doc);
}

// The field-level patch for one kind of change: only the fields that kind owns, plus
// `updatedAt`, so two devices editing one doc never overwrite each other. Choosing a result
// other than an issue also nulls `type`. `{ error }` for an unknown kind or a bad value.
export function resultPatch(kind, value, now) {
  if (!isText(now)) return { error: 'a timestamp is required' };
  const r = fieldsFor(kind, value, now);
  return r.error ? r : { ...r.fields, updatedAt: now };
}

// The doc for the first write of an item in a run (a `set`); every field is neutral. `now` is
// the creation time, since checkResult requires `updatedAt`.
export function skeleton(runId, itemId, env, now) {
  return {
    runId,
    itemId,
    result: null,
    type: null,
    env,
    notes: '',
    fixed: null,
    retestOf: null,
    updatedAt: now,
  };
}
