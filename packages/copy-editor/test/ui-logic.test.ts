import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { CopyString } from '../src/core/types.ts';
import { STRING_KEYS, type CopyEditorStrings } from '../src/client/strings.ts';
import {
  CONTROL_NAMES,
  checkDraft,
  controlName,
  errorMessage,
  hitTest,
  initialUi,
  safeUrl,
  uiReducer,
  walk,
  type ControlId,
  type UiState,
} from '../src/client/ui/logic.ts';

// Invented strings; the type makes this fail to compile when a key is added without a value.
const strings: CopyEditorStrings = {
  edit: 'Edit text',
  save: 'Save',
  cancel: 'Cancel',
  submit: 'Submit',
  stale: 'Changed since {key}',
  rateLimited: 'Wait {n}',
  readOnly: 'Read only',
  waiting: 'Waiting',
  opened: 'Opened',
  failed: 'Failed',
  trayTitle: 'Pending ({n})',
  empty: 'Nothing',
  editing: 'Editing',
  hint: 'Pick a line',
  done: 'Done',
  close: 'Close',
  remove: 'Remove',
  clear: 'Clear',
  current: 'Current',
  draft: 'New',
  submitting: 'Sending',
  notReady: 'Not ready',
  unsaved: 'Not saved',
  sendAnyway: 'Send anyway',
  rejected: 'Refused',
  timeout: 'Timed out',
  missing: 'Missing',
  extra: 'Unknown',
};

const row = (fills: string[]): CopyString => ({
  key: 'a.b',
  file: 'a.ts',
  text: 'x',
  fills,
  context: '',
  readOnly: false,
});

test('every string key has a value and keys are unique', () => {
  assert.equal(new Set(STRING_KEYS).size, STRING_KEYS.length);
  for (const k of STRING_KEYS) assert.ok(strings[k].length > 0, k);
  assert.deepEqual(Object.keys(strings).sort(), [...STRING_KEYS].sort());
});

test('every visible string comes from props', () => {
  const dir = new URL('../src/client/ui/', import.meta.url);
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.tsx'))) {
    const src = readFileSync(new URL(f, dir), 'utf8');
    // JSX text: a tag close, then letters, then the next tag open.
    const text = [
      ...src.matchAll(/<\/?[A-Za-z][^<>{}]*>\s*([A-Za-z][^<>{}=;(]*)</g),
    ];
    assert.deepEqual(
      text.map((m) => m[1]),
      [],
      `${f} has literal JSX text`,
    );
    const attr = [
      ...src.matchAll(/\b(aria-label|title|placeholder|alt)="[^"]+"/g),
    ];
    assert.deepEqual(
      attr.map((m) => m[0]),
      [],
      `${f} has a literal accessible name`,
    );
  }
});

test('every control has an accessible name from the strings', () => {
  const ids = Object.keys(CONTROL_NAMES) as ControlId[];
  assert.ok(ids.length > 0);
  for (const id of ids) {
    assert.ok(STRING_KEYS.includes(CONTROL_NAMES[id]), id);
    assert.ok(controlName(strings, id, { n: '2' }).trim().length > 0, id);
  }
  assert.equal(controlName(strings, 'tray', { n: '2' }), 'Pending (2)');
});

test('checkDraft flags a missing and an added placeholder, order free', () => {
  assert.deepEqual(checkDraft(row(['a', 'b']), '{b} then {a}').ok, true);
  const lost = checkDraft(row(['a']), 'none');
  assert.deepEqual(lost.missing, ['a']);
  const added = checkDraft(row(['a']), '{a} {z}');
  assert.deepEqual(added.extra, ['z']);
  assert.equal(added.ok, false);
});

test('errorMessage maps each error kind to a string and fills tokens', () => {
  assert.equal(
    errorMessage({ kind: 'stale', status: 409, key: 'k' }, strings),
    'Changed since k',
  );
  assert.equal(
    errorMessage(
      { kind: 'rate-limited', status: 429, retryAfter: 30 },
      strings,
    ),
    'Wait 30',
  );
  assert.equal(
    errorMessage({ kind: 'not-ready', status: 0 }, strings),
    'Not ready',
  );
  assert.equal(
    errorMessage({ kind: 'unsaved', status: 0 }, strings),
    'Not saved',
  );
  assert.equal(
    errorMessage({ kind: 'rejected', status: 422 }, strings),
    'Refused',
  );
  assert.equal(errorMessage({ kind: 'network', status: 0 }, strings), 'Failed');
});

test('safeUrl allows https only', () => {
  assert.equal(
    safeUrl('https://example.test/pr/1'),
    'https://example.test/pr/1',
  );
  assert.equal(safeUrl('javascript:alert(1)'), null);
  assert.equal(safeUrl('http://example.test'), null);
  assert.equal(safeUrl(undefined), null);
});

test('hitTest picks the smallest box and walk follows reading order', () => {
  const items = [
    { id: 1, box: { x: 0, y: 0, w: 200, h: 200 } },
    { id: 2, box: { x: 10, y: 10, w: 20, h: 20 } },
    { id: 3, box: { x: 300, y: 0, w: 20, h: 20 } },
  ];
  assert.equal(hitTest(items, 15, 15)?.id, 2);
  assert.equal(hitTest(items, 100, 100)?.id, 1);
  assert.equal(hitTest(items, 250, 250), null);
  assert.equal(walk(items, null, 1), 1);
  // Reading order is 1, 3, 2 (top first, then left to right).
  assert.equal(walk(items, 3, 1), 2);
  assert.equal(walk(items, 2, 1), 1);
  assert.equal(walk(items, 1, -1), 2);
  assert.equal(walk([], null, 1), null);
});

test('escape lets go of the editor, then the tray, then the target, then the mode', () => {
  let s: UiState = uiReducer(initialUi, { type: 'start' });
  assert.equal(s.on && s.loaded, true);
  s = uiReducer(s, { type: 'target', id: 4, touch: false });
  s = uiReducer(s, { type: 'tray', open: true });
  s = uiReducer(s, { type: 'open', key: 'k', id: 4 });
  s = uiReducer(s, { type: 'escape' });
  assert.equal(s.editing, null);
  assert.equal(s.tray, true);
  s = uiReducer(s, { type: 'escape' });
  assert.equal(s.tray, false);
  assert.equal(s.target, 4);
  s = uiReducer(s, { type: 'escape' });
  assert.equal(s.target, null);
  assert.equal(s.on, true);
  s = uiReducer(s, { type: 'escape' });
  assert.equal(s.on, false);
  assert.equal(s.loaded, true);
});

test('stop closes everything and escape does nothing while off', () => {
  let s = uiReducer(initialUi, { type: 'start' });
  s = uiReducer(s, { type: 'open', key: 'k', id: null });
  s = uiReducer(s, { type: 'stop' });
  assert.equal(s.editing, null);
  assert.equal(s.on, false);
  assert.equal(uiReducer(s, { type: 'escape' }), s);
});
