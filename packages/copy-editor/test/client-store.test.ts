import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CopyString } from '../src/core/types.ts';
import {
  createEditStore,
  parseStored,
  type StorageEvents,
  type StorageLike,
} from '../src/client/store.ts';

const KEY = 'test-app:copy-edits:v1';
const memoryStorage = (): StorageLike & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
};
const row = (key: string, text: string, readOnly = false): CopyString => ({
  key,
  file: 'a.ts',
  text,
  fills: [],
  context: '',
  readOnly,
});

test('store persists across reload', () => {
  const storage = memoryStorage();
  createEditStore(KEY, { storage, events: null }).set('a', 'new', 'old');
  const again = createEditStore(KEY, { storage, events: null });
  assert.deepEqual(again.get(), { a: 'new' });
  assert.deepEqual(again.entries(), [{ key: 'a', from: 'old', to: 'new' }]);
});

test('store falls back to memory when storage throws', () => {
  const boom = () => {
    throw new Error('denied');
  };
  const storage: StorageLike = {
    getItem: boom,
    setItem: boom,
    removeItem: boom,
  };
  const store = createEditStore(KEY, { storage, events: null });
  store.set('a', 'x', 'y');
  assert.deepEqual(store.get(), { a: 'x' });
  store.clear();
  assert.deepEqual(store.get(), {});
  const none = createEditStore(KEY, { storage: null, events: null });
  none.set('a', 'x', 'y');
  assert.deepEqual(none.get(), { a: 'x' });
});

test('store notifies subscribers and stops after unsubscribe', () => {
  const store = createEditStore(KEY, { storage: null, events: null });
  let n = 0;
  const off = store.subscribe(() => n++);
  store.set('a', 'x', 'y');
  assert.equal(n, 1);
  off();
  store.set('a', 'z', 'y');
  assert.equal(n, 1);
});

test('store keeps leading and trailing spaces, empty strings and unicode', () => {
  const storage = memoryStorage();
  const store = createEditStore(KEY, { storage, events: null });
  store.set('a', '  padded  ', 'x');
  store.set('b', '', 'x');
  store.set('c', 'é', 'x');
  assert.deepEqual(createEditStore(KEY, { storage, events: null }).get(), {
    a: '  padded  ',
    b: '',
    c: 'é',
  });
});

test('setting back to the original removes the edit', () => {
  const store = createEditStore(KEY, { storage: null, events: null });
  store.set('a', 'x', 'y');
  store.set('a', 'y', 'y');
  assert.deepEqual(store.get(), {});
});

test('store survives a concurrent edit in another tab', () => {
  const storage = memoryStorage();
  let fire: (e: { key: string | null }) => void = () => undefined;
  const events: StorageEvents = {
    addEventListener: (_t, fn) => void (fire = fn),
    removeEventListener: () => undefined,
  };
  const store = createEditStore(KEY, { storage, events });
  let n = 0;
  store.subscribe(() => n++);
  storage.setItem(
    KEY,
    JSON.stringify({ v: 1, edits: { z: { from: 'a', to: 'b' } } }),
  );
  fire({ key: 'other-key' });
  assert.equal(n, 0);
  fire({ key: KEY });
  assert.deepEqual(store.get(), { z: 'b' });
  assert.equal(n, 1);
});

test('stale pending edit is dropped when the row text changed', () => {
  const store = createEditStore(KEY, { storage: null, events: null });
  store.set('same', 'n1', 'old');
  store.set('moved', 'n2', 'old');
  store.set('gone', 'n3', 'old');
  store.set('locked', 'n4', 'old');
  const dropped = store.reconcile([
    row('same', 'old'),
    row('moved', 'changed upstream'),
    row('locked', 'old', true),
  ]);
  assert.deepEqual(dropped.sort(), ['gone', 'locked', 'moved']);
  assert.deepEqual(store.get(), { same: 'n1' });
});

test('stored data with a different version or bad shape is ignored', () => {
  assert.equal(parseStored('{"v":2,"edits":{}}').size, 0);
  assert.equal(parseStored('not json').size, 0);
  assert.equal(parseStored(null).size, 0);
  assert.deepEqual(
    [
      ...parseStored(
        '{"v":1,"edits":{"a":{"from":1,"to":"x"},"b":{"from":"p","to":"q"}}}',
      ),
    ],
    [['b', { from: 'p', to: 'q' }]],
  );
});

test('a __proto__ key round-trips as data', () => {
  const storage = memoryStorage();
  const store = createEditStore(KEY, { storage, events: null });
  store.set('__proto__', 'x', 'y');
  assert.deepEqual(Object.keys(store.get()), ['__proto__']);
  assert.equal(Object.getPrototypeOf(store.get()), Object.prototype);
  const again = createEditStore(KEY, { storage, events: null });
  assert.deepEqual(again.entries(), [{ key: '__proto__', from: 'y', to: 'x' }]);
});

test('another tab write does not discard an edit that failed to save', () => {
  const map = new Map<string, string>();
  const storage: StorageLike = {
    getItem: (k) => map.get(k) ?? null,
    setItem: () => {
      throw new Error('quota');
    },
    removeItem: (k) => void map.delete(k),
  };
  let fire: (e: { key: string | null }) => void = () => undefined;
  const events: StorageEvents = {
    addEventListener: (_t, fn) => void (fire = fn),
    removeEventListener: () => undefined,
  };
  const store = createEditStore(KEY, { storage, events });
  store.subscribe(() => undefined);
  store.set('mine', 'a', 'o');
  map.set(
    KEY,
    JSON.stringify({ v: 1, edits: { theirs: { from: 'p', to: 'q' } } }),
  );
  fire({ key: KEY });
  assert.deepEqual(store.get(), { theirs: 'q', mine: 'a' });
  fire({ key: null });
  assert.deepEqual(store.get(), { theirs: 'q', mine: 'a' });
});

test('first subscribe re-reads what another tab saved meanwhile', () => {
  const storage = memoryStorage();
  const store = createEditStore(KEY, { storage, events: null });
  storage.setItem(
    KEY,
    JSON.stringify({ v: 1, edits: { z: { from: 'a', to: 'b' } } }),
  );
  store.subscribe(() => undefined);
  assert.deepEqual(store.get(), { z: 'b' });
});
