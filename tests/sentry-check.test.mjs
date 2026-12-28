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

// `pages` maps a project slug to its pages of issues; a slug it lacks is a 404.
const sentry = (pages, seen = []) => {
  const json = (body, link) =>
    new Response(JSON.stringify(body), { headers: link ? { link } : {} });
  return async (input) => {
    const url = new URL(input);
    seen.push(url);
    const lookup = /^\/api\/0\/projects\/acme\/([^/]+)\/$/.exec(url.pathname);
    if (lookup)
      return pages[lookup[1]]
        ? json({ id: lookup[1] })
        : new Response('', { status: 404 });
    const page = Number(url.searchParams.get('cursor') ?? 0);
    const list = pages[url.searchParams.get('project')];
    url.searchParams.set('cursor', String(page + 1));
    return json(
      list[page] ?? [],
      `<${url}>; rel="next"; results="${page + 1 < list.length}"; cursor="x"`,
    );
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
    fetchImpl: sentry({ web: [[error('WEB-1')]], api: [[]] }),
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
    fetchImpl: sentry({ web: [[]], api: [[]] }, seen),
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
        [
          error('WEB-1', { metadata: { type: 'user a@example.com' } }),
          error('WEB-2', { metadata: { title: 'crawl.failed' } }),
        ],
      ],
      api: [[]],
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
    fetchImpl: sentry({ web: [[error('WEB-1')]], api: [[]] }),
  });
  assert.deepEqual(again.verbs(), ['issue edit']);

  // WEB-12 starts with a listed id, and API-2 is on the second page.
  const more = github(open);
  await run({
    env: ENV,
    gh: more.gh,
    fetchImpl: sentry({
      web: [[error('WEB-1'), error('WEB-12')]],
      api: [[], [error('API-2')]],
    }),
  });
  assert.deepEqual(more.verbs(), ['issue edit', 'issue comment']);
  assert.equal(
    more.writes[1].at(-1),
    `Not on yesterday's list: ${row('WEB-12')}, ${row('API-2')}`,
  );
});

test('a day with no errors closes the open issue, and does nothing without one', async () => {
  const fetchImpl = sentry({ web: [[]], api: [[]] });
  const listed = github({ number: 7, body: '' });
  await run({ env: ENV, gh: listed.gh, fetchImpl });
  assert.deepEqual(listed.verbs(), ['issue close']);
  const none = github();
  await run({ env: ENV, gh: none.gh, fetchImpl });
  assert.deepEqual(none.verbs(), []);
});

test('a failed read or a bad setting throws and leaves GitHub alone', async () => {
  const cases = [
    [{}, /404/], // api is not a project in this fake
    [{ SENTRY_TOKEN: '' }, /no Sentry token/],
    [{ SENTRY_PROJECTS: ' ' }, /projects must be/],
    [{ SENTRY_PROJECTS: 'web ../x' }, /projects must be/],
    [{ SENTRY_ORG: 'evil.com/' }, /org must be/],
  ];
  for (const [over, message] of cases) {
    const { gh, writes } = github({ number: 7, body: '' });
    await assert.rejects(
      run({
        env: { ...ENV, ...over },
        gh,
        fetchImpl: sentry({ web: [[]] }),
      }),
      message,
    );
    assert.deepEqual(writes, []);
  }
});
