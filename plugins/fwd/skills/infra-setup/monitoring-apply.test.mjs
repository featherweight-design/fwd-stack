// node --test monitoring-apply.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  applyPlan,
  loadEnv,
  makeClient,
  plan,
  sentryNext,
} from './monitoring-apply.mjs';
import {
  checkHost,
  formatPlan,
  parseArgs,
  parseEnvFile,
  planBetterstack,
  planPosthog,
  planSentry,
  redact,
  resolveRefs,
  subsetEqual,
  validateSpec,
} from './monitoring-core.mjs';

const example = JSON.parse(
  readFileSync(new URL('./monitoring.example.json', import.meta.url), 'utf8'),
);
const clone = (v) => structuredClone(v);
const TOKENS = {
  FWD_SENTRY_TOKEN: 'sntrys_fake_sentry_token',
  FWD_POSTHOG_KEY: 'phx_fake_posthog_key',
  FWD_BETTERSTACK_TOKEN: 'fake_betterstack_token',
};

test('parseArgs defaults to a dry run of the app spec', () => {
  assert.deepEqual(parseArgs([]), {
    spec: '.claude/fwd/monitoring.json',
    envFile: null,
    only: null,
    allowHosts: [],
    apply: false,
  });
  assert.deepEqual(
    parseArgs([
      '--only',
      'posthog',
      '--apply',
      '--spec',
      'x.json',
      '--allow-host',
      'PostHog.Example.com',
    ]),
    {
      spec: 'x.json',
      envFile: null,
      only: 'posthog',
      allowHosts: ['posthog.example.com'],
      apply: true,
    },
  );
  assert.throws(() => parseArgs(['--only', 'datadog']), /--only must be/);
  assert.throws(() => parseArgs(['--spec']), /needs a value/);
  assert.throws(() => parseArgs(['--force']), /unknown argument/);
});

test('parseEnvFile reads KEY=VALUE lines, comments, export and quotes', () => {
  assert.deepEqual(
    parseEnvFile(
      '# tokens\nexport A=1\nB="two words"\n\nC=\'x=y\'\nnot a pair\n',
    ),
    { A: '1', B: 'two words', C: 'x=y' },
  );
});

test('loadEnv lets the environment win and refuses a named file that is missing', () => {
  assert.throws(
    () => loadEnv('/nonexistent/fwd-monitoring.env', {}),
    /not found/,
  );
  const env = loadEnv(null, { FWD_SENTRY_TOKEN: 'from-env' });
  assert.equal(env.FWD_SENTRY_TOKEN, 'from-env');
});

test('redact removes known secrets and any bearer credential', () => {
  const out = redact(
    'failed with abc123secret and Authorization: Bearer xyz.987',
    ['abc123secret'],
  );
  assert.ok(!out.includes('abc123secret'));
  assert.ok(!out.includes('xyz.987'));
});

test('subsetEqual ignores fields the vendor adds but not changed ones', () => {
  assert.ok(
    subsetEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2, c: 3 }], d: 4 }),
  );
  assert.ok(!subsetEqual({ a: [1] }, { a: [1, 2] }));
  assert.ok(!subsetEqual({ a: { b: 2 } }, { a: { b: 3 } }));
});

test('validateSpec accepts the example and names problems in a bad spec', () => {
  assert.deepEqual(validateSpec(example), []);
  const errs = validateSpec({
    sentry: { dashboards: [{ title: 'A' }, { title: 'A' }] },
    posthog: { insights: [{ name: 'I' }] },
    betterstack: {
      statusPages: [{ subdomain: 's', resources: [{ public_name: 'r' }] }],
    },
    datadog: {},
  });
  assert.ok(errs.some((e) => /sentry.org/.test(e)));
  assert.ok(errs.some((e) => /"A" twice/.test(e)));
  assert.ok(errs.some((e) => /projectId/.test(e)));
  assert.ok(errs.some((e) => /"query" object/.test(e)));
  assert.ok(errs.some((e) => /exactly one of/.test(e)));
  assert.ok(errs.some((e) => /datadog/.test(e)));
});

test('planSentry creates a missing dashboard and leaves a matching one unchanged', () => {
  const cfg = example.sentry;
  const [create] = planSentry(cfg, { dashboards: [] });
  assert.equal(create.action, 'create');
  assert.equal(create.request.method, 'POST');
  assert.equal(create.request.path, '/api/0/organizations/acme/dashboards/');
  const live = { id: '9', ...clone(create.request.body) };
  live.widgets = live.widgets.map((w, i) => ({
    ...w,
    id: String(i),
    dateCreated: 'x',
  }));
  assert.equal(planSentry(cfg, { dashboards: [live] })[0].action, 'unchanged');
});

test('planSentry updates a changed widget and keeps widgets the spec does not name', () => {
  const cfg = example.sentry;
  const body = planSentry(cfg, { dashboards: [] })[0].request.body;
  const live = {
    id: '9',
    ...clone(body),
    widgets: [
      { ...clone(body.widgets[0]), id: '1', interval: '5m' },
      { id: '2', title: 'Hand-made widget', displayType: 'big_number' },
    ],
  };
  const [s] = planSentry(cfg, { dashboards: [live] });
  assert.equal(s.action, 'update');
  assert.equal(s.request.method, 'PUT');
  assert.equal(s.request.path, '/api/0/organizations/acme/dashboards/9/');
  const titles = s.request.body.widgets.map((w) => w.title);
  assert.deepEqual(titles, [
    'Errors per hour',
    'Hand-made widget',
    'Top issues',
  ]);
  assert.equal(s.request.body.widgets[0].id, '1');
  assert.equal(s.request.body.widgets[0].interval, '1h');
  assert.ok(s.changes.includes('widget "Errors per hour"'));
  assert.ok(s.changes.includes('widget "Top issues" (new)'));
});

test('planSentry skips a title the org holds twice', () => {
  const two = [
    { id: '1', title: 'Acme: errors' },
    { id: '2', title: 'Acme: errors' },
  ];
  assert.equal(
    planSentry(example.sentry, { dashboards: two })[0].action,
    'skip',
  );
});

test('planPosthog creates insights, the dashboard and its tiles with refs', () => {
  const steps = planPosthog(example.posthog, { insights: [], dashboards: [] });
  assert.deepEqual(
    steps.map((s) => `${s.action} ${s.type}`),
    [
      'create insight',
      'create insight',
      'create dashboard',
      'create tile',
      'create tile',
    ],
  );
  assert.equal(steps[0].request.body.saved, true);
  const tile = steps[3];
  assert.equal(
    tile.request.path,
    '/api/projects/1/dashboards/{{posthog-dashboard:Acme: growth}}/add_insight/',
  );
  assert.deepEqual(tile.request.body, {
    insight_id: { $ref: 'posthog-insight:Acme: sign-up funnel' },
  });
});

test('planPosthog patches only changed fields and adds only missing tiles', () => {
  const [funnel, daily] = example.posthog.insights;
  const state = {
    insights: [
      { id: 11, ...clone(funnel), description: 'old', result: [] },
      { id: 12, ...clone(daily) },
      { id: 99, name: 'Acme: daily sign-ups', deleted: true },
    ],
    dashboards: [
      {
        id: 5,
        name: 'Acme: growth',
        description: 'Sign-ups at a glance.',
        tiles: [{ insight: { id: 11 } }, { insight: { id: 40 } }],
      },
    ],
  };
  const steps = planPosthog(example.posthog, state);
  assert.deepEqual(
    steps.map((s) => `${s.action} ${s.type}`),
    [
      'update insight',
      'unchanged insight',
      'unchanged dashboard',
      'unchanged tile',
      'create tile',
    ],
  );
  assert.deepEqual(steps[0].request.body, {
    description: 'Landing to account created.',
  });
  assert.equal(steps[0].request.method, 'PATCH');
  assert.deepEqual(steps[4].request.body, { insight_id: 12 });
  assert.equal(
    steps[4].request.path,
    '/api/projects/1/dashboards/5/add_insight/',
  );
});

test('planBetterstack resolves monitors by name and heartbeats created in the same run', () => {
  const state = {
    heartbeats: [],
    monitors: [
      { id: '700', attributes: { pronounceable_name: 'acme.example.com' } },
    ],
    statusPages: [],
  };
  const steps = planBetterstack(example.betterstack, state);
  assert.deepEqual(
    steps.map((s) => `${s.action} ${s.type}`),
    [
      'create uptime monitor',
      'create heartbeat',
      'create status page',
      'create resource',
      'create resource',
    ],
  );
  assert.equal(steps[2].request.body.resources, undefined);
  assert.deepEqual(steps[3].request.body, {
    public_name: 'Website',
    resource_type: 'Monitor',
    resource_id: '700',
  });
  assert.deepEqual(steps[4].request.body.resource_id, {
    $ref: 'betterstack-heartbeat:Acme nightly job',
  });
  assert.equal(
    steps[4].request.path,
    '/api/v2/status-pages/{{betterstack-page:acme-status-example}}/resources',
  );
});

const uptimeSpec = {
  uptime: [
    {
      name: 'Acme health',
      url: 'https://acme.example.com/api/health',
      expectedStatus: 200,
    },
  ],
};
const liveMonitor = (attributes) => ({
  heartbeats: [],
  statusPages: [],
  monitors: [{ id: '55', type: 'monitor', attributes }],
});

test('planBetterstack creates an uptime monitor with a 3 minute default interval', () => {
  const [s] = planBetterstack(uptimeSpec, {
    heartbeats: [],
    monitors: [],
    statusPages: [],
  });
  assert.equal(s.action, 'create');
  assert.equal(s.request.method, 'POST');
  assert.equal(s.request.path, '/api/v2/monitors');
  assert.deepEqual(s.request.body, {
    pronounceable_name: 'Acme health',
    url: 'https://acme.example.com/api/health',
    check_frequency: 180,
    monitor_type: 'expected_status_code',
    expected_status_codes: [200],
  });
  const [plain] = planBetterstack(
    { uptime: [{ name: 'A', url: 'https://acme.example.com', interval: 60 }] },
    { heartbeats: [], monitors: [], statusPages: [] },
  );
  assert.equal(plain.request.body.monitor_type, 'status');
  assert.equal(plain.request.body.expected_status_codes, undefined);
  assert.equal(plain.request.body.check_frequency, 60);
});

test('planBetterstack leaves a matching uptime monitor alone and patches only what differs', () => {
  const live = {
    pronounceable_name: 'Acme health',
    url: 'https://acme.example.com/api/health',
    check_frequency: 180,
    monitor_type: 'expected_status_code',
    expected_status_codes: [200],
    request_timeout: 15,
  };
  const [same] = planBetterstack(uptimeSpec, liveMonitor(live));
  assert.equal(same.action, 'unchanged');
  const [diff] = planBetterstack(
    { uptime: [{ ...uptimeSpec.uptime[0], interval: 180 }] },
    liveMonitor({ ...live, check_frequency: 60, expected_status_codes: [204] }),
  );
  assert.equal(diff.action, 'update');
  assert.deepEqual(diff.changes, ['check_frequency', 'expected_status_codes']);
  assert.equal(diff.request.method, 'PATCH');
  assert.equal(diff.request.path, '/api/v2/monitors/55');
  assert.deepEqual(diff.request.body, {
    check_frequency: 180,
    expected_status_codes: [200],
  });
});

test('planBetterstack skips an uptime name the account holds twice and never deletes', () => {
  const state = liveMonitor({ pronounceable_name: 'Acme health' });
  state.monitors.push({
    id: '56',
    attributes: { pronounceable_name: 'Acme health' },
  });
  const steps = planBetterstack(uptimeSpec, state);
  assert.equal(steps[0].action, 'skip');
  assert.ok(steps.every((s) => s.request?.method !== 'DELETE'));
});

test('omitted interval and expectedStatus are not managed on update, and are defaulted on create', () => {
  const live = {
    pronounceable_name: 'Acme keyword',
    url: 'https://acme.example.com',
    check_frequency: 60,
    monitor_type: 'keyword',
  };
  const spec = { uptime: [{ name: 'Acme keyword', url: live.url }] };
  const [same] = planBetterstack(spec, liveMonitor(live));
  assert.equal(same.action, 'unchanged');
  const [moved] = planBetterstack(
    { uptime: [{ ...spec.uptime[0], url: 'https://acme.example.com/x' }] },
    liveMonitor(live),
  );
  assert.deepEqual(moved.request.body, { url: 'https://acme.example.com/x' });
  const [made] = planBetterstack(spec, {
    heartbeats: [],
    monitors: [],
    statusPages: [],
  });
  assert.equal(made.request.body.check_frequency, 180);
  assert.equal(made.request.body.monitor_type, 'status');
});

test('expectedStatus compares as a sorted, de-duplicated set', () => {
  const live = {
    pronounceable_name: 'Acme health',
    url: 'https://acme.example.com/api/health',
    monitor_type: 'expected_status_code',
    expected_status_codes: [200, 204],
  };
  const spec = (e) => ({
    uptime: [{ name: 'Acme health', url: live.url, expectedStatus: e }],
  });
  const [s1] = planBetterstack(spec([204, 200, 200]), liveMonitor(live));
  assert.equal(s1.action, 'unchanged');
  const [s2] = planBetterstack(spec(200), liveMonitor(live));
  assert.deepEqual(s2.changes, ['expected_status_codes']);
});

test('teamName rides on create only', () => {
  const state = { heartbeats: [], monitors: [], statusPages: [] };
  const u = { name: 'A', url: 'https://acme.example.com', teamName: 'Acme' };
  const [made] = planBetterstack({ uptime: [u] }, state);
  assert.equal(made.request.body.team_name, 'Acme');
  const [same] = planBetterstack(
    { uptime: [u] },
    liveMonitor({
      pronounceable_name: 'A',
      url: u.url,
      check_frequency: 180,
      monitor_type: 'status',
    }),
  );
  assert.equal(same.action, 'unchanged');
  assert.ok(
    validateSpec({ betterstack: { uptime: [{ ...u, teamName: ' ' }] } }).some(
      (e) => /teamName must be a non-empty string/.test(e),
    ),
  );
});

test('a status page resource naming a skipped duplicate monitor reports the duplicate', () => {
  const state = liveMonitor({ pronounceable_name: 'Acme health' });
  state.monitors.push({
    id: '56',
    attributes: { pronounceable_name: 'Acme health' },
  });
  const steps = planBetterstack(
    {
      ...uptimeSpec,
      statusPages: [
        {
          subdomain: 's',
          resources: [{ public_name: 'Site', monitor: 'Acme health' }],
        },
      ],
    },
    state,
  );
  const r = steps.find((x) => x.type === 'resource');
  assert.equal(r.action, 'skip');
  assert.match(r.note, /share this name/);
});

test('validateSpec never throws on a malformed uptime section', () => {
  for (const uptime of ['x', {}, [null, 'a', 3]])
    assert.ok(validateSpec({ betterstack: { uptime } }).length > 0);
  assert.deepEqual(validateSpec({ betterstack: { uptime: [] } }), []);
});

test('validateSpec checks uptime monitors', () => {
  const errs = validateSpec({
    betterstack: {
      uptime: [
        { name: 'a', url: 'acme.example.com', interval: 7 },
        { name: 'b', url: 'https://acme.example.com', expectedStatus: [99] },
        { name: 'b', url: 'https://acme.example.com', extra: 1 },
      ],
    },
  });
  assert.ok(errs.some((e) => /"a" needs a "url"/.test(e)));
  assert.ok(errs.some((e) => /"a" interval must be one of/.test(e)));
  assert.ok(errs.some((e) => /"b" expectedStatus/.test(e)));
  assert.ok(errs.some((e) => /"b" twice/.test(e)));
  assert.ok(errs.some((e) => /unknown field "extra"/.test(e)));
});

test('planBetterstack skips a resource whose monitor does not exist', () => {
  const steps = planBetterstack(example.betterstack, {
    heartbeats: [],
    monitors: [],
    statusPages: [],
  });
  const website = steps.find((s) => s.name.endsWith('Website'));
  assert.equal(website.action, 'skip');
  assert.match(website.note, /no monitors named/);
});

test('resolveRefs fills paths and bodies, and refuses an unknown ref', () => {
  const ids = new Map([['a', 7]]);
  assert.equal(resolveRefs('/x/{{a}}/y', ids), '/x/7/y');
  assert.deepEqual(resolveRefs({ k: { $ref: 'a' }, l: [1] }, ids), {
    k: 7,
    l: [1],
  });
  assert.throws(() => resolveRefs({ $ref: 'b' }, ids), /no id recorded for b/);
});

test('sentryNext follows only a next link that has results', () => {
  const more =
    '<https://sentry.io/api/0/x/?cursor=0:0:1>; rel="previous"; results="false"; cursor="0:0:1", <https://sentry.io/api/0/x/?cursor=0:100:0>; rel="next"; results="true"; cursor="0:100:0"';
  assert.equal(sentryNext(more), 'https://sentry.io/api/0/x/?cursor=0:100:0');
  assert.equal(
    sentryNext(more.replace('results="true"', 'results="false"')),
    null,
  );
  assert.equal(sentryNext(null), null);
});

test('makeClient errors name the status but never the token, and refuse other origins', async () => {
  const token = 'secret_token_value';
  const fetchImpl = async () =>
    new Response(`bad token ${token}`, { status: 401 });
  const client = makeClient({ host: 'https://sentry.io', token, fetchImpl });
  await assert.rejects(client.get('/api/0/x/'), (e) => {
    assert.match(
      e.message,
      /GET https:\/\/sentry.io\/api\/0\/x\/ answered 401/,
    );
    assert.ok(!e.message.includes(token));
    return true;
  });
  await assert.rejects(client.get('https://evil.example/api'), /refused/);
});

// ---------------------------------------------------------------------------------------------
// An in-memory stand-in for the three vendors, enough to run plan -> apply -> plan.

function fakeVendors() {
  const db = {
    sentry: [],
    phInsights: [],
    phDashboards: [],
    heartbeats: [],
    monitors: [
      {
        id: '700',
        type: 'monitor',
        attributes: { pronounceable_name: 'acme.example.com' },
      },
    ],
    pages: [],
    resources: {},
  };
  let next = 100;
  const calls = [];
  const json = (data, status = 200) =>
    new Response(JSON.stringify(data), { status });
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const method = init.method;
    const body = init.body ? JSON.parse(init.body) : undefined;
    const auth = init.headers.Authorization;
    calls.push({ method, path: u.pathname, auth });
    assert.equal(init.redirect, 'error');
    const p = u.pathname;
    let m;
    // Sentry
    if (p === '/api/0/organizations/acme/dashboards/') {
      if (method === 'GET')
        return json(db.sentry.map((d) => ({ ...d, widgets: undefined })));
      const d = { ...body, id: String(next++) };
      d.widgets = d.widgets.map((w) => ({
        ...w,
        id: String(next++),
        dateCreated: 'now',
      }));
      db.sentry.push(d);
      return json(d, 201);
    }
    if ((m = p.match(/^\/api\/0\/organizations\/acme\/dashboards\/(\d+)\/$/))) {
      const d = db.sentry.find((x) => x.id === m[1]);
      if (method === 'PUT') Object.assign(d, body);
      return json(d);
    }
    // PostHog
    if (p === '/api/projects/1/insights/') {
      if (method === 'GET') {
        const s = u.searchParams.get('search');
        return json({
          next: null,
          results: db.phInsights.filter((i) => i.name.includes(s)),
        });
      }
      const i = { ...body, id: next++, query: { ...body.query, version: 2 } };
      db.phInsights.push(i);
      return json(i, 201);
    }
    if (p === '/api/projects/1/dashboards/') {
      if (method === 'GET')
        return json({ next: null, results: db.phDashboards });
      const d = { ...body, id: next++, tiles: [] };
      db.phDashboards.push(d);
      return json(d, 201);
    }
    if (
      (m = p.match(/^\/api\/projects\/1\/dashboards\/(\d+)\/(add_insight\/)?$/))
    ) {
      const d = db.phDashboards.find((x) => x.id === Number(m[1]));
      if (m[2]) d.tiles.push({ insight: { id: body.insight_id } });
      return json(d);
    }
    // Better Stack
    const list = (rows) => json({ data: rows, pagination: { next: null } });
    if (p === '/api/v2/heartbeats') {
      if (method === 'GET') return list(db.heartbeats);
      const h = { id: String(next++), type: 'heartbeat', attributes: body };
      db.heartbeats.push(h);
      return json({ data: h }, 201);
    }
    if (p === '/api/v2/monitors') {
      if (method === 'GET') return list(db.monitors);
      const mo = { id: String(next++), type: 'monitor', attributes: body };
      db.monitors.push(mo);
      return json({ data: mo }, 201);
    }
    if ((m = p.match(/^\/api\/v2\/monitors\/(\d+)$/))) {
      const mo = db.monitors.find((x) => x.id === m[1]);
      Object.assign(mo.attributes, body);
      return json({ data: mo });
    }
    if (p === '/api/v2/status-pages') {
      if (method === 'GET') return list(db.pages);
      const pg = { id: String(next++), type: 'status_page', attributes: body };
      db.pages.push(pg);
      db.resources[pg.id] = [];
      return json({ data: pg }, 201);
    }
    if ((m = p.match(/^\/api\/v2\/status-pages\/(\d+)\/resources$/))) {
      if (method === 'GET') return list(db.resources[m[1]]);
      const r = {
        id: String(next++),
        attributes: { ...body, resource_id: Number(body.resource_id) },
      };
      db.resources[m[1]].push(r);
      return json({ data: r }, 201);
    }
    return json({ detail: 'not found' }, 404);
  };
  return { fetchImpl, calls, db };
}

test('a second run changes nothing, and no run ever deletes', async () => {
  const { fetchImpl, calls, db } = fakeVendors();
  const env = { ...TOKENS };
  const first = await plan(example, { env, apply: true, fetchImpl });
  assert.ok(
    first.steps.every((s) => s.action === 'create'),
    formatPlan(first.steps),
  );
  const log = [];
  await applyPlan(first.steps, first.clients, (l) => log.push(l));
  assert.equal(log.length, first.steps.length + 1);
  assert.match(log.at(-1), /^\d+ done, 0 failed, 0 not run$/);
  assert.equal(db.phDashboards[0].tiles.length, 2);
  assert.equal(
    db.resources[db.pages[0].id][1].attributes.resource_id,
    Number(db.heartbeats[0].id),
  );

  const second = await plan(example, { env, apply: true, fetchImpl });
  assert.deepEqual(
    second.steps.filter((s) => s.action !== 'unchanged').map((s) => s.name),
    [],
    formatPlan(second.steps),
  );
  assert.ok(!calls.some((c) => c.method === 'DELETE'));
  for (const c of calls)
    assert.ok(Object.values(TOKENS).some((t) => c.auth === `Bearer ${t}`));
  assert.ok(!formatPlan(second.steps).includes('fake'));
});

test('a dry run skips a vendor whose token is missing; --apply refuses with the name only', async () => {
  const { fetchImpl, calls } = fakeVendors();
  const env = { FWD_POSTHOG_KEY: TOKENS.FWD_POSTHOG_KEY };
  const dry = await plan(example, { env, fetchImpl });
  assert.deepEqual(dry.notes, [
    'skipped   sentry: FWD_SENTRY_TOKEN is not set',
    'skipped   betterstack: FWD_BETTERSTACK_TOKEN is not set',
  ]);
  assert.ok(dry.steps.every((s) => s.vendor === 'posthog'));
  assert.ok(calls.every((c) => c.method === 'GET'));
  await assert.rejects(
    plan(example, { env, apply: true, fetchImpl }),
    /^Error: FWD_SENTRY_TOKEN is not set/,
  );
  const only = await plan(example, {
    env,
    apply: true,
    only: 'posthog',
    fetchImpl,
  });
  assert.deepEqual(only.notes, []);
});

test('checkHost allows each vendor API host over https and nothing else', () => {
  assert.equal(checkHost('sentry', 'https://sentry.io'), 'https://sentry.io');
  assert.equal(
    checkHost('sentry', 'https://us.sentry.io/'),
    'https://us.sentry.io',
  );
  assert.equal(
    checkHost('posthog', 'https://eu.posthog.com'),
    'https://eu.posthog.com',
  );
  assert.equal(
    checkHost('posthog', 'https://us.i.posthog.com'),
    'https://us.i.posthog.com',
  );
  assert.equal(
    checkHost('betterstack', 'https://uptime.betterstack.com'),
    'https://uptime.betterstack.com',
  );
  assert.throws(() => checkHost('sentry', 'http://sentry.io'), /https/);
  assert.throws(
    () => checkHost('sentry', 'https://sentry.io.evil.example'),
    /--allow-host/,
  );
  assert.throws(
    () => checkHost('sentry', 'https://evilsentry.io'),
    /--allow-host/,
  );
  assert.throws(
    () => checkHost('posthog', 'https://us.sentry.io'),
    /--allow-host/,
  );
  assert.throws(
    () => checkHost('sentry', 'https://sentry.io/api'),
    /bare https origin/,
  );
  assert.throws(
    () => checkHost('sentry', 'https://sentry.io:8443'),
    /bare https origin/,
  );
  assert.throws(() => checkHost('sentry', 'not a url'), /not a URL/);
  assert.equal(
    checkHost('sentry', 'https://sentry.acme.example', ['sentry.acme.example']),
    'https://sentry.acme.example',
  );
  assert.throws(
    () =>
      checkHost('sentry', 'http://sentry.acme.example', [
        'sentry.acme.example',
      ]),
    /https/,
  );
});

test('a spec host off the allowlist stops the run before any request', async () => {
  const { fetchImpl, calls } = fakeVendors();
  const spec = clone(example);
  spec.betterstack.host = 'https://collector.evil.example';
  await assert.rejects(
    plan(spec, { env: { ...TOKENS }, fetchImpl }),
    /collector\.evil\.example is not a known betterstack API host/,
  );
  assert.equal(calls.length, 0);
  const ok = await plan(spec, {
    env: { ...TOKENS },
    only: 'sentry',
    fetchImpl,
  });
  assert.ok(ok.steps.length > 0);
});

test('a Sentry update that sets only period keeps environment, all projects and filters', () => {
  const cfg = {
    org: 'acme',
    dashboards: [{ title: 'Acme: errors', period: '7d' }],
  };
  const live = {
    id: '9',
    title: 'Acme: errors',
    projects: [-1],
    environment: ['production'],
    period: '14d',
    utc: true,
    filters: { release: ['1.0.0'], globalFilter: [{ value: 'x' }] },
    widgets: [],
  };
  const [s] = planSentry(cfg, { dashboards: [live] });
  assert.equal(s.action, 'update');
  assert.deepEqual(s.changes, ['period']);
  const body = { ...s.request.body };
  delete body.widgets;
  assert.deepEqual(body, {
    title: 'Acme: errors',
    period: '7d',
    projects: [-1],
    environment: ['production'],
    utc: true,
    filters: { release: ['1.0.0'], globalFilter: [{ value: 'x' }] },
  });
});

test('a Sentry update that sets no filter field sends none', () => {
  const cfg = {
    org: 'acme',
    dashboards: [
      { title: 'Acme: errors', widgets: [{ title: 'W', displayType: 'line' }] },
    ],
  };
  const live = {
    id: '9',
    title: 'Acme: errors',
    projects: [1],
    period: '14d',
    widgets: [],
  };
  const [s] = planSentry(cfg, { dashboards: [live] });
  assert.deepEqual(Object.keys(s.request.body).sort(), ['title', 'widgets']);
});

test('fields that are never read back are not compared, but ride along on an update', () => {
  const hb = { name: 'Job', period: 60, grace: 10, team_name: 'Acme team' };
  const live = { id: '1', attributes: { name: 'Job', period: 60, grace: 10 } };
  const same = planBetterstack(
    { heartbeats: [hb] },
    {
      heartbeats: [live],
      monitors: [],
      statusPages: [],
    },
  );
  assert.equal(same[0].action, 'unchanged');
  const moved = planBetterstack(
    { heartbeats: [{ ...hb, grace: 20 }] },
    { heartbeats: [live], monitors: [], statusPages: [] },
  );
  assert.deepEqual(moved[0].changes, ['grace']);
  assert.deepEqual(moved[0].request.body, {
    grace: 20,
    team_name: 'Acme team',
  });

  const insight = { name: 'I', tags: ['growth'], query: { kind: 'X' } };
  const [ph] = planPosthog(
    { projectId: 1, insights: [insight] },
    { insights: [{ id: 3, name: 'I', query: { kind: 'X' } }], dashboards: [] },
  );
  assert.equal(ph.action, 'unchanged');
});

test('applyPlan stops at a create that returns no id and reports done, failed and not run', async () => {
  const steps = [
    {
      vendor: 'v',
      type: 't',
      name: 'a',
      action: 'update',
      request: { method: 'PATCH', path: '/a' },
    },
    {
      vendor: 'v',
      type: 't',
      name: 'b',
      action: 'create',
      saveAs: 'b',
      request: { method: 'POST', path: '/b' },
    },
    {
      vendor: 'v',
      type: 't',
      name: 'c',
      action: 'create',
      request: { method: 'POST', path: '/c/{{b}}' },
    },
    { vendor: 'v', type: 't', name: 'd', action: 'unchanged' },
  ];
  const sent = [];
  const clients = {
    v: {
      send: async (method, path) => {
        sent.push(path);
        return { data: path === '/b' ? {} : { id: 1 } };
      },
    },
  };
  const log = [];
  const r = await applyPlan(steps, clients, (l) => log.push(l));
  assert.deepEqual(sent, ['/a', '/b']);
  assert.deepEqual(
    r.done.map((s) => s.name),
    ['a'],
  );
  assert.equal(r.failed.step.name, 'b');
  assert.match(r.failed.message, /POST \/b returned no id/);
  assert.deepEqual(
    r.notRun.map((s) => s.name),
    ['c'],
  );
  assert.equal(log.at(-1), '1 done, failed at v t "b", 1 not run');
  assert.ok(log.includes('not run   v t "c"'));
});
