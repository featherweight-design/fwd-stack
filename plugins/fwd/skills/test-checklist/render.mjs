// Renders a checked test-checklist list into one self-contained HTML page.
//
//   node render.mjs --list list.json --out page.html
//
// Refuses (exit 1) a list that fails the schema or the quality gate's list checks, or that still
// has an unverified `[[?` label marker anywhere. Nothing here publishes.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { isMain } from '../../lib/is-main.mjs';
import { validateList } from './validate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const read = (name) => readFileSync(join(here, name), 'utf8');
const stripExport = (src) => src.replace(/^export /gm, '');

// JSON that is safe inside <script type="application/json">: `<`, `>`, `&` and the line
// separators become unicode escapes, so no `</script>` or `<!--` can appear and it still parses.
export function safeJson(value) {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

const escapeHtml = (s) =>
  String(s).replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c],
  );

// Markers in text validateList does not read (item text it does).
function strayMarkers(list) {
  const spots = [
    ['title', list.title],
    ['before title', list.before.title],
  ];
  (list.before.items ?? []).forEach((t, i) =>
    spots.push([`before item ${i + 1}`, t]),
  );
  for (const s of list.sections) {
    spots.push(
      [`section ${s.id} title`, s.title],
      [`section ${s.id} note`, s.note],
    );
    for (const it of s.items)
      for (const [env, path] of Object.entries(it.where))
        spots.push([`item ${it.id} where.${env}`, path]);
  }
  return spots
    .filter(([, t]) => typeof t === 'string' && t.includes('[[?'))
    .map(([at]) => `${at} has an unverified label (a [[? marker)`);
}

// The page script: logic (no imports, `export ` removed), the extras, then the core.
export function scriptOf(opts = {}) {
  return [
    stripExport(opts.logic ?? read('logic.mjs')),
    stripExport(opts.extras ?? read('template/extras.js')),
    stripExport(opts.app ?? read('template/app.js')),
  ].join('\n');
}

export function renderPage(list, opts = {}) {
  const problems = validateList(list).errors;
  if (problems.length === 0) problems.push(...strayMarkers(list));
  if (problems.length)
    throw new Error(
      `cannot render the page:\n${problems.map((p) => `- ${p}`).join('\n')}`,
    );
  const css = opts.css ?? read('template/page.css');
  const script = scriptOf(opts);
  for (const [name, src] of [
    ['css', css],
    ['script', script],
  ])
    if (/<\/(script|style)|<!--/i.test(src))
      throw new Error(`the page ${name} contains </script, </style or <!--`);
  const values = {
    TITLE: escapeHtml(list.title),
    CSS: css,
    LIST_JSON: safeJson(list),
    SCRIPT: script,
  };
  // The three script placeholders collapse to one script body; a single pass means inlined
  // text is never scanned for placeholders again.
  const template = (opts.template ?? read('template/page.html')).replace(
    /\/\*LOGIC\*\/\s*\/\*EXTRAS\*\/\s*\/\*APP\*\//,
    '/*SCRIPT*/',
  );
  return template.replace(
    /\/\*(TITLE|CSS|LIST_JSON|SCRIPT)\*\//g,
    (_, key) => values[key],
  );
}

export function runCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { list: { type: 'string' }, out: { type: 'string' } },
  });
  if (!values.list || !values.out) {
    console.error('usage: node render.mjs --list list.json --out page.html');
    return 2;
  }
  try {
    const html = renderPage(JSON.parse(readFileSync(values.list, 'utf8')));
    writeFileSync(values.out, html);
    console.log(`wrote ${values.out} (${html.length} bytes)`);
    return 0;
  } catch (e) {
    console.error(`render: ${e.message}`);
    return 1;
  }
}

if (isMain(import.meta.url)) process.exitCode = runCli(process.argv.slice(2));
