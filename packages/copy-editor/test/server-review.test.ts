import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { createHandlers } from '../src/server/index.ts';
import {
  makeHost,
  post,
  SECRET,
  SECRET_ENV,
  stubFetch,
  url,
} from './server-helpers.ts';

beforeEach(() => {
  process.env[SECRET_ENV] = SECRET;
});
afterEach(() => {
  delete process.env[SECRET_ENV];
});

const BRANCH = 'copy-edit/abc-1';
const edit = { key: 'k1', from: 'Hello', to: 'Hi' };
const ask = (b = BRANCH) => new Request(url(`/s?branch=${b}`));

const filler = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    display_title: `copy-edit copy-edit/other-${i}`,
    status: 'completed',
    conclusion: 'success',
  }));

test('status treats a cancelled run as failed', async () => {
  const { impl } = stubFetch(200, [
    [],
    {
      workflow_runs: [
        {
          display_title: `copy-edit ${BRANCH}`,
          status: 'completed',
          conclusion: 'cancelled',
        },
      ],
    },
  ]);
  const r = await createHandlers(makeHost(), impl).status(ask());
  assert.deepEqual(await r.json(), { state: 'failed' });
});

test('status finds a run on the second page', async () => {
  const hit = {
    display_title: `copy-edit ${BRANCH}`,
    status: 'in_progress',
    conclusion: null,
  };
  const { impl, calls } = stubFetch(200, [
    [],
    { workflow_runs: filler(100) },
    { workflow_runs: [hit] },
  ]);
  const r = await createHandlers(makeHost(), impl).status(ask());
  assert.deepEqual(await r.json(), { state: 'running' });
  assert.equal(calls.length, 3);
  assert.ok(calls[1]!.url.includes('page=1'));
  assert.ok(calls[2]!.url.includes('page=2'));
});

test('status reads at most three pages, then reports an error, not none', async () => {
  const { impl, calls } = stubFetch(200, [
    [],
    { workflow_runs: filler(100) },
    { workflow_runs: filler(100) },
    { workflow_runs: filler(100) },
    { workflow_runs: filler(100) },
  ]);
  const r = await createHandlers(makeHost(), impl).status(ask());
  assert.deepEqual(await r.json(), { state: 'error' });
  assert.equal(calls.length, 4);
});

test('status reports an error when workflow_runs is not an array', async () => {
  for (const body of [{ workflow_runs: 'x' }, {}, { workflow_runs: null }]) {
    const { impl } = stubFetch(200, [[], body]);
    const r = await createHandlers(makeHost(), impl).status(ask());
    assert.deepEqual(await r.json(), { state: 'error' });
  }
});

test('status stops after a short page', async () => {
  const { impl, calls } = stubFetch(200, [[], { workflow_runs: filler(5) }]);
  await createHandlers(makeHost(), impl).status(ask());
  assert.equal(calls.length, 2);
});

test('status refuses a branch over 80 characters', async () => {
  const { impl, calls } = stubFetch();
  const r = await createHandlers(makeHost(), impl).status(
    ask(`copy-edit/${'a'.repeat(81)}`),
  );
  assert.equal(r.status, 400);
  assert.equal(calls.length, 0);
});

test('a target repo with dot segments or odd characters is refused before any request', async () => {
  for (const repo of [
    'org/..',
    './app',
    '../app',
    'org/app x',
    'org/a/b',
    'org',
  ]) {
    const { impl, calls } = stubFetch();
    const host = makeHost({
      target: { repo, workflowFile: 'copy.yml', baseBranch: 'main' },
    });
    const r = await createHandlers(host, impl).submit(post({ edits: [edit] }));
    assert.equal(r.status, 502, repo);
    assert.equal(calls.length, 0, repo);
  }
});

test('a normal owner/name repo is still accepted', async () => {
  const { impl, calls } = stubFetch();
  const host = makeHost({
    target: {
      repo: 'my-org/app.name_1',
      workflowFile: 'copy.yml',
      baseBranch: 'main',
    },
  });
  const r = await createHandlers(host, impl).submit(post({ edits: [edit] }));
  assert.equal(r.status, 202);
  assert.equal(calls.length, 1);
});
