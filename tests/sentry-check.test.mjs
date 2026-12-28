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
// A gh holding at most one open issue, recording every write.
const github = (open) => {
  const writes = [];
  const gh = (args) => {
    if (args[1] === 'list') return JSON.stringify(open ? [open] : []);
    writes.push(args);
    return args[1] === 'create' ? 'https://github.com/acme/app/issues/7\n' : '';
  };
  return {
    gh,
    writes,
    verbs: () => writes.map((a) => a.slice(0, 2).join(' ')),
  };
};

test('errors with no open issue open one, with no error text in it', async () => {
  const { gh, writes, verbs } = github();
  const { body } = await run({
    env: ENV,
    gh,
    fetchImpl: sentry({ web: [error('WEB-1')], api: [] }),
  });
  assert.deepEqual(verbs(), ['label create', 'issue create']);
  assert.equal(writes[1].at(-1), body);
  assert.ok(body.includes(`| ${row('WEB-1')} | \`TypeError\` | new | 3 |`));
  assert.ok(body.includes('No errors: api.'));
  assert.doesNotMatch(body, /select|example\.com|842c2e75/);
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
  assert.deepEqual(again.verbs(), ['issue edit']);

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
  assert.deepEqual(more.verbs(), ['issue comment', 'issue edit']);
  assert.equal(
    more.writes[0].at(-1),
    `Not on the last list: ${row('WEB-12')}, ${row('API-2')}`,
  );
});

test('a day with no errors closes the open issue, and does nothing without one', async () => {
  const fetchImpl = sentry({ web: [], api: [] });
  const listed = github({ number: 7, body: '' });
  await run({ env: ENV, gh: listed.gh, fetchImpl });
  assert.deepEqual(listed.verbs(), ['issue close']);
  const none = github();
  await run({ env: ENV, gh: none.gh, fetchImpl });
  assert.deepEqual(none.verbs(), []);
});

test('a comment that fails leaves the old list, so the next run tries again', async () => {
  const open = github({ number: 7, body: '' });
  await assert.rejects(
    run({
      env: ENV,
      gh: (args) => {
        if (args[1] === 'comment') throw new Error('502');
        return open.gh(args);
      },
      fetchImpl: sentry({ web: [error('WEB-1')], api: [] }),
    }),
    /502/,
  );
  assert.deepEqual(open.verbs(), []);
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
