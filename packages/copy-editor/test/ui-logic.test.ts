import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { CopyString } from '../src/core/types.ts';
import { STRING_KEYS, type CopyEditorStrings } from '../src/client/strings.ts';
import {
  CONTROL_NAMES,
  checkDraft,
  controlName,
  draftAction,
  errorMessage,
  hitTest,
  initialUi,
  isTouchPress,
  safeUrl,
  uiReducer,
  walk,
  type ControlId,
  type UiState,
} from '../src/client/ui/logic.ts';
import { createInertGuard, type InertNode } from '../src/client/ui/inert.ts';
import { OverlayBoundary } from '../src/client/ui/boundary.ts';
import { EXEMPT_ATTR } from '../src/client/dom.ts';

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
  discardAsk: 'Discard?',
  keepEditing: 'Keep',
  discard: 'Discard',
  clearAsk: 'Clear all?',
  loadFailed: 'Could not load',
  retry: 'Retry',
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

test('static check: ui source has no literal JSX text or accessible names', () => {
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

test('safeUrl allows only a GitHub pull request link over https', () => {
  const pr = 'https://github.com/acme/site/pull/12';
  assert.equal(safeUrl(pr), pr);
  assert.equal(safeUrl(`${pr}/`), `${pr}/`);
  for (const bad of [
    'javascript:alert(1)',
    'http://github.com/acme/site/pull/12',
    'https://example.test/acme/site/pull/12',
    'https://github.com@evil.test/acme/site/pull/12',
    'https://user:pw@github.com/acme/site/pull/12',
    'https://github.com:8443/acme/site/pull/12',
    'https://github.com.evil.test/acme/site/pull/12',
    'https://evil.test/github.com/acme/site/pull/12',
    'https://github.com/acme/site/issues/12',
    'https://github.com/acme/site/pull/x',
    'https://github.com/acme/site/pull/12/files/../../../x',
    'not a url',
  ]) {
    assert.equal(safeUrl(bad), null, bad);
  }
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

test('a repeated target action returns the same state object', () => {
  const s = uiReducer(initialUi, { type: 'target', id: 2, touch: false });
  assert.equal(uiReducer(s, { type: 'target', id: 2, touch: false }), s);
  assert.notEqual(uiReducer(s, { type: 'target', id: 2, touch: true }), s);
  assert.notEqual(uiReducer(s, { type: 'target', id: 3, touch: false }), s);
});

test('a draft equal to the original never queues a no-op edit', () => {
  assert.equal(draftAction('a', undefined, 'a'), 'none');
  assert.equal(draftAction('a', 'b', 'a'), 'remove');
  assert.equal(draftAction('a', undefined, 'b'), 'save');
  assert.equal(draftAction('a', 'b', 'b'), 'none');
  assert.equal(draftAction('a', 'b', 'c'), 'save');
});

test('the last pointer type decides touch, with the media query as the default', () => {
  assert.equal(isTouchPress('touch', false), true);
  assert.equal(isTouchPress('mouse', true), false);
  assert.equal(isTouchPress('pen', true), false);
  assert.equal(isTouchPress(undefined, true), true);
  assert.equal(isTouchPress(undefined, false), false);
  assert.equal(isTouchPress('', true), true);
});

function node(tag: string, attrs: string[] = [], kids: FakeNode[] = []) {
  const set = new Set(attrs);
  const n: FakeNode = {
    tagName: tag,
    isConnected: true,
    children: kids,
    attrs: set,
    hasAttribute: (a) => set.has(a),
    setAttribute: (a) => void set.add(a),
    removeAttribute: (a) => void set.delete(a),
  };
  return n;
}
type FakeNode = InertNode & { attrs: Set<string>; children: FakeNode[] };

test('the inert guard walks into branches holding exempt nodes and leaves host inert alone', () => {
  const exempt = node('DIV', [EXEMPT_ATTR]);
  const sibling = node('P');
  const nested = node('SECTION', [], [node('A'), exempt]);
  const hostInert = node('ASIDE', ['inert']);
  const plain = node('MAIN');
  const script = node('SCRIPT');
  const root = node('BODY', [], [nested, hostInert, plain, script]);
  nested.children.push(sibling);
  const guard = createInertGuard(root);
  guard.apply();
  guard.apply();
  assert.equal(nested.attrs.has('inert'), false);
  assert.equal(exempt.attrs.has('inert'), false);
  assert.equal(nested.children[0]!.attrs.has('inert'), true);
  assert.equal(sibling.attrs.has('inert'), true);
  assert.equal(plain.attrs.has('inert'), true);
  assert.equal(script.attrs.has('inert'), false);
  // A node added later is marked on the next apply; a removed one is forgotten.
  const late = node('DIV');
  root.children.push(late);
  plain.isConnected = false;
  guard.apply();
  assert.equal(late.attrs.has('inert'), true);
  guard.release();
  assert.equal(late.attrs.has('inert'), false);
  assert.equal(sibling.attrs.has('inert'), false);
  assert.equal(hostInert.attrs.has('inert'), true, 'the host mark survives');
});

test('a dirty draft is never dropped silently: the request asks, a second one keeps', () => {
  let s: UiState = uiReducer(initialUi, { type: 'start' });
  s = uiReducer(s, { type: 'open', key: 'k', id: null });
  // Clean: a request closes.
  assert.equal(uiReducer(s, { type: 'requestClose' }).editing, null);
  s = uiReducer(s, { type: 'dirty', dirty: true });
  assert.equal(uiReducer(s, { type: 'dirty', dirty: true }), s);
  const asked = uiReducer(s, { type: 'requestClose' });
  assert.equal(asked.editing?.confirm, true);
  // Esc while asked keeps editing; the scrim and Cancel go the same way.
  assert.equal(uiReducer(asked, { type: 'escape' }).editing?.confirm, false);
  assert.equal(uiReducer(asked, { type: 'keep' }).editing?.confirm, false);
  // Esc on a dirty editor asks first; nothing closes it but Discard.
  assert.equal(uiReducer(s, { type: 'escape' }).editing?.confirm, true);
  assert.equal(uiReducer(asked, { type: 'closeEditor' }).editing, null);
  // Opening another row starts clean.
  assert.equal(
    uiReducer(asked, { type: 'open', key: 'z', id: null }).editing?.dirty,
    false,
  );
});

test('a throwing overlay lands in the boundary and the fallback renders', () => {
  const failed = OverlayBoundary.getDerivedStateFromError();
  assert.deepEqual(failed, { failed: true });
  const props = {
    fallback: 'fallback',
    onError: () => undefined,
    children: 'overlay',
  };
  const b = new OverlayBoundary(props);
  assert.equal(b.render(), 'overlay');
  b.state = failed;
  assert.equal(b.render(), 'fallback');
  const seen: unknown[] = [];
  const c = new OverlayBoundary({ ...props, onError: (e) => seen.push(e) });
  c.componentDidCatch(new Error('boom'));
  assert.equal(seen.length, 1);
});
