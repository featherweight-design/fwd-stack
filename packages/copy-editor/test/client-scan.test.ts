import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NodeLike } from '../src/client/dom.ts';
import { createMatcher } from '../src/client/match.ts';
import { scanDom } from '../src/client/scan.ts';
import type { CopyString } from '../src/core/types.ts';

const text = (v: string): NodeLike => ({
  nodeType: 3,
  nodeValue: v,
  childNodes: [],
});
const el = (
  name: string,
  attrs: Record<string, string> = {},
  kids: NodeLike[] = [],
): NodeLike => ({
  nodeType: 1,
  nodeValue: null,
  nodeName: name,
  childNodes: kids,
  getAttribute: (n) => attrs[n] ?? null,
  hasAttribute: (n) => n in attrs,
});
const row = (key: string, t: string, fills: string[] = []): CopyString => ({
  key,
  file: 'a.ts',
  text: t,
  fills,
  context: '',
  readOnly: false,
});
const rows = [
  row('title', 'Welcome'),
  row('greet', 'Hi {name}', ['name']),
  row('ph', 'Search'),
];

test('scan finds text nodes, fills and attributes', () => {
  const root = el('div', {}, [
    el('h1', {}, [text('Welcome')]),
    el('p', {}, [text('  Hi Ada  ')]),
    el('input', { placeholder: 'Search' }),
  ]);
  const hits = scanDom(root, rows);
  assert.deepEqual(
    hits.map((h) => [h.kind, h.row.key]),
    [
      ['text', 'title'],
      ['text', 'greet'],
      ['attr', 'ph'],
    ],
  );
  assert.deepEqual({ ...hits[1]!.values }, { name: 'Ada' });
});

test('scan skips nodes inside data-copy-editor-exempt', () => {
  const root = el('div', {}, [
    el('nav', { 'data-copy-editor-exempt': '' }, [
      el('span', {}, [text('Welcome')]),
      el('input', { placeholder: 'Search' }),
    ]),
    el('h1', {}, [text('Welcome')]),
  ]);
  assert.equal(scanDom(root, rows).length, 1);
});

test('scan ignores script and style', () => {
  const root = el('div', {}, [
    el('script', {}, [text('Welcome')]),
    el('style', {}, [text('Welcome')]),
    el('textarea', {}, [text('Welcome')]),
  ]);
  assert.deepEqual(scanDom(root, rows), []);
});

test('scan still reads attributes on script, style and textarea elements', () => {
  const root = el('div', {}, [
    el('textarea', { placeholder: 'Search' }, [text('Welcome')]),
  ]);
  assert.deepEqual(
    scanDom(root, rows).map((h) => [h.kind, h.row.key]),
    [['attr', 'ph']],
  );
});

test('scan accepts a prebuilt matcher', () => {
  const root = el('h1', {}, [text('Welcome')]);
  let calls = 0;
  const matcher = (dom: string) => {
    calls++;
    return createMatcher(rows)(dom);
  };
  assert.equal(scanDom(root, [], { matcher }).length, 1);
  assert.ok(calls > 0);
});
