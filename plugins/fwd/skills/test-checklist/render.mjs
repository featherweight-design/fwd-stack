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
import vm from 'node:vm';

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

// Every string in the list, keys included, is checked for an unverified `[[?` marker, so no field
// needs a hand-kept entry. Works on any shape, so it also runs on a list that fails the schema.
const MARK = '[[?';
function strayMarkers(value, path = 'list', out = []) {
  if (typeof value === 'string') {
    if (value.includes(MARK))
      out.push(`${path} has an unverified label (a ${MARK} marker)`);
  } else if (Array.isArray(value))
    value.forEach((v, i) => strayMarkers(v, `${path}[${i}]`, out));
  else if (value && typeof value === 'object')
    for (const [k, v] of Object.entries(value)) {
      if (k.includes(MARK))
        out.push(
          `a key under ${path} has an unverified label (a ${MARK} marker)`,
        );
      strayMarkers(v, `${path}.${k}`, out);
    }
  return out;
}

// An inlined source may use plain `export const|function|class|let|var`, which the page strips.
// Any other export form (`export { a }`, `export default`) or an import would survive stripping
// as something else or fail in the browser, so it is refused by name.
function checkSource(name, src) {
  if (
    /^import\b/m.test(src) ||
    /^export\s+(?!(async\s+)?function\b|const\b|let\b|var\b|class\b)/m.test(src)
  )
    throw new Error(
      `${name} has a top-level import or export the page cannot run`,
    );
}

// The title for the browser tab only: whitespace collapsed, 60 characters at most.
function tabTitle(title) {
  const t = String(title).replace(/\s+/g, ' ').trim();
  const chars = Array.from(t);
  return chars.length > 60 ? `${chars.slice(0, 59).join('')}\u2026` : t;
}

// The page script: logic (no imports, `export ` removed), the extras, then the core. It is
// syntax-checked as a whole, so a broken inlined file fails here and not in a tester's browser.
export function scriptOf(opts = {}) {
  const parts = [
    ['logic', opts.logic ?? read('logic.mjs')],
    ['extras', opts.extras ?? read('template/extras.js')],
    ['app', opts.app ?? read('template/app.js')],
  ];
  for (const [name, src] of parts) checkSource(name, src);
  const script = parts.map(([, src]) => stripExport(src)).join('\n');
  try {
    new vm.Script(script);
  } catch (e) {
    throw new Error(`the page script does not parse: ${e.message}`);
  }
  return script;
}

const MARKERS = ['TITLE', 'CSS', 'LIST_JSON', 'SCRIPT'];

export function renderPage(list, opts = {}) {
  const problems = [
    ...validateList(list).errors.filter((e) => !e.includes('unverified label')),
    ...strayMarkers(list),
  ];
  if (problems.length)
    throw new Error(
      `cannot render the page:\n${problems.map((p) => `- ${p}`).join('\n')}`,
    );
  const template = opts.template ?? read('template/page.html');
  for (const m of MARKERS)
    if (!template.includes(`/*${m}*/`))
      throw new Error(`the page template has no /*${m}*/ placeholder`);
  const css = opts.css ?? read('template/page.css');
  const script = scriptOf(opts);
  for (const [name, src] of [
    ['css', css],
    ['script', script],
  ])
    if (/<\/(script|style)|<!--/i.test(src))
      throw new Error(`the page ${name} contains </script, </style or <!--`);
  const values = {
    TITLE: escapeHtml(tabTitle(list.title)),
    CSS: css,
    LIST_JSON: safeJson(list),
    SCRIPT: script,
  };
  // One pass, so inlined text is never scanned for placeholders again.
  const html = template.replace(
    /\/\*(TITLE|CSS|LIST_JSON|SCRIPT)\*\//g,
    (_, key) => values[key],
  );
  for (const m of MARKERS)
    if (html.includes(`/*${m}*/`))
      throw new Error(`the page still contains a /*${m}*/ placeholder`);
  return html;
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
