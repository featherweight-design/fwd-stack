// Shape checks for the test-checklist skill: the project config, the drafted list, and the
// documents the page keeps in the Artifact db. Each check returns error strings, `[]` when valid.
// Its only import is logic.mjs (which imports nothing), for the shared PR link rule.
import { isPrLink } from './logic.mjs';

export const TAGS = [
  'new-account',
  'second-account',
  'tester-code',
  'needs-data',
  'phone',
  'behind-switch',
  'costs-money',
  'time-dependent',
  'destructive',
];
export const TYPES = ['bug', 'copy', 'idea', 'question'];
export const RESULTS = ['pass', 'issue', 'skip'];
export const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const RUN_ID_RE = /^r-\d{8}-\d{4}-[a-z0-9]{4}$/;

const isObject = (v) =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isTextList = (v) => Array.isArray(v) && v.every((s) => isText(s));

export function checkConfig(cfg) {
  if (!isObject(cfg)) return ['config: must be an object'];
  const errors = [];
  if (!Array.isArray(cfg.environments) || cfg.environments.length === 0)
    errors.push('config: environments must be a non-empty array');
  else
    cfg.environments.forEach((e, i, all) => {
      if (!isObject(e))
        return errors.push(`config: environments[${i}] must be an object`);
      if (!isText(e.label))
        errors.push(`config: environments[${i}] needs a label`);
      else if (all.findIndex((o) => isObject(o) && o.label === e.label) !== i)
        errors.push(`config: duplicate environment label ${e.label}`);
      if (!isText(e.baseUrl))
        errors.push(`config: environments[${i}] needs a baseUrl`);
    });
  if (
    !Array.isArray(cfg.copyGlobs) ||
    cfg.copyGlobs.length === 0 ||
    !isTextList(cfg.copyGlobs)
  )
    errors.push('config: copyGlobs must be a non-empty array of strings');
  const routes = cfg.routes;
  if (!isObject(routes) || !(isText(routes.command) || isText(routes.glob)))
    errors.push('config: routes needs a command or a glob');
  for (const k of ['switches', 'hardware', 'destructive'])
    if (cfg[k] !== undefined && !isTextList(cfg[k]))
      errors.push(`config: ${k} must be an array of strings`);
  if (cfg.vocabulary !== undefined) {
    if (!isObject(cfg.vocabulary))
      errors.push('config: vocabulary must be an object');
    else
      for (const k of ['accounts', 'preconditions'])
        if (cfg.vocabulary[k] !== undefined && !isTextList(cfg.vocabulary[k]))
          errors.push(`config: vocabulary.${k} must be an array of strings`);
  }
  return errors;
}

// `where` keys are only checked to be non-empty here: the list carries no environment labels of
// its own. validate.mjs checks them against the config's environments.
export function checkList(list) {
  if (!isObject(list)) return ['list: must be an object'];
  const errors = [];
  if (!isText(list.title)) errors.push('list: title is required');
  const before = list.before;
  if (
    !isObject(before) ||
    !isText(before.title) ||
    !isTextList(before.items ?? [])
  )
    errors.push('list: before needs a title and an items array of strings');
  if (!Array.isArray(list.sections)) {
    errors.push('list: sections must be an array');
    return errors;
  }
  const seen = new Set();
  const sectionIds = new Set();
  list.sections.forEach((s, si) => {
    const at = `section ${si + 1}`;
    if (!isObject(s)) return errors.push(`${at}: must be an object`);
    if (typeof s.id !== 'string' || !ID_RE.test(s.id))
      errors.push(`${at}: id ${JSON.stringify(s.id)} does not match ${ID_RE}`);
    else if (sectionIds.has(s.id))
      errors.push(`${at}: duplicate section id ${s.id}`);
    else sectionIds.add(s.id);
    if (!isText(s.title)) errors.push(`${at}: title is required`);
    if (!isText(s.defaultEnv)) errors.push(`${at}: defaultEnv is required`);
    if (s.note !== undefined && typeof s.note !== 'string')
      errors.push(`${at}: note must be a string`);
    if (s.destructive !== undefined && typeof s.destructive !== 'boolean')
      errors.push(`${at}: destructive must be a boolean`);
    if (!Array.isArray(s.items))
      return errors.push(`${at}: items must be an array`);
    s.items.forEach((it, ii) => {
      const where = `${at} item ${ii + 1}`;
      if (!isObject(it)) return errors.push(`${where}: must be an object`);
      if (typeof it.id !== 'string' || !ID_RE.test(it.id))
        errors.push(
          `${where}: id ${JSON.stringify(it.id)} does not match ${ID_RE}`,
        );
      else if (seen.has(it.id)) errors.push(`${where}: duplicate id ${it.id}`);
      else seen.add(it.id);
      if (!isText(it.title)) errors.push(`${where}: title is required`);
      if (
        !Array.isArray(it.steps) ||
        it.steps.length === 0 ||
        !isTextList(it.steps)
      )
        errors.push(`${where}: steps must be a non-empty array of strings`);
      if (typeof it.see !== 'string')
        errors.push(`${where}: see must be a string`);
      if (!Array.isArray(it.tags) || !it.tags.every((t) => TAGS.includes(t)))
        errors.push(
          `${where}: tags must come from ${TAGS.join(', ')}` +
            (Array.isArray(it.tags)
              ? ` (got ${it.tags.filter((t) => !TAGS.includes(t)).join(', ')})`
              : ''),
        );
      if (
        !Array.isArray(it.requires) ||
        !it.requires.every((r) => typeof r === 'string')
      )
        errors.push(`${where}: requires must be an array of ids`);
      if (!isObject(it.where) || Object.keys(it.where).length === 0)
        errors.push(`${where}: where must map an environment label to a path`);
      else
        for (const [k, v] of Object.entries(it.where)) {
          if (!isText(k))
            errors.push(`${where}: where has an empty environment key`);
          if (!isText(v)) errors.push(`${where}: where.${k} must be a path`);
        }
    });
  });
  return errors;
}

// Problems with a result doc's `fixed` field (null is fine), without a prefix. The PR link rule
// is the page's own (logic.mjs isPrLink), so the two cannot disagree.
export function checkFixed(fixed) {
  if (fixed === null) return [];
  if (!isObject(fixed)) return ['fixed must be null or { pr, at }'];
  const errors = [];
  if (!isPrLink(fixed.pr)) errors.push('fixed.pr must be an https:// link');
  if (!isText(fixed.at)) errors.push('fixed.at is required');
  return errors;
}

export function checkResult(doc) {
  if (!isObject(doc)) return ['result: must be an object'];
  const errors = [];
  if (typeof doc.runId !== 'string' || !RUN_ID_RE.test(doc.runId))
    errors.push(`result: runId must match ${RUN_ID_RE}`);
  if (typeof doc.itemId !== 'string' || !ID_RE.test(doc.itemId))
    errors.push('result: itemId does not match the id pattern');
  if (doc.result !== null && !RESULTS.includes(doc.result))
    errors.push(`result: result must be null or one of ${RESULTS.join(', ')}`);
  if (doc.type !== null && !TYPES.includes(doc.type))
    errors.push(`result: type must be null or one of ${TYPES.join(', ')}`);
  if (doc.type !== null && doc.result !== 'issue')
    errors.push('result: type is only allowed when result is issue');
  if (typeof doc.env !== 'string') errors.push('result: env must be a string');
  if (typeof doc.notes !== 'string')
    errors.push('result: notes must be a string');
  errors.push(...checkFixed(doc.fixed).map((m) => `result: ${m}`));
  if (
    doc.retestOf !== null &&
    (typeof doc.retestOf !== 'string' || !RUN_ID_RE.test(doc.retestOf))
  )
    errors.push(
      'result: retestOf must be null or a run id (r-yyyymmdd-hhmm-xxxx)',
    );
  if (!isText(doc.updatedAt)) errors.push('result: updatedAt is required');
  return errors;
}

export function checkRun(doc) {
  if (!isObject(doc)) return ['run: must be an object'];
  const errors = [];
  if (typeof doc.runId !== 'string' || !RUN_ID_RE.test(doc.runId))
    errors.push(`run: runId must match ${RUN_ID_RE}`);
  for (const k of ['deploy', 'env', 'tester', 'device'])
    if (typeof doc[k] !== 'string') errors.push(`run: ${k} must be a string`);
  if (!isText(doc.startedAt)) errors.push('run: startedAt is required');
  if (doc.finishedAt !== null && !isText(doc.finishedAt))
    errors.push('run: finishedAt must be null or a timestamp');
  return errors;
}

// With `list` (the drafted list), counts keys must be real section ids and issue itemIds real
// item ids. Without it those two checks are skipped.
export function checkSummary(doc, list) {
  if (!isObject(doc)) return ['summary: must be an object'];
  const errors = [];
  if (!isText(doc.runId)) errors.push('summary: runId is required');
  if (!isObject(doc.counts)) errors.push('summary: counts must be an object');
  else
    for (const [id, c] of Object.entries(doc.counts)) {
      if (!isObject(c)) errors.push(`summary: counts.${id} must be an object`);
      else
        for (const k of ['pass', 'issue', 'skip', 'todo'])
          if (!Number.isInteger(c[k]) || c[k] < 0)
            errors.push(
              `summary: counts.${id}.${k} must be a non-negative integer`,
            );
    }
  if (!Array.isArray(doc.issues))
    errors.push('summary: issues must be an array');
  else
    doc.issues.forEach((x, i) => {
      if (
        !isObject(x) ||
        !isText(x.itemId) ||
        !isText(x.env) ||
        !(x.type === null || TYPES.includes(x.type))
      )
        errors.push(
          `summary: issues[${i}] needs itemId, env and a type (or null)`,
        );
    });
  if (!isText(doc.updatedAt)) errors.push('summary: updatedAt is required');
  if (isObject(list) && Array.isArray(list.sections)) {
    const sections = list.sections.filter(isObject);
    const sectionIds = new Set(sections.map((s) => s.id));
    const itemIds = new Set(
      sections
        .flatMap((s) => (Array.isArray(s.items) ? s.items : []))
        .map((i) => i?.id),
    );
    if (isObject(doc.counts))
      for (const id of Object.keys(doc.counts))
        if (!sectionIds.has(id))
          errors.push(`summary: counts key ${id} is not a section id`);
    if (Array.isArray(doc.issues))
      for (const x of doc.issues)
        if (isObject(x) && !itemIds.has(x.itemId))
          errors.push(`summary: issue ${x.itemId} is not an item id`);
  }
  return errors;
}
