import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkEdits, parseSubmission } from '../src/core/submission.ts';
import type { CopyString } from '../src/core/types.ts';

const row = (over: Partial<CopyString> = {}): CopyString => ({
  key: 'k1',
  file: 'a.ts',
  text: 'Hello',
  fills: [],
  context: 'a',
  readOnly: false,
  ...over,
});
const rows = (...list: CopyString[]) => new Map(list.map((r) => [r.key, r]));
const ok = () => [];
const body = (edits: unknown) => JSON.stringify({ edits });

test('rejects body over the size cap', () => {
  const r = parseSubmission(body([{ key: 'k1', from: 'a', to: 'b' }]), 5);
  assert.deepEqual(r, { ok: false, status: 413, reason: 'body too large' });
});

test('rejects non-JSON', () => {
  const r = parseSubmission('{nope', 100);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.status, 400);
});

test('rejects duplicate keys', () => {
  const r = parseSubmission(
    body([
      { key: 'k1', from: 'a', to: 'b' },
      { key: 'k1', from: 'a', to: 'c' },
    ]),
    1000,
  );
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.status, 400);
});

test('rejects unknown key', () => {
  const r = checkEdits([{ key: 'x', from: 'a', to: 'b' }], rows(row()), ok);
  assert.equal(!r.ok && r.status, 404);
});

test('rejects read-only row', () => {
  const ro = row({ readOnly: true, readOnlyReason: 'function' });
  const r = checkEdits([{ key: 'k1', from: 'Hello', to: 'Hi' }], rows(ro), ok);
  assert.equal(!r.ok && r.status, 422);
});

test('returns 409 when from differs from current text', () => {
  const r = checkEdits([{ key: 'k1', from: 'Old', to: 'Hi' }], rows(row()), ok);
  assert.equal(!r.ok && r.status, 409);
});

test('returns 422 with validate reasons', () => {
  const r = checkEdits(
    [{ key: 'k1', from: 'Hello', to: 'Hi' }],
    rows(row()),
    () => ['bad one', 'bad two'],
  );
  assert.deepEqual(r, {
    ok: false,
    status: 422,
    key: 'k1',
    reasons: ['bad one', 'bad two'],
  });
});

test('preserves leading and trailing spaces', () => {
  const r = parseSubmission(
    body([{ key: 'k1', from: ' a ', to: '  b  ' }]),
    1000,
  );
  assert.deepEqual(r.ok && r.edits, [{ key: 'k1', from: ' a ', to: '  b  ' }]);
});

test('preserves unicode and combining marks', () => {
  const to = 'cafe\u0301 \u{1F600} \u00e9';
  const r = parseSubmission(body([{ key: 'k1', from: 'a', to }]), 1000);
  assert.equal(r.ok && r.edits[0]?.to, to);
});

test('treats empty string as a value, not as missing', () => {
  const r = parseSubmission(body([{ key: 'k1', from: 'Hello', to: '' }]), 1000);
  assert.deepEqual(r.ok && r.edits, [{ key: 'k1', from: 'Hello', to: '' }]);
  const c = checkEdits([{ key: 'k1', from: 'Hello', to: '' }], rows(row()), ok);
  assert.equal(c.ok, true);
});

test('checkEdits rejects duplicate keys with 400', () => {
  const edit = { key: 'k1', from: 'Hello', to: 'Hi' };
  const r = checkEdits([edit, { ...edit, to: 'Yo' }], rows(row()), ok);
  assert.equal(!r.ok && r.status, 400);
});

test('checkEdits rejects an edit with no change', () => {
  const r = checkEdits(
    [{ key: 'k1', from: 'Hello', to: 'Hello' }],
    rows(row()),
    ok,
  );
  assert.deepEqual(r, {
    ok: false,
    status: 422,
    key: 'k1',
    reasons: ['no change'],
  });
});
