// Verifies the quoted UI labels in a drafted test-checklist list against the project's copy files.
// Item text marks each quoted label as `[[Label]]`; a label that is not an exact string in the
// copy files is unverified and is rewritten to `[[?Label]]`, which validate.mjs and the page build
// refuse. Nothing is guessed: strings assembled at runtime show as unverified for the orchestrator.
//
//   node labels.mjs --list list.json --config fwd.json [--cwd dir] [--out marked.json]
//
// `--config` is a project `.claude/fwd.json` (its `testChecklist` block is used) or a bare block.
// Globs resolve against `--cwd` (default: the current directory). Exits 1 when any label is
// unverified; `--out` then writes the list with those labels marked.
import { readFileSync, writeFileSync } from 'node:fs';
import { glob, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { isMain } from '../../lib/is-main.mjs';
import { checkConfig } from './schema.mjs';

// Whitespace is collapsed and trimmed; case is kept.
export const normalize = (s) => s.replace(/\s+/g, ' ').trim();

// `[[Label]]` contents. A `[[?Label]]` marker from an earlier run yields its label again, so a
// marked list can be re-verified after the copy files change.
export function extractLabels(text) {
  return [...text.matchAll(/\[\[\??([^[\]]+)\]\]/g)]
    .map((m) => normalize(m[1]))
    .filter(Boolean);
}

const ESCAPES = {
  n: '\n',
  t: '\t',
  r: '\r',
  b: '\b',
  f: '\f',
  v: '\v',
  0: '\0',
};

function unescape(raw) {
  return raw.replace(
    /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\s\S]))/g,
    (_, a, b, c, d) =>
      a || b || c
        ? String.fromCodePoint(parseInt(a ?? b ?? c, 16))
        : (ESCAPES[d] ?? d),
  );
}

// Every string literal value in a source file: single and double quoted strings, and template
// literals without substitutions. Comments are skipped. Regex literals are not understood, so a
// stray quote inside one can hide the strings after it; such a file shows labels as unverified,
// which is the safe direction.
export function extractStrings(source) {
  const out = [];
  const n = source.length;
  // Reads a quoted string starting at `i` (the quote). Returns [rawBody, indexAfter].
  const readQuoted = (i) => {
    const q = source[i];
    let j = i + 1;
    while (j < n && source[j] !== q && source[j] !== '\n')
      j += source[j] === '\\' ? 2 : 1;
    return [source.slice(i + 1, j), j + 1];
  };
  // Reads a template literal starting at `i` (the backtick). Returns [rawBody | null, indexAfter];
  // null when it has a substitution.
  const readTemplate = (i) => {
    let j = i + 1;
    let hasExpr = false;
    while (j < n && source[j] !== '`') {
      if (source[j] === '\\') j += 2;
      else if (source[j] === '$' && source[j + 1] === '{') {
        hasExpr = true;
        j = skipExpr(j + 2);
      } else j += 1;
    }
    return [hasExpr ? null : source.slice(i + 1, j), j + 1];
  };
  const skipExpr = (start) => {
    let depth = 1;
    let j = start;
    while (j < n && depth > 0) {
      const c = source[j];
      if (c === '{') depth += 1;
      else if (c === '}') depth -= 1;
      else if (c === "'" || c === '"') {
        j = readQuoted(j)[1];
        continue;
      } else if (c === '`') {
        j = readTemplate(j)[1];
        continue;
      }
      j += 1;
    }
    return j;
  };
  let i = 0;
  while (i < n) {
    const c = source[i];
    if (c === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i += 1;
    } else if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
    } else if (c === "'" || c === '"') {
      const [body, next] = readQuoted(i);
      out.push(unescape(body));
      i = next;
    } else if (c === '`') {
      const [body, next] = readTemplate(i);
      if (body !== null) out.push(unescape(body));
      i = next;
    } else i += 1;
  }
  return out;
}

export async function loadCopyStrings(globs, cwd) {
  const files = new Set();
  for (const pattern of globs)
    for await (const f of glob(pattern, { cwd })) files.add(f);
  const strings = new Set();
  for (const f of [...files].sort())
    for (const s of extractStrings(await readFile(join(cwd, f), 'utf8')))
      if (normalize(s)) strings.add(normalize(s));
  return strings;
}

// Every text field that can carry a label, with the id it is reported under. The "Before you
// start" lines report under the id `before`.
function* textFields(list) {
  for (const [i, line] of (list.before?.items ?? []).entries())
    yield {
      itemId: 'before',
      get: () => line,
      set: (v) => (list.before.items[i] = v),
    };
  for (const s of list.sections)
    for (const it of s.items) {
      yield { itemId: it.id, get: () => it.title, set: (v) => (it.title = v) };
      for (const [i] of it.steps.entries())
        yield {
          itemId: it.id,
          get: () => it.steps[i],
          set: (v) => (it.steps[i] = v),
        };
      yield { itemId: it.id, get: () => it.see, set: (v) => (it.see = v) };
    }
}

export function verifyLabels(list, copy) {
  const verified = new Set();
  const unverified = [];
  const seen = new Set();
  for (const f of textFields(list))
    for (const label of extractLabels(f.get())) {
      if (copy.has(label)) verified.add(label);
      else if (!seen.has(`${f.itemId}\0${label}`)) {
        seen.add(`${f.itemId}\0${label}`);
        unverified.push({ label, itemId: f.itemId });
      }
    }
  return { verified: [...verified], unverified };
}

// A copy of the list with each unverified `[[X]]` rewritten to `[[?X]]`; the input is not changed.
export function markUnverified(list, unverified) {
  const marked = structuredClone(list);
  const bad = new Set(unverified.map((u) => `${u.itemId}\0${u.label}`));
  for (const f of textFields(marked))
    f.set(
      f
        .get()
        .replace(/\[\[([^[\]?][^[\]]*)\]\]/g, (whole, inner) =>
          bad.has(`${f.itemId}\0${normalize(inner)}`) ? `[[?${inner}]]` : whole,
        ),
    );
  return marked;
}

export async function runCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      list: { type: 'string' },
      config: { type: 'string' },
      cwd: { type: 'string' },
      out: { type: 'string' },
    },
  });
  if (!values.list || !values.config) {
    console.error(
      'usage: node labels.mjs --list list.json --config fwd.json [--cwd dir] [--out marked.json]',
    );
    return 2;
  }
  const raw = JSON.parse(readFileSync(values.config, 'utf8'));
  const cfg = raw.testChecklist ?? raw;
  const cfgErrors = checkConfig(cfg);
  if (cfgErrors.length) {
    for (const e of cfgErrors) console.log(`error: ${e}`);
    return 1;
  }
  const list = JSON.parse(readFileSync(values.list, 'utf8'));
  const copy = await loadCopyStrings(
    cfg.copyGlobs,
    values.cwd ?? process.cwd(),
  );
  const { verified, unverified } = verifyLabels(list, copy);
  if (unverified.length === 0) {
    console.log(`ok: ${verified.length} labels verified`);
    return 0;
  }
  console.log(
    'unverified labels (fix the label, or add its source to copyGlobs):',
  );
  for (const u of unverified) console.log(`  [[${u.label}]]  in ${u.itemId}`);
  if (values.out)
    writeFileSync(
      values.out,
      `${JSON.stringify(markUnverified(list, unverified), null, 2)}\n`,
    );
  return 1;
}

if (isMain(import.meta.url))
  process.exitCode = await runCli(process.argv.slice(2));
