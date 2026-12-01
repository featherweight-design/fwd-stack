// node --test render.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderPage } from './render.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const base = () =>
  JSON.parse(readFileSync(join(here, 'fixtures', 'list.json'), 'utf8'));
const first = (l) => l.sections[0].items[0];
const listOf = (html) =>
  html.match(
    /<script type="application\/json" id="list">([\s\S]*?)<\/script>/,
  )[1];

test('refuses a list with an unverified label', () => {
  const l = base();
  first(l).steps[0] = 'Tap [[?Missing]]';
  assert.throws(() => renderPage(l), /unverified label/);
});
test('refuses an unverified marker outside item text', () => {
  const l = base();
  l.sections[0].note = 'See [[?Missing]]';
  assert.throws(() => renderPage(l), /section start note has an unverified/);
});
test('refuses a list that fails checkList', () => {
  assert.throws(() => renderPage({}), /title is required/);
});
test('escapes </script> in item text', () => {
  const l = base();
  first(l).title = '</script><b>x</b> <!-- a & b';
  const html = renderPage(l);
  assert.equal(html.split('</script').length - 1, 2);
  assert.ok(!html.includes('<!-- a'));
  assert.ok(html.includes('<title>Pebble Notes checklist</title>'));
});
test('inlined JSON round-trips to the input list', () => {
  const l = base();
  first(l).see = 'line\u2028sep & <tags> "quotes"';
  assert.deepEqual(JSON.parse(listOf(renderPage(l))), l);
});
test('output has no external script or stylesheet URL', () => {
  const html = renderPage(base());
  assert.ok(!/<link\b|<script[^>]*\ssrc=|@import|url\(/i.test(html));
});
test('output has the dark mode guards', () => {
  const html = renderPage(base());
  assert.ok(html.includes('@media (prefers-color-scheme: dark)'));
  assert.ok(html.includes(':root:not([data-theme="light"])'));
  assert.ok(html.includes(':root[data-theme="dark"]'));
});
test('output has a body background and 16px gutter', () => {
  const html = renderPage(base());
  assert.match(html, /body\s*{[^}]*background:/);
  assert.match(html, /--gutter:\s*16px/);
  assert.match(html, /padding:\s*0 var\(--gutter\)/);
});
test('output has prefers-reduced-motion', () => {
  assert.ok(renderPage(base()).includes('prefers-reduced-motion: reduce'));
});
test('output declares no capability other than db and downloads in its manifest comment', () => {
  const m = renderPage(base()).match(/capabilities: ([^.]*)\./);
  assert.deepEqual(m[1].split(', ').sort(), ['db', 'downloads']);
});
test('output is under 1 MB for a 300-item list', () => {
  const l = base();
  const proto = first(l);
  l.sections[0].items = Array.from({ length: 300 }, (_, i) => ({
    ...proto,
    id: `item-${i}`,
    requires: [],
  }));
  l.sections[0].items[0].tags = ['new-account'];
  l.sections = [l.sections[0]];
  assert.ok(renderPage(l).length < 1_000_000);
});
test('CLI exits 1 on a refused list and 0 on a clean one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'));
  const run = (l) => {
    writeFileSync(join(dir, 'l.json'), JSON.stringify(l));
    return spawnSync(
      process.execPath,
      [
        join(here, 'render.mjs'),
        '--list',
        join(dir, 'l.json'),
        '--out',
        join(dir, 'p.html'),
      ],
      { encoding: 'utf8' },
    );
  };
  const bad = base();
  first(bad).steps[0] = '[[?X]]';
  const r = run(bad);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unverified/);
  assert.equal(run(base()).status, 0);
});
