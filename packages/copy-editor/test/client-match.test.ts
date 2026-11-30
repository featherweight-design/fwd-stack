import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CopyString } from '../src/core/types.ts';
import { fillTemplate } from '../src/client/fill.ts';
import {
  createMatcher,
  matchText,
  matchWithValues,
} from '../src/client/match.ts';

const row = (key: string, text: string, fills: string[] = []): CopyString => ({
  key,
  file: 'a.ts',
  text,
  fills,
  context: '',
  readOnly: false,
});

test('matchText prefers exact over fill-aware', () => {
  const rows = [row('a', 'Hello {name}', ['name']), row('b', 'Hello Ada')];
  assert.equal(matchText('Hello Ada', rows)?.key, 'b');
  assert.equal(matchText('Hello Bo', rows)?.key, 'a');
});

test('matchText returns null on ambiguous duplicates', () => {
  const dup = [row('a', 'Same'), row('b', 'Same')];
  assert.equal(matchText('Same', dup), null);
  const fills = [row('a', 'Hi {x}', ['x']), row('b', 'Hi {y}', ['y'])];
  assert.equal(matchText('Hi there', fills), null);
});

test('matchText returns null for unknown text and does not treat regex characters as syntax', () => {
  const rows = [row('a', 'Cost (USD) {n}.', ['n'])];
  assert.equal(matchText('nothing', rows), null);
  assert.equal(matchText('Cost (USD) 5.', rows)?.key, 'a');
  assert.equal(matchText('Cost USD 5.', rows), null);
});

test('hole fill round trip: values read from the page fill the template back', () => {
  const r = row('a', 'Hi {name}, you have {count} items', ['name', 'count']);
  const dom = 'Hi Ada, you have 3 items';
  const hit = matchWithValues(dom, [r]);
  assert.deepEqual(hit?.values, { name: 'Ada', count: '3' });
  assert.equal(fillTemplate(r.text, hit!.values), dom);
  assert.equal(fillTemplate('Hey {name}!', hit!.values), 'Hey Ada!');
  assert.equal(fillTemplate('Hey {other}', hit!.values), 'Hey {other}');
});

test('a repeated placeholder must carry one value', () => {
  const r = row('a', '{x} and {x}', ['x']);
  assert.equal(createMatcher([r])('p and p')?.row.key, 'a');
  assert.equal(createMatcher([r])('p and q'), null);
});
