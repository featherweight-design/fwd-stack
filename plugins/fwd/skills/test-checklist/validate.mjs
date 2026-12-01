// The quality gate over a drafted test-checklist list: coverage of routes and features, no
// unverified labels, the destructive section last, and a sound `requires` graph.
//
//   node validate.mjs --list list.json --config fwd.json --routes routes.txt [--features features.txt]
//
// `--config` is a project `.claude/fwd.json` (its `testChecklist` block is used) or a bare block.
// `routes.txt` and `features.txt` hold one entry per line; blank lines and `#` lines are skipped.
// Exits 1 when any error is printed.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { isMain } from '../../lib/is-main.mjs';
import { checkConfig, checkList } from './schema.mjs';

// `/notes/[id]`, `/notes/:id`, `/notes/{id}` and `/files/[...path]` all compare as `:param`.
export function normalizeRoute(route) {
  let path = String(route)
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
  path = path.replace(/[?#].*$/, '');
  path = path
    .split('/')
    .map((seg) =>
      /^(\[\.{0,3}[^\]]+\]|:[^/]+|\{[^}]+\})$/.test(seg) ? ':param' : seg,
    )
    .join('/');
  path = path.replace(/\/+/g, '/');
  if (path.length > 1) path = path.replace(/\/$/, '');
  return path.startsWith('/') ? path : `/${path}`;
}

const itemsOf = (list) => list.sections.flatMap((s) => s.items);
const textOf = (it) => [it.title, ...it.steps, it.see].join('\n');

function cycleFrom(graph) {
  const state = new Map();
  const stack = [];
  const visit = (id) => {
    state.set(id, 1);
    stack.push(id);
    for (const next of graph.get(id) ?? []) {
      if (!graph.has(next)) continue;
      if (state.get(next) === 1)
        return [...stack.slice(stack.indexOf(next)), next];
      if (!state.has(next)) {
        const found = visit(next);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const id of graph.keys())
    if (!state.has(id)) {
      const found = visit(id);
      if (found) return found;
    }
  return null;
}

export function validateList(list, opts = {}) {
  const { routes = [], features = [], environments = [] } = opts;
  const schema = checkList(list);
  if (schema.length) return { errors: schema, warnings: [] };
  const errors = [];
  const warnings = [];
  const items = itemsOf(list);

  const covered = new Set(
    items.flatMap((it) => Object.values(it.where).map(normalizeRoute)),
  );
  for (const route of routes)
    if (!covered.has(normalizeRoute(route)))
      errors.push(`route ${route} has no item`);

  for (const feature of features) {
    const needle = feature.toLowerCase();
    if (!items.some((it) => textOf(it).toLowerCase().includes(needle)))
      errors.push(`feature ${feature} has no item`);
  }

  for (const it of items)
    if (textOf(it).includes('[[?'))
      errors.push(`item ${it.id} has an unverified label (a [[? marker)`);

  if (environments.length)
    for (const it of items)
      for (const key of Object.keys(it.where))
        if (!environments.includes(key))
          errors.push(
            `item ${it.id} where key ${JSON.stringify(key)} is not one of the environments (${environments.join(', ')})`,
          );

  list.sections.forEach((s, i) => {
    if (s.destructive && i !== list.sections.length - 1)
      errors.push(`destructive section ${s.id} must be the last section`);
  });
  for (const s of list.sections)
    for (const it of s.items)
      if (it.tags.includes('destructive') && !s.destructive)
        errors.push(
          `destructive item ${it.id} is outside the destructive section`,
        );

  const position = new Map(items.map((it, i) => [it.id, i]));
  const graph = new Map(items.map((it) => [it.id, it.requires]));
  for (const it of items)
    for (const req of it.requires) {
      if (!position.has(req))
        errors.push(`item ${it.id} requires ${req}, which does not exist`);
      else if (position.get(req) >= position.get(it.id))
        errors.push(
          `item ${it.id} requires ${req}, which does not come earlier in the list`,
        );
    }
  const cycle = cycleFrom(graph);
  if (cycle) errors.push(`requires cycle: ${cycle.join(' -> ')}`);

  for (const it of items)
    if (it.see.trim() === '') warnings.push(`item ${it.id} has no see`);
  for (const s of list.sections)
    if (s.items.length === 0) warnings.push(`section ${s.id} has no items`);
  return { errors, warnings };
}

const lines = (text) =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));

export function runCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      list: { type: 'string' },
      config: { type: 'string' },
      routes: { type: 'string' },
      features: { type: 'string' },
    },
  });
  if (!values.list || !values.config || !values.routes) {
    console.error(
      'usage: node validate.mjs --list list.json --config fwd.json --routes routes.txt [--features features.txt]',
    );
    return 2;
  }
  const json = (p) => JSON.parse(readFileSync(p, 'utf8'));
  const raw = json(values.config);
  const cfg = raw.testChecklist ?? raw;
  const cfgErrors = checkConfig(cfg);
  if (cfgErrors.length) {
    for (const e of cfgErrors) console.log(`error: ${e}`);
    return 1;
  }
  const { errors, warnings } = validateList(json(values.list), {
    routes: lines(readFileSync(values.routes, 'utf8')),
    features: values.features
      ? lines(readFileSync(values.features, 'utf8'))
      : [],
    environments: cfg.environments.map((e) => e.label),
  });
  for (const w of warnings) console.log(`warning: ${w}`);
  for (const e of errors) console.log(`error: ${e}`);
  if (errors.length === 0) console.log('ok');
  return errors.length ? 1 : 0;
}

if (isMain(import.meta.url)) process.exitCode = runCli(process.argv.slice(2));
