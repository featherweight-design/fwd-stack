import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { walkCopy } from '../src/walker/index.ts';

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const config = { root: `${fixtures}copy`, include: /Copy$/ };
const byKey = async () =>
  new Map((await walkCopy(config)).map((r) => [r.key, r]));

test('emits plain string leaves as editable', async () => {
  const rows = await byKey();
  const title = rows.get('home:homeCopy.title');
  assert.equal(title?.text, 'Welcome home');
  assert.equal(title?.readOnly, false);
  assert.equal(rows.get('home:homeCopy.padded')?.text, '  spaced  ');
  assert.equal(rows.get('home:homeCopy.empty')?.text, '');
  assert.equal(rows.get('home:homeCopy.nested.deep')?.readOnly, false);
  assert.equal(rows.get('home:homeCopy.steps.1')?.text, 'Second');
  assert.equal(rows.get('home:homeCopy.summary')?.readOnly, false);
  assert.equal(rows.has('home:skipped.ignored'), false);
});

test('emits literal placeholder strings with fills', async () => {
  const row = (await byKey()).get('home:homeCopy.greeting');
  assert.deepEqual(row?.fills, ['name', 'count']);
  assert.equal(row?.readOnly, false);
});

const reason = async (name: string) => {
  const row = (await byKey()).get(`home:homeCopy.${name}`);
  assert.equal(row?.readOnly, true);
  return row?.readOnlyReason;
};

test('emits arrow functions as read-only with reason', async () => {
  assert.equal(await reason('tagline'), 'function');
});

test('emits template literals with expressions as read-only', async () => {
  assert.equal(await reason('dynamic'), 'template with expressions');
});

test('emits arrays of objects as read-only', async () => {
  assert.equal(await reason('cards'), 'array of objects');
});

test('emits concatenations as read-only', async () => {
  assert.equal(await reason('joined'), 'concatenation');
});

test('marks references and spreads read-only, skips non-string leaves', async () => {
  const rows = await byKey();
  assert.equal(await reason('ref'), 'reference');
  assert.equal(await reason('member'), 'reference');
  assert.equal(rows.get('home:homeCopy.[13]')?.readOnlyReason, 'reference');
  for (const k of ['retries', 'enabled', 'nothing']) {
    assert.equal(rows.has(`home:homeCopy.${k}`), false);
  }
});

test('escapes dots so a.b and a with b never collide', async () => {
  const rows = await byKey();
  assert.equal(rows.get('home:homeCopy.dot\\.key')?.text, 'Dotted');
  assert.equal(rows.get('home:homeCopy.dot.key')?.text, 'Nested');
});

test('emits accessors as read-only keyed by name, skips array holes', async () => {
  assert.equal(await reason('computed'), 'accessor');
  const rows = await byKey();
  assert.equal(rows.get('home:homeCopy.holes.0')?.text, 'One');
  assert.equal(rows.has('home:homeCopy.holes.1'), false);
  assert.equal(rows.get('home:homeCopy.holes.2')?.text, 'Three');
});

test('produces unique keys across files', async () => {
  const rows = await walkCopy(config);
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
  assert.ok(rows.some((r) => r.file === 'account.ts'));
  const prefixed = await walkCopy({ ...config, keyPrefix: 'p/' });
  assert.ok(prefixed.every((r) => r.key.startsWith('p/')));
});

test('errors on a key collision instead of overwriting', async () => {
  await assert.rejects(
    walkCopy({ root: `${fixtures}collide`, include: /Copy$/ }),
    /Key collision/,
  );
});

test('only export const is scanned; export let and export var are ignored', async () => {
  const root = mkdtempSync(join(tmpdir(), 'walker-const-'));
  writeFileSync(
    join(root, 'a.ts'),
    [
      "export const goodCopy = { title: 'Hi' };",
      "export let letCopy = { title: 'No' };",
      "export var varCopy = { title: 'No' };",
      '',
    ].join('\n'),
  );
  const rows = await walkCopy({ root, include: /Copy$/ });
  assert.deepEqual(
    rows.map((r) => r.key),
    ['a:goodCopy.title'],
  );
});

test('is deterministic across runs', async () => {
  const a = await walkCopy(config);
  const b = await walkCopy(config);
  assert.deepEqual(a, b);
  const files = a.map((r) => r.file);
  assert.deepEqual(files, [...files].sort());
});

function importSpecs(text: string): string[] {
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g, // import and export ... from, any line breaks
    /\bimport\s*['"]([^'"]+)['"]/g, // side-effect import
    /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g, // dynamic
  ];
  return patterns.flatMap((p) => [...text.matchAll(p)].map((m) => m[1]!));
}

test('import matcher sees every import form', () => {
  const sample = [
    "import a from 'one';",
    "import 'two';",
    "const x = await import('three');",
    "export * from 'four';",
    "export {\n  a,\n  b,\n} from\n  'five';",
    "const y = require('six');",
  ].join('\n');
  assert.deepEqual(importSpecs(sample).sort(), [
    'five',
    'four',
    'one',
    'six',
    'three',
    'two',
  ]);
});

test('client and server entries never import the walker', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .map((f) => f.split('\\').join('/'))
    .filter((f) => /\.tsx?$/.test(f) && !f.startsWith('walker/'));
  assert.ok(files.length > 0);
  for (const f of files) {
    for (const s of importSpecs(readFileSync(`${src}${f}`, 'utf8'))) {
      assert.doesNotMatch(s, /walker|^typescript$/, `${f} imports ${s}`);
    }
  }
});

test('client entry never imports the walker, the server, node built-ins or typescript', () => {
  const dir = fileURLToPath(new URL('../src/client/', import.meta.url));
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(
    (f) => /\.tsx?$/.test(f),
  );
  assert.ok(files.length > 0);
  for (const f of files) {
    for (const s of importSpecs(readFileSync(`${dir}${f}`, 'utf8'))) {
      assert.doesNotMatch(
        s,
        /walker|server|^typescript$|^node:|^(fs|path|child_process)$/,
        `client/${f} imports ${s}`,
      );
    }
  }
});
