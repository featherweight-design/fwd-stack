import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CopyString } from '../src/core/types.ts';
import { composeRules, placeholderRule } from '../src/core/validate.ts';

const row: CopyString = {
  key: 'k',
  file: 'a.ts',
  text: 'Hi {name}, {count}',
  fills: ['name', 'count'],
  context: 'a',
  readOnly: false,
};

test('composeRules collects every failure', () => {
  const validate = composeRules(
    () => 'one',
    () => null,
    () => 'two',
  );
  assert.deepEqual(validate(row, 'x'), ['one', 'two']);
});

test('placeholderRule rejects a missing placeholder', () => {
  assert.notEqual(placeholderRule(row, 'Hi {name}'), null);
});

test('placeholderRule rejects an added placeholder', () => {
  assert.notEqual(placeholderRule(row, 'Hi {name}, {count} {extra}'), null);
});

test('placeholderRule accepts reordered placeholders', () => {
  assert.equal(placeholderRule(row, '{count} for {name}'), null);
});
