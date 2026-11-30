import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatCsv, parseCsv } from '../src/core/csv.ts';
import { holeRatchet } from '../src/core/holes.ts';
import { fromSheet, toSheet } from '../src/core/sheet.ts';
import type { CopyString } from '../src/core/types.ts';

const row = (key: string, text: string): CopyString => ({
  key,
  file: 'a.ts',
  text,
  fills: [],
  context: key,
  readOnly: false,
});
const map = (...list: CopyString[]) => new Map(list.map((r) => [r.key, r]));

test('csv round-trips quotes, commas and newlines', () => {
  const grid = [
    ['a', 'say "hi", friend', 'line1\nline2\r\nline3'],
    ['', 'x', ''],
    [''],
  ];
  assert.deepEqual(parseCsv(formatCsv(grid)), grid);
});

test('csv keeps leading and trailing spaces', () => {
  const grid = [['  lead', 'trail  ', ' both ']];
  assert.deepEqual(parseCsv(formatCsv(grid)), grid);
});

test('fromSheet ignores unchanged rows', () => {
  const rows = map(row('k1', 'One'), row('k2', 'Two'));
  const grid = toSheet([...rows.values()]);
  assert.deepEqual(fromSheet(grid, rows), []);
  grid[2]![4] = 'Deux';
  assert.deepEqual(fromSheet(grid, rows), [
    { key: 'k2', from: 'Two', to: 'Deux' },
  ]);
});

test('fromSheet rejects unknown keys', () => {
  const rows = map(row('k1', 'One'));
  const grid = toSheet([row('k1', 'One'), row('nope', 'X')]);
  assert.throws(() => fromSheet(grid, rows), /unknown key/);
});

test('holeRatchet fails when the count grows', () => {
  assert.equal(holeRatchet(5, 4).ok, false);
});

test('holeRatchet passes when it shrinks', () => {
  assert.equal(holeRatchet(3, 4).ok, true);
  assert.equal(holeRatchet(4, 4).ok, true);
});
