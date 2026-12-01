// Shape checks for the test-checklist skill: the project config, the drafted list, and the
// documents the page keeps in the Artifact db. Each check returns error strings, `[]` when valid.
// No dependencies: the page logic and the generator both import this file.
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
    cfg.environments.forEach((e, i) => {
      if (!isObject(e))
        return errors.push(`config: environments[${i}] must be an object`);
      if (!isText(e.label))
        errors.push(`config: environments[${i}] needs a label`);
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

// Environment labels a list can use: the `defaultEnv` of its sections. The config's own labels
// are checked by validate.mjs, which knows them.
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
  const envs = new Set(
    list.sections
      .filter(isObject)
      .map((s) => s.defaultEnv)
      .filter((e) => isText(e)),
  );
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
          if (!envs.has(k))
            errors.push(
              `${where}: where key ${JSON.stringify(k)} is not an environment label in the list`,
            );
          if (!isText(v)) errors.push(`${where}: where.${k} must be a path`);
        }
    });
  });
  return errors;
}

export function checkResult(doc) {
  if (!isObject(doc)) return ['result: must be an object'];
  const errors = [];
  if (!isText(doc.runId)) errors.push('result: runId is required');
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
  if (doc.fixed !== null) {
    if (!isObject(doc.fixed))
      errors.push('result: fixed must be null or { pr, at }');
    else {
      if (
        typeof doc.fixed.pr !== 'string' ||
        !doc.fixed.pr.startsWith('https://')
      )
        errors.push('result: fixed.pr must be an https:// link');
      if (!isText(doc.fixed.at)) errors.push('result: fixed.at is required');
    }
  }
  if (doc.retestOf !== null && !isText(doc.retestOf))
    errors.push('result: retestOf must be null or a run id');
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

export function checkSummary(doc) {
  if (!isObject(doc)) return ['summary: must be an object'];
  const errors = [];
  if (!isText(doc.runId)) errors.push('summary: runId is required');
  if (!isObject(doc.counts)) errors.push('summary: counts must be an object');
  else
    for (const [id, c] of Object.entries(doc.counts))
      for (const k of ['pass', 'issue', 'skip', 'todo'])
        if (!isObject(c) || !Number.isInteger(c[k]) || c[k] < 0)
          errors.push(
            `summary: counts.${id}.${k} must be a non-negative integer`,
          );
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
  return errors;
}
