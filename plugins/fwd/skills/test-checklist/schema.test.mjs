// node --test schema.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ID_RE,
  checkConfig,
  checkList,
  checkResult,
  checkRun,
  checkSummary,
} from './schema.mjs';

const config = () => ({
  environments: [{ label: 'staging', baseUrl: 'https://staging.example.test' }],
  copyGlobs: ['src/copy/*.ts'],
  routes: { glob: 'src/app/**/page.tsx' },
});

const item = (over = {}) => ({
  id: 'open-home',
  title: 'Open the home page',
  steps: ['Open the page'],
  where: { staging: '/' },
  see: 'The home page',
  tags: [],
  requires: [],
  ...over,
});

const list = (items = [item()]) => ({
  title: 'Checklist',
  before: { title: 'Before you start', items: ['Sign in'] },
  sections: [{ id: 'start', title: 'Start', defaultEnv: 'staging', items }],
});

const result = (over = {}) => ({
  runId: 'r-20261130-0900-ab12',
  itemId: 'open-home',
  result: null,
  type: null,
  env: 'staging',
  notes: '',
  fixed: null,
  retestOf: null,
  updatedAt: '2026-11-30T09:00:00Z',
  ...over,
});

test('checkConfig accepts a complete config', () => {
  assert.deepEqual(checkConfig(config()), []);
});

test('checkConfig requires environments, copyGlobs and one routes source', () => {
  const errors = checkConfig({});
  assert.match(errors.join('\n'), /environments/);
  assert.match(errors.join('\n'), /copyGlobs/);
  assert.match(errors.join('\n'), /routes/);
  assert.deepEqual(
    checkConfig({ ...config(), routes: { command: 'list-routes' } }),
    [],
  );
  assert.match(checkConfig({ ...config(), routes: {} }).join(), /routes/);
});

test('checkConfig rejects an environment without a baseUrl', () => {
  const cfg = { ...config(), environments: [{ label: 'staging' }] };
  assert.match(checkConfig(cfg).join(), /baseUrl/);
});

test('checkList accepts a valid list and an empty section list', () => {
  assert.deepEqual(checkList(list()), []);
  assert.deepEqual(checkList({ ...list(), sections: [] }), []);
});

test('checkList rejects an id outside ID_RE', () => {
  assert.equal(ID_RE.test('Bad_Id'), false);
  assert.match(
    checkList(list([item({ id: 'Bad_Id' })])).join(),
    /does not match/,
  );
  assert.match(
    checkList(list([item({ id: 'a'.repeat(41) })])).join(),
    /does not match/,
  );
});

test('checkList rejects duplicate ids across sections', () => {
  const l = list();
  l.sections.push({ ...l.sections[0], id: 'more', items: [item()] });
  assert.match(checkList(l).join(), /duplicate id open-home/);
});

test('checkList rejects an unknown tag', () => {
  assert.match(
    checkList(list([item({ tags: ['sparkly'] })])).join(),
    /tags must come from/,
  );
});

test('checkList does not derive environment labels from defaultEnv', () => {
  const l = list([item({ where: { production: '/' } })]);
  assert.deepEqual(checkList(l), []);
  assert.match(
    checkList(list([item({ where: { '': '/' } })])).join(),
    /empty environment key/,
  );
});

test('checkList reports a section whose items are missing', () => {
  const l = list();
  delete l.sections[0].items;
  assert.match(checkList(l).join(), /items must be an array/);
});

test('checkResult requires type only when result is issue', () => {
  assert.deepEqual(checkResult(result({ result: 'issue', type: 'bug' })), []);
  assert.deepEqual(checkResult(result({ result: 'issue', type: null })), []);
  assert.match(
    checkResult(result({ result: 'pass', type: 'bug' })).join(),
    /only allowed when result is issue/,
  );
  assert.match(
    checkResult(result({ result: 'issue', type: 'chore' })).join(),
    /type must be/,
  );
});

test('checkResult rejects a fixed.pr that is not https', () => {
  const bad = result({
    result: 'issue',
    type: 'bug',
    fixed: { pr: 'http://x.test/1', at: 'now' },
  });
  assert.match(checkResult(bad).join(), /https/);
  const worse = result({ fixed: { pr: 'javascript:alert(1)', at: 'now' } });
  assert.match(checkResult(worse).join(), /https/);
  const ok = result({
    result: 'issue',
    type: 'bug',
    fixed: { pr: 'https://x.test/1', at: 'now' },
  });
  assert.deepEqual(checkResult(ok), []);
});

test('checkResult accepts null result with null type', () => {
  assert.deepEqual(checkResult(result()), []);
});

test('checkResult accepts a colon-free item id only', () => {
  assert.match(checkResult(result({ itemId: 'a:b' })).join(), /itemId/);
});

test('checkResult requires runId and retestOf to match the run id pattern', () => {
  assert.match(
    checkResult(result({ runId: 'run-1' })).join(),
    /runId must match/,
  );
  assert.match(
    checkResult(result({ retestOf: 'run-1' })).join(),
    /retestOf must be/,
  );
  assert.match(
    checkResult(result({ retestOf: 'r-20261130-0900-ab12:open-home' })).join(),
    /retestOf must be/,
  );
  assert.deepEqual(
    checkResult(result({ retestOf: 'r-20261129-1700-zz99' })),
    [],
  );
});

test('checkConfig rejects a duplicate environment label', () => {
  const cfg = config();
  cfg.environments.push({
    label: 'staging',
    baseUrl: 'https://other.example.test',
  });
  const errors = checkConfig(cfg);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /duplicate environment label staging/);
});

test('checkRun requires runId pattern', () => {
  const run = {
    runId: 'r-20261130-0900-ab12',
    deploy: '',
    env: 'staging',
    tester: '',
    device: '',
    startedAt: '2026-11-30T09:00:00Z',
    finishedAt: null,
  };
  assert.deepEqual(checkRun(run), []);
  assert.match(checkRun({ ...run, runId: 'run-1' }).join(), /runId must match/);
  assert.match(
    checkRun({ ...run, runId: 'r-20261130-0900-AB12' }).join(),
    /runId must match/,
  );
});

test('checkSummary accepts counts and issues, and rejects a bad count', () => {
  const summary = {
    runId: 'r-20261130-0900-ab12',
    counts: { start: { pass: 1, issue: 1, skip: 0, todo: 2 } },
    issues: [{ itemId: 'open-home', type: 'bug', env: 'staging' }],
    updatedAt: '2026-11-30T09:00:00Z',
  };
  assert.deepEqual(checkSummary(summary), []);
  const bad = {
    ...summary,
    counts: { start: { pass: -1, issue: 0, skip: 0, todo: 0 } },
  };
  assert.match(checkSummary(bad).join(), /counts.start.pass/);
});

test('checkSummary reports one error per bad count, not four', () => {
  const summary = {
    runId: 'r-20261130-0900-ab12',
    counts: { start: 'many', other: { pass: 0, issue: 0, skip: 0, todo: 0 } },
    issues: [],
    updatedAt: '2026-11-30T09:00:00Z',
  };
  assert.deepEqual(checkSummary(summary), [
    'summary: counts.start must be an object',
  ]);
});

test('checkSummary checks section and item ids only when given the list', () => {
  const summary = {
    runId: 'r-20261130-0900-ab12',
    counts: {
      start: { pass: 0, issue: 1, skip: 0, todo: 0 },
      ghost: { pass: 0, issue: 0, skip: 0, todo: 0 },
    },
    issues: [{ itemId: 'no-such-item', type: 'bug', env: 'staging' }],
    updatedAt: '2026-11-30T09:00:00Z',
  };
  assert.deepEqual(checkSummary(summary), []);
  const errors = checkSummary(summary, list()).join('\n');
  assert.match(errors, /counts key ghost is not a section id/);
  assert.match(errors, /issue no-such-item is not an item id/);
  assert.doesNotMatch(errors, /counts key start/);
});
