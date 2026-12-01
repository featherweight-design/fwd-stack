// Dependency ordering and id stability for a drafted test-checklist list.
//
//   node order.mjs --list list.json [--previous previous.json] --out list.json
//
// Orders each section's items so a required item comes first, and, with `--previous`, keeps the
// ids of items that already existed (matched by `key`). Regenerating must never renumber an item:
// saved results are keyed by item id. A requires across sections is left to validate.mjs.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { isMain } from '../../lib/is-main.mjs';
import { ID_RE } from './schema.mjs';

// Stable topological order: journey order is kept, except a required item is pulled up to just
// before the first item that needs it. Required ids not in `items` are ignored (validate.mjs
// reports them). Throws on a cycle, or on a duplicate id, naming the ids.
export function duplicateIds(items) {
  const seen = new Set();
  const dup = new Set();
  for (const it of items) (seen.has(it.id) ? dup : seen).add(it.id);
  return [...dup];
}

function assertUnique(items) {
  const dup = duplicateIds(items);
  if (dup.length) throw new Error(`duplicate ids: ${dup.join(', ')}`);
}

export function orderItems(items) {
  assertUnique(items);
  const byId = new Map(items.map((it) => [it.id, it]));
  const done = new Set();
  const path = [];
  const out = [];
  const place = (it) => {
    if (done.has(it.id)) return;
    if (path.includes(it.id))
      throw new Error(
        `requires cycle: ${[...path.slice(path.indexOf(it.id)), it.id].join(' -> ')}`,
      );
    path.push(it.id);
    for (const req of it.requires ?? [])
      if (byId.has(req)) place(byId.get(req));
    path.pop();
    done.add(it.id);
    out.push(it);
  };
  for (const it of items) place(it);
  return out;
}

const slug = (s) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
    .replace(/-+$/, '');

// Items are matched by `key` (the generator sets one per item, for example route plus verb). A
// draft item with no `key` is matched to the previous item with the same id instead, so an old
// list or a hand-written item is never reported removed. The key wins: a draft item with a key
// that matches nothing is new even when it reuses a previous id, and gets a fresh one. Throws on a
// duplicate drafted id. A matched item keeps its previous id. An unmatched draft item is new: it keeps the id it was
// drafted with, or a slug of its title, unless that id was ever used (by a previous item, kept or
// removed) or is already taken, in which case a numeric suffix makes it fresh. Returns the merged
// list and the previous items that no draft item matched.
export function mergeIds(previous, draft) {
  const merged = structuredClone(draft);
  assertUnique(merged.sections.flatMap((s) => s.items));
  if (!previous) return { list: merged, removed: [] };
  const prevItems = previous.sections.flatMap((s) => s.items);
  const byKey = new Map();
  for (const it of prevItems)
    if (it.key !== undefined && !byKey.has(it.key)) byKey.set(it.key, it);
  const byId = new Map(prevItems.map((it) => [it.id, it]));
  const matched = new Set();
  const taken = new Set(prevItems.map((it) => it.id));
  const used = new Set();
  const fresh = (want) => {
    const base = ID_RE.test(want) ? want : slug(want) || 'item';
    let id = base;
    for (let n = 2; taken.has(id) || used.has(id); n += 1)
      id = `${base.slice(0, 40 - String(n).length - 1)}-${n}`;
    return id;
  };
  const items = merged.sections.flatMap((s) => s.items);
  const drafted = new Map(); // drafted id -> final id
  const finalId = new Map(); // item -> final id
  const kept = new Set();
  const oldOf = new Map();
  // Keyed items claim their previous item first; keyless ones then match by id.
  for (const byKeyed of [true, false])
    for (const it of items) {
      if ((it.key !== undefined) !== byKeyed) continue;
      const old = byKeyed ? byKey.get(it.key) : byId.get(it.id);
      if (old && !matched.has(old.id)) {
        matched.add(old.id);
        used.add(old.id);
        kept.add(it);
        oldOf.set(it, old);
      }
    }
  for (const it of items) {
    const old = oldOf.get(it);
    const id = kept.has(it) ? old.id : fresh(it.id ?? it.title ?? '');
    used.add(id);
    drafted.set(it.id, id);
    finalId.set(it, id);
  }
  // Requires were drafted against the drafted ids; they follow the final ones.
  for (const it of items) {
    it.requires = (it.requires ?? []).map((r) => drafted.get(r) ?? r);
    it.id = finalId.get(it);
  }
  const removed = prevItems.filter((it) => !matched.has(it.id));
  return { list: merged, removed };
}

export function runCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      list: { type: 'string' },
      previous: { type: 'string' },
      out: { type: 'string' },
    },
  });
  if (!values.list || !values.out) {
    console.error(
      'usage: node order.mjs --list list.json [--previous previous.json] --out list.json',
    );
    return 2;
  }
  const json = (p) => JSON.parse(readFileSync(p, 'utf8'));
  try {
    const { list, removed } = mergeIds(
      values.previous ? json(values.previous) : null,
      json(values.list),
    );
    for (const s of list.sections) s.items = orderItems(s.items);
    writeFileSync(values.out, `${JSON.stringify(list, null, 2)}\n`);
    for (const it of removed)
      console.log(
        `removed: ${it.id} (${it.title}); its saved results are orphaned`,
      );
    console.log('ok');
    return 0;
  } catch (e) {
    console.log(`error: ${e.message}`);
    return 1;
  }
}

if (isMain(import.meta.url)) process.exitCode = runCli(process.argv.slice(2));
