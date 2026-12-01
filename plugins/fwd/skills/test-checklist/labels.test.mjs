// node --test labels.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  extractLabels,
  extractStrings,
  loadCopyStrings,
  markUnverified,
  verifyLabels,
} from './labels.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const base = () =>
  JSON.parse(readFileSync(join(here, 'fixtures', 'list.json'), 'utf8'));
const items = (l) => l.sections.flatMap((s) => s.items);
const find = (l, id) => items(l).find((i) => i.id === id);
// The two labels the fixture list uses, as a copy set.
const copy = (...strings) => new Set(strings);

test('extracts several labels from one string', () => {
  assert.deepEqual(extractLabels('Tap [[Save]] then [[Undo last]].'), [
    'Save',
    'Undo last',
  ]);
});

test('ignores single brackets', () => {
  assert.deepEqual(extractLabels('Tap [Save] or [[Undo]]'), ['Undo']);
  assert.deepEqual(extractLabels('items[0] and [] and [[ ]]'), []);
});

test('a label that begins with ? is kept as written and reported with a reason', () => {
  assert.deepEqual(extractLabels('Tap [[?Gone]]'), ['?Gone']);
  const l = base();
  find(l, 'open-home').steps = ['Tap [[?Get started]]'];
  const { unverified } = verifyLabels(
    l,
    copy('Get started', '?Get started', 'New note'),
  );
  assert.deepEqual(unverified, [
    {
      label: '?Get started',
      itemId: 'open-home',
      scope: 'item:open-home',
      reason: 'a label may not begin with ?',
    },
  ]);
});

test('unescape guards an invalid code point and joins a line continuation', () => {
  assert.deepEqual(extractStrings(String.raw`const a = '\u{110000}x';`), [
    String.raw`\u{110000}x`,
  ]);
  assert.deepEqual(extractStrings(String.raw`const a = '\u{1F600}';`), [
    '\u{1F600}',
  ]);
  assert.deepEqual(extractStrings("const a = 'one \\\ntwo';"), ['one two']);
  assert.deepEqual(extractStrings("const a = 'one \\\r\ntwo';"), ['one two']);
});

test('loads strings from single, double and backtick literals', () => {
  const src = `const a = 'one'; const b = "two \\"q\\""; const c = \`three\`;`;
  assert.deepEqual(extractStrings(src), ['one', 'two "q"', 'three']);
});

test('skips template literals with expressions', () => {
  const src =
    'const a = `hi ${name}`; const b = `nested ${`x`} ${"y"}`; const c = "kept";';
  assert.deepEqual(extractStrings(src), ['kept']);
});

test('skips comments', () => {
  const src = `// 'line'\n/* "block" */ const a = 'real'; // don't`;
  assert.deepEqual(extractStrings(src), ['real']);
});

test('loads strings from the fixture copy files and counts a repeat once', async () => {
  const { strings: set, files } = await loadCopyStrings(
    ['fixtures/copy/*.ts'],
    here,
  );
  assert.equal(files, 2);
  assert.ok(set.has('Get started'));
  assert.ok(set.has('New note'));
  assert.ok(set.has('Welcome to Pebble Notes'));
  assert.ok(!set.has('Saved x notes'));
  assert.equal([...set].filter((s) => s === 'Get started').length, 1);
});

test('loadCopyStrings skips directories and counts only files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'copy-'));
  mkdirSync(join(dir, 'strings.ts'));
  writeFileSync(join(dir, 'a.ts'), "export const a = 'Hello there';");
  const found = await loadCopyStrings(['*.ts'], dir);
  assert.equal(found.files, 1);
  assert.ok(found.strings.has('Hello there'));
  const none = await loadCopyStrings(['*.md'], dir);
  assert.equal(none.files, 0);
  assert.equal(none.strings.size, 0);
});

test('verifies an exact label', () => {
  const { verified, unverified } = verifyLabels(
    base(),
    copy('Get started', 'New note'),
  );
  assert.deepEqual(unverified, []);
  assert.deepEqual(verified.sort(), ['Get started', 'New note']);
});

test('is case sensitive', () => {
  const { unverified } = verifyLabels(base(), copy('get started', 'New note'));
  assert.deepEqual(unverified, [
    { label: 'Get started', itemId: 'open-home', scope: 'item:open-home' },
  ]);
});

test('collapses whitespace', () => {
  const l = base();
  find(l, 'write-note').steps = ['Tap [[New \n  note]]'];
  const { unverified } = verifyLabels(l, copy('Get started', 'New note'));
  assert.deepEqual(unverified, []);
});

test('reports the item id of an unverified label', () => {
  const l = base();
  find(l, 'open-settings').see = 'The [[Ghost button]] is shown';
  l.before.items = ['Find [[Missing]]'];
  const { unverified } = verifyLabels(l, copy('Get started', 'New note'));
  assert.deepEqual(unverified, [
    { label: 'Missing', itemId: 'before', scope: 'before' },
    {
      label: 'Ghost button',
      itemId: 'open-settings',
      scope: 'item:open-settings',
    },
  ]);
});

test('markUnverified prefixes with a question mark', () => {
  const l = base();
  const before = JSON.stringify(l);
  const marked = markUnverified(l, [
    { label: 'New note', itemId: 'write-note' },
  ]);
  assert.deepEqual(find(marked, 'write-note').steps, [
    'Open the notes list',
    'Tap [[?New note]] and type a line',
  ]);
  assert.deepEqual(find(marked, 'open-home').steps, [
    'Open the home page',
    'Tap [[Get started]]',
  ]);
  assert.equal(JSON.stringify(l), before);
  // A marked list stays unverified until the label is fixed, and never double-marks.
  const again = markUnverified(marked, [
    { label: 'New note', itemId: 'write-note' },
  ]);
  assert.deepEqual(again, marked);
});

test('a before line and an item whose id is before are kept apart', () => {
  const l = base();
  l.before.items = ['Find [[Missing]]'];
  find(l, 'open-settings').id = 'before';
  find(l, 'before').see = 'Shows [[Missing]]';
  const { unverified } = verifyLabels(l, copy('Get started', 'New note'));
  assert.deepEqual(
    unverified.map((u) => u.scope),
    ['before', 'item:before'],
  );
  const marked = markUnverified(l, [unverified[0]]);
  assert.equal(marked.before.items[0], 'Find [[?Missing]]');
  assert.equal(find(marked, 'before').see, 'Shows [[Missing]]');
});

test('CLI exits 1 on an unverified label and 0 when clean', () => {
  const dir = mkdtempSync(join(tmpdir(), 'labels-'));
  const cfg = join(dir, 'fwd.json');
  writeFileSync(
    cfg,
    JSON.stringify({
      environments: [
        { label: 'staging', baseUrl: 'https://staging.example.test' },
      ],
      copyGlobs: ['fixtures/copy/*.ts'],
      routes: { glob: 'src/**/page.tsx' },
    }),
  );
  const run = (list, extra = []) =>
    spawnSync(
      process.execPath,
      [
        join(here, 'labels.mjs'),
        '--list',
        list,
        '--config',
        cfg,
        '--cwd',
        here,
        ...extra,
      ],
      { encoding: 'utf8' },
    );
  const clean = run(join(here, 'fixtures', 'list.json'));
  assert.equal(clean.status, 0);
  assert.match(clean.stdout, /ok: 2 labels verified/);

  const l = base();
  find(l, 'open-settings').see = 'The [[Ghost button]] is shown';
  const bad = join(dir, 'bad.json');
  const out = join(dir, 'marked.json');
  writeFileSync(bad, JSON.stringify(l));
  const dirty = run(bad, ['--out', out]);
  assert.equal(dirty.status, 1);
  assert.match(dirty.stdout, /\[\[Ghost button\]\]\s+in open-settings/);
  assert.match(readFileSync(out, 'utf8'), /\[\[\?Ghost button\]\]/);
});

test('CLI exits 2 on an unreadable file, bad JSON and globs that match nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'labels-'));
  const cfg = (name, globs) => {
    const p = join(dir, name);
    writeFileSync(
      p,
      JSON.stringify({
        environments: [
          { label: 'staging', baseUrl: 'https://staging.example.test' },
        ],
        copyGlobs: globs,
        routes: { glob: 'src/**/page.tsx' },
      }),
    );
    return p;
  };
  const run = (list, config) =>
    spawnSync(
      process.execPath,
      [
        join(here, 'labels.mjs'),
        '--list',
        list,
        '--config',
        config,
        '--cwd',
        here,
      ],
      { encoding: 'utf8' },
    );
  const good = cfg('good.json', ['fixtures/copy/*.ts']);
  const missing = run(join(dir, 'nope.json'), good);
  assert.equal(missing.status, 2);
  assert.match(missing.stdout, /^error: /);
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, '{ not json');
  assert.equal(run(bad, good).status, 2);
  const none = run(
    join(here, 'fixtures', 'list.json'),
    cfg('none.json', ['fixtures/none/*.ts']),
  );
  assert.equal(none.status, 2);
  assert.match(
    none.stdout,
    /error: copy globs matched no files: fixtures\/none\/\*\.ts/,
  );
});
