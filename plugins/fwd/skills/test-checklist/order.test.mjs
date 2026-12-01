// node --test order.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mergeIds, orderItems } from './order.mjs';

const it = (id, requires = [], extra = {}) => ({ id, requires, ...extra });
const ids = (items) => items.map((i) => i.id);
const list = (...items) => ({
  title: 'T',
  before: { title: 'B', items: [] },
  sections: [{ id: 's', title: 'S', defaultEnv: 'staging', items }],
});
const idsOf = (l) => l.sections.flatMap((s) => s.items).map((i) => i.id);

test('keeps journey order when there are no requires', () => {
  assert.deepEqual(ids(orderItems([it('c'), it('a'), it('b')])), [
    'c',
    'a',
    'b',
  ]);
});

test('moves a required item before its dependant', () => {
  assert.deepEqual(ids(orderItems([it('a', ['c']), it('b'), it('c')])), [
    'c',
    'a',
    'b',
  ]);
});

test('is stable for items that need no move', () => {
  const input = [it('a'), it('b', ['a']), it('c', ['a']), it('d', ['b'])];
  assert.deepEqual(ids(orderItems(input)), ['a', 'b', 'c', 'd']);
  assert.deepEqual(ids(orderItems(orderItems(input))), ['a', 'b', 'c', 'd']);
});

test('ignores a required id that is not in the list', () => {
  assert.deepEqual(ids(orderItems([it('a', ['gone'])])), ['a']);
});

test('throws on a cycle and names it', () => {
  assert.throws(
    () => orderItems([it('a', ['b']), it('b', ['c']), it('c', ['a'])]),
    /requires cycle: a -> b -> c -> a/,
  );
  assert.throws(() => orderItems([it('a', ['a'])]), /a -> a/);
});

test('mergeIds keeps ids when a route is added', () => {
  const previous = list(
    it('open-home', [], { key: 'GET /' }),
    it('open-notes', ['open-home'], { key: 'GET /notes' }),
  );
  const draft = list(
    it('home-page', [], { key: 'GET /' }),
    it('billing', [], { key: 'GET /billing' }),
    it('notes-page', ['home-page'], { key: 'GET /notes' }),
  );
  const { list: merged, removed } = mergeIds(previous, draft);
  assert.deepEqual(idsOf(merged), ['open-home', 'billing', 'open-notes']);
  assert.deepEqual(merged.sections[0].items[2].requires, ['open-home']);
  assert.deepEqual(removed, []);
});

test('mergeIds never reuses a removed id', () => {
  const previous = list(
    it('open-home', [], { key: 'GET /' }),
    it('open-notes', [], { key: 'GET /notes' }),
  );
  const draft = list(
    it('open-home', [], { key: 'GET /' }),
    it('open-notes', [], { key: 'GET /tasks' }),
  );
  const { list: merged } = mergeIds(previous, draft);
  assert.deepEqual(idsOf(merged), ['open-home', 'open-notes-2']);
});

test('mergeIds gives two new items with one drafted id different ids', () => {
  const { list: merged } = mergeIds(
    list(it('a', [], { key: 'k1' })),
    list(it('x', [], { key: 'k2' }), it('x', [], { key: 'k3' })),
  );
  assert.deepEqual(idsOf(merged), ['x', 'x-2']);
});

test('mergeIds reports removed items', () => {
  const previous = list(
    it('open-home', [], { key: 'GET /' }),
    it('old-page', [], { key: 'GET /old', title: 'Old page' }),
  );
  const { list: merged, removed } = mergeIds(
    previous,
    list(it('home', [], { key: 'GET /' })),
  );
  assert.deepEqual(idsOf(merged), ['open-home']);
  assert.deepEqual(ids(removed), ['old-page']);
});

test('mergeIds with no previous list returns the draft unchanged', () => {
  const draft = list(it('a', [], { key: 'k' }));
  const { list: merged, removed } = mergeIds(null, draft);
  assert.deepEqual(merged, draft);
  assert.deepEqual(removed, []);
});
