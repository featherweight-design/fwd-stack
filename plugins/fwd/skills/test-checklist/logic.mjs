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
const resultOf = (results, id) => {
  const doc = results instanceof Map ? results.get(id) : undefined;
  return isObj(doc) && RESULT_VALUES.includes(doc.result) ? doc.result : null;
};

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

// The field-level patch for choosing a result. Anything but an issue carries `type: null`; an
// issue without a type keeps the doc's type, or null until the tester picks one.
export function applyResult(doc, result, type) {
  if (result !== null && !RESULT_VALUES.includes(result))
    return { error: `unknown result ${String(result)}` };
  if (result !== 'issue') return { fields: { result, type: null } };
  const kept = isObj(doc) && TYPE_VALUES.includes(doc.type) ? doc.type : null;
  if (type === undefined || type === null)
    return { fields: { result, type: kept } };
  if (!TYPE_VALUES.includes(type))
    return { error: `unknown type ${String(type)}` };
  return { fields: { result, type } };
}

// Required ids that are not `pass` yet. A skip does not unblock. A required id with no result
// is unmet.
export function isBlocked(item, results) {
  const req = isObj(item) && Array.isArray(item.requires) ? item.requires : [];
  return req.filter((id) => resultOf(results, id) !== 'pass');
}

const tally = () => ({ pass: 0, issue: 0, skip: 0, todo: 0 });

// Counts per section and overall. `done` is pass, issue or skip. Results for ids that are not in
// the list are ignored.
export function counts(list, results) {
  const bySection = {};
  let total = 0;
  let done = 0;
  for (const s of sectionsOf(list)) {
    const c = { total: 0, done: 0, ...tally() };
    for (const it of itemsOf(s)) {
      const r = resultOf(results, it.id);
      c.total += 1;
      c[r ?? 'todo'] += 1;
      if (r) c.done += 1;
    }
    if (typeof s.id === 'string') bySection[s.id] = c;
    total += c.total;
    done += c.done;
  }
  return { total, done, bySection };
}

// `{ fixed: { pr, at } }`, or `{ error }`. Only an https:// link with a host and no whitespace
// passes: http:, javascript: and data: links are refused.
export function fixedPatch(pr, now) {
  if (typeof pr !== 'string') return { error: 'the PR link must be text' };
  const link = pr.trim();
  if (!/^https:\/\/[^\s/?#]+\S*$/i.test(link))
    return { error: 'the PR link must start with https://' };
  if (!isText(now)) return { error: 'a timestamp is required' };
  return { fixed: { pr: link, at: now } };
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
  const hit = visibleItems(list, view, results).find(
    (it) =>
      resultOf(results, it.id) === null && isBlocked(it, results).length === 0,
  );
  return hit ? hit.id : null;
}

// A summary doc that passes schema.mjs checkSummary. An issue with no env of its own takes the
// section's defaultEnv.
export function buildSummary(list, results, runId, now) {
  const countsBySection = {};
  const issues = [];
  for (const s of sectionsOf(list)) {
    const c = tally();
    for (const it of itemsOf(s)) {
      const r = resultOf(results, it.id);
      c[r ?? 'todo'] += 1;
      if (r === 'issue') {
        const doc = results.get(it.id);
        issues.push({
          itemId: it.id,
          type: TYPE_VALUES.includes(doc.type) ? doc.type : null,
          env: isText(doc.env) ? doc.env : (s.defaultEnv ?? ''),
        });
      }
    }
    if (typeof s.id === 'string') countsBySection[s.id] = c;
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

// Notes go in a code fence, so a note line such as `# Heading` or `- bullet` cannot add structure
// to the export. The fence is longer than any backtick run in the notes, so it cannot be closed
// from inside. Markdown and pipes in notes stay literal.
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

const GROUPS = [
  ['bug', 'Bugs'],
  ['copy', 'Copy'],
  ['idea', 'Ideas'],
  ['question', 'Questions'],
];

// Markdown for a run: a header, then issues grouped by type in a fixed order (an issue with no
// type last), then skipped items. Every line carries the item id. `run` may be null.
export function exportMarkdown(list, results, run) {
  const c = counts(list, results);
  const lines = [
    `# ${oneLine(isObj(list) ? list.title : '') || 'Test run'}`,
    '',
  ];
  if (isObj(run)) {
    if (isText(run.runId)) lines.push(`- Run: ${oneLine(run.runId)}`);
    for (const [k, label] of [
      ['deploy', 'Deploy'],
      ['env', 'Environment'],
      ['tester', 'Tester'],
      ['device', 'Device'],
      ['startedAt', 'Started'],
      ['finishedAt', 'Finished'],
    ])
      if (isText(run[k])) lines.push(`- ${label}: ${oneLine(run[k])}`);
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
      const r = resultOf(results, it.id);
      if (r !== 'issue' && r !== 'skip') continue;
      const doc = results.get(it.id);
      entries.push({
        it,
        doc,
        r,
        env: isText(doc.env) ? doc.env : s.defaultEnv,
      });
    }
  const section = (heading, rows) => {
    if (rows.length === 0) return;
    lines.push('', `## ${heading} (${rows.length})`, '');
    for (const { it, doc, env } of rows) {
      lines.push(
        `- \`${it.id}\` ${oneLine(it.title)}${isText(env) ? ` (${oneLine(env)})` : ''}`,
      );
      lines.push(...fenced(typeof doc.notes === 'string' ? doc.notes : ''));
    }
  };
  const issues = entries.filter((e) => e.r === 'issue');
  for (const [type, heading] of GROUPS)
    section(
      heading,
      issues.filter((e) => e.doc.type === type),
    );
  section(
    'Issues without a type',
    issues.filter((e) => !TYPE_VALUES.includes(e.doc.type)),
  );
  section(
    'Skipped',
    entries.filter((e) => e.r === 'skip'),
  );
  return `${lines.join('\n')}\n`;
}

// Item ids to retest in a new run, from result docs of earlier runs (any order). Per item the
// latest doc with a pass or an issue decides (later `updatedAt`; a tie goes to the later array
// position). Cleared and skipped docs decide nothing. An issue stays carried over, fixed or not,
// until a later pass replaces it; an issue marked fixed still needs its retest.
export function carryOver(priorResults) {
  if (!Array.isArray(priorResults)) return [];
  const latest = new Map();
  for (const doc of priorResults) {
    if (!isObj(doc) || typeof doc.itemId !== 'string') continue;
    if (doc.result !== 'pass' && doc.result !== 'issue') continue;
    const at = typeof doc.updatedAt === 'string' ? doc.updatedAt : '';
    const cur = latest.get(doc.itemId);
    if (!cur || at >= cur.at)
      latest.set(doc.itemId, { at, result: doc.result });
  }
  return [...latest].filter(([, v]) => v.result === 'issue').map(([id]) => id);
}

// The field-level patch for one kind of change: only the fields that kind owns, plus
// `updatedAt`, so two devices editing one doc never overwrite each other. Choosing a result
// other than an issue also nulls `type`. `{ error }` for an unknown kind or a bad value.
export function resultPatch(kind, value, now) {
  if (!isText(now)) return { error: 'a timestamp is required' };
  if (kind === 'result') {
    if (value !== null && !RESULT_VALUES.includes(value))
      return { error: `unknown result ${String(value)}` };
    return value === 'issue'
      ? { result: value, updatedAt: now }
      : { result: value, type: null, updatedAt: now };
  }
  if (kind === 'type') {
    if (value !== null && !TYPE_VALUES.includes(value))
      return { error: `unknown type ${String(value)}` };
    return { type: value, updatedAt: now };
  }
  if (kind === 'env' || kind === 'notes') {
    if (typeof value !== 'string' || (kind === 'env' && !isText(value)))
      return { error: `${kind} must be text` };
    return { [kind]: value, updatedAt: now };
  }
  if (kind === 'fixed') {
    if (value === null) return { fixed: null, updatedAt: now };
    const f = fixedPatch(value, now);
    return f.error ? f : { fixed: f.fixed, updatedAt: now };
  }
  return { error: `unknown patch kind ${String(kind)}` };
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
