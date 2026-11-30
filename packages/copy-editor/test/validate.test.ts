import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CopyString } from '../src/core/types.ts';
import {
  composeRules,
  placeholderRule,
  type Rule,
} from '../src/core/validate.ts';

const row: CopyString = {
  key: 'k',
  file: 'a.ts',
  text: 'Hi {name}, {count}',
  fills: ['name', 'count'],
  context: 'a',
  readOnly: false,
};

// A host-style example rule, kept here and not shipped.
const noEmDash: Rule = (_row, next) =>
  next.includes('\u2014') ? 'no em dashes' : null;

test('composeRules collects every failure', () => {
  const validate = composeRules(noEmDash, placeholderRule, () => null);
  assert.deepEqual(validate(row, 'a \u2014 b'), [
    'no em dashes',
    'placeholders must be exactly: {count} {name}',
  ]);
  assert.deepEqual(validate(row, '{name} {count}'), []);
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
