// Runs the daily Sentry check against a fake Sentry and a fake gh, so what it opens, comments on and
// closes is proved without either.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../scripts/sentry-check.mjs';

const ENV = {
  SENTRY_TOKEN: 'stub',
  SENTRY_ORG: 'acme',
  SENTRY_PROJECTS: 'web api',
  RUN_URL: 'https://github.com/acme/app/actions/runs/1',
};
const error = (shortId, over = {}) => ({
  shortId,
  title: 'Error: select * from users where email = a@example.com',
  culprit: '/users/842c2e75',
  metadata: { type: 'TypeError', value: 'a@example.com' },
  substatus: 'new',
  count: '3',
  ...over,
});
const row = (id) => `[${id}](https://acme.sentry.io/issues/${id})`;

// `issues` maps a project slug to its errors; a slug it lacks is a 404.
const sentry = (issues, { seen = [], more = false, broken } = {}) => {
  return async (input) => {
    const url = new URL(input);
    seen.push(url);
    if (broken?.test(url.pathname)) return new Response('', { status: 500 });
    const [, project, rest] =
      /^\/api\/0\/projects\/acme\/([^/]+)\/(.*)$/.exec(url.pathname) ?? [];
    if (project && !issues[project]) return new Response('', { status: 404 });
    if (rest === 'environments/')
      return Response.json([{ name: 'production' }]);
    if (project) return Response.json({ id: project });
    return Response.json(issues[url.searchParams.get('project')], {
      headers: { link: `<${url}>; rel="next"; results="${more}"; cursor="x"` },
    });
  };
};
// A gh holding at most one open issue, recording every write as "METHOD path" with its fields.
const github = (open) => {
  const writes = [];
  const gh = (args) => {
    if (args[0] === 'label') {
      writes.push({ call: 'label create' });
      return '';
    }
    const [, , method, path, ...rest] = args;
    if (method === 'GET') return JSON.stringify(open ? [open] : []);
    const fields = Object.fromEntries(
      rest
        .filter((arg) => arg !== '-f')
        .map((arg) => [
          arg.slice(0, arg.indexOf('=')),
          arg.slice(arg.indexOf('=') + 1),
        ]),
    );
    writes.push({
      call: `${method} ${path.replace('repos/{owner}/{repo}/', '')}`,
      fields,
    });
    return JSON.stringify({ number: 7 });
  };
  return { gh, writes, calls: () => writes.map((w) => w.call) };
};

test('errors with no open issue open one, with no error text in it', async () => {
  const { gh, writes, calls } = github();
  const { body } = await run({
    env: ENV,
    gh,
    fetchImpl: sentry({ web: [error('WEB-1')], api: [] }),
  });
  assert.deepEqual(calls(), ['label create', 'POST issues']);
  assert.equal(writes[1].fields.body, body);
  assert.equal(writes[1].fields['labels[]'], 'sentry:daily');
  assert.ok(body.includes(`| ${row('WEB-1')} | \`TypeError\` | new | 3 |`));
  assert.ok(body.includes('No errors: api.'));
  assert.doesNotMatch(body, /select|example\.com|842c2e75/);
});

test('the issue is assigned to the assignee, and to nobody without one', async () => {
  const fetchImpl = sentry({ web: [error('WEB-1')], api: [] });
  const assigned = github();
  await run({
    env: { ...ENV, ISSUE_ASSIGNEE: 'octocat' },
    gh: assigned.gh,
    fetchImpl,
  });
  assert.equal(assigned.writes[1].fields['assignees[]'], 'octocat');
  const none = github();
  await run({ env: ENV, gh: none.gh, fetchImpl });
  assert.ok(!('assignees[]' in none.writes[1].fields));
});

test('the read asks for unresolved production errors of the last day', async () => {
  const seen = [];
  await run({
    env: ENV,
    gh: github().gh,
    fetchImpl: sentry({ web: [], api: [] }, { seen }),
  });
  const list = seen.find((url) => url.pathname.endsWith('/issues/'));
  assert.equal(list.searchParams.get('environment'), 'production');
  assert.equal(list.searchParams.get('statsPeriod'), '24h');
  assert.equal(
    list.searchParams.get('query'),
    'is:unresolved issue.category:error',
  );
});

test('a class that is not a plain name is left out', async () => {
  const { body } = await run({
    env: ENV,
    gh: github().gh,
    fetchImpl: sentry({
      web: [
        error('WEB-1', { metadata: { type: 'user a@example.com' } }),
        error('WEB-2', { metadata: { title: 'crawl.failed' } }),
      ],
      api: [],
    }),
  });
  assert.doesNotMatch(body, /example\.com|crawl\.failed/);
  assert.equal(body.match(/\| `-` \|/g).length, 2);
});

test('an open issue is rewritten, and only an error it did not list gets a comment', async () => {
  const open = { number: 7, body: `| ${row('WEB-1')} | \`TypeError\` |` };
  const again = github(open);
  await run({
    env: ENV,
    gh: again.gh,
    fetchImpl: sentry({ web: [error('WEB-1')], api: [] }),
  });
  assert.deepEqual(again.calls(), ['PATCH issues/7']);

  // WEB-12 starts with a listed id.
  const more = github(open);
  await run({
    env: ENV,
    gh: more.gh,
    fetchImpl: sentry({
      web: [error('WEB-1'), error('WEB-12')],
      api: [error('API-2')],
    }),
  });
  assert.deepEqual(more.calls(), ['POST issues/7/comments', 'PATCH issues/7']);
  assert.equal(
    more.writes[0].fields.body,
    `Not on the last list: ${row('WEB-12')}, ${row('API-2')}`,
  );
});

test('a day with no errors closes the open issue, and does nothing without one', async () => {
  const fetchImpl = sentry({ web: [], api: [] });
  const listed = github({ number: 7, body: '' });
  await run({ env: ENV, gh: listed.gh, fetchImpl });
  assert.deepEqual(listed.calls(), [
    'POST issues/7/comments',
    'PATCH issues/7',
  ]);
  assert.equal(listed.writes[1].fields.state, 'closed');
  const none = github();
  await run({ env: ENV, gh: none.gh, fetchImpl });
  assert.deepEqual(none.calls(), []);
});

test('a comment that fails leaves the old list, so the next run tries again', async () => {
  const open = github({ number: 7, body: '' });
  await assert.rejects(
    run({
      env: ENV,
      gh: (args) => {
        if (args[3]?.endsWith('/comments')) throw new Error('502');
        return open.gh(args);
      },
      fetchImpl: sentry({ web: [error('WEB-1')], api: [] }),
    }),
    /502/,
  );
  assert.deepEqual(open.calls(), []);
});

test('a project with more errors than fit says so', async () => {
  const errors = { web: [error('WEB-1')], api: [] };
  const body = async (more) =>
    (
      await run({
        env: ENV,
        gh: github().gh,
        fetchImpl: sentry(errors, { more }),
      })
    ).body;
  assert.match(await body(true), /Sentry has more/);
  assert.doesNotMatch(await body(false), /Sentry has more/);
});

test('a failed read or a bad setting throws and leaves GitHub alone', async () => {
  const both = { web: [], api: [] };
  const cases = [
    [{}, sentry({ web: [] }), /404/], // api is not a project in this fake
    [{}, sentry(both, { broken: /\/issues\/$/ }), /500/],
    [{}, sentry(both, { broken: /\/environments\/$/ }), /500/],
    [{ SENTRY_ENVIRONMENT: 'prod' }, sentry(both), /never had an event/],
    [{ SENTRY_TOKEN: '' }, sentry(both), /no Sentry token/],
    [{ SENTRY_PROJECTS: ' ' }, sentry(both), /projects must be/],
    [{ SENTRY_PROJECTS: 'web ../x' }, sentry(both), /projects must be/],
    [{ SENTRY_ORG: 'evil.com/' }, sentry(both), /org must be/],
  ];
  for (const [over, fetchImpl, message] of cases) {
    const { gh, writes } = github({ number: 7, body: '' });
    await assert.rejects(
      run({ env: { ...ENV, ...over }, gh, fetchImpl }),
      message,
    );
    assert.deepEqual(writes, []);
  }
});
