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

const edit = { key: 'k1', from: 'Hello', to: 'Hi' };

beforeEach(() => {
  process.env[SECRET_ENV] = SECRET;
});
afterEach(() => {
  delete process.env[SECRET_ENV];
});

async function everything(r: Response): Promise<string> {
  const h = [...r.headers.entries()].join('|');
  return h + (await r.clone().text());
}

test('submit 413 over the size cap', async () => {
  const { impl, calls } = stubFetch();
  const h = createHandlers(makeHost({ maxBodyBytes: 20 }), impl);
  const r = await h.submit(post({ edits: [edit] }));
  assert.equal(r.status, 413);
  assert.equal(calls.length, 0);
});

test('submit 413 on a declared content-length over the cap', async () => {
  const h = createHandlers(makeHost({ maxBodyBytes: 20 }), stubFetch().impl);
  const r = await h.submit(post('{}', undefined, { 'content-length': '999' }));
  assert.equal(r.status, 413);
});

test('submit 400 on duplicate key', async () => {
  const h = createHandlers(makeHost(), stubFetch().impl);
  const r = await h.submit(post({ edits: [edit, edit] }));
  assert.equal(r.status, 400);
});

test('submit 404 on unknown key', async () => {
  const h = createHandlers(makeHost(), stubFetch().impl);
  const r = await h.submit(post({ edits: [{ ...edit, key: 'nope' }] }));
  assert.equal(r.status, 404);
});

test('submit 422 on read-only row', async () => {
  const { impl, calls } = stubFetch();
  const h = createHandlers(makeHost(), impl);
  const r = await h.submit(
    post({ edits: [{ key: 'ro', from: 'Hello', to: 'x' }] }),
  );
  assert.equal(r.status, 422);
  assert.equal(calls.length, 0);
});

test('submit 409 on stale edit and nothing is dispatched', async () => {
  const { impl, calls } = stubFetch();
  const h = createHandlers(makeHost(), impl);
  const r = await h.submit(post({ edits: [{ ...edit, from: 'Old' }] }));
  assert.equal(r.status, 409);
  assert.equal(calls.length, 0);
});

test('two editors on the same row: the second submit with the old base text is 409', async () => {
  let text = 'Hello';
  const host = makeHost({
    listStrings: async () => [
      {
        key: 'k1',
        file: 'a.ts',
        text,
        fills: [],
        context: 'a',
        readOnly: false,
      },
    ],
    isEditor: async (req) => ({ id: req.headers.get('x-editor') ?? 'a' }),
  });
  const { impl, calls } = stubFetch();
  const h = createHandlers(host, impl);
  const first = await h.submit(
    post({ edits: [{ key: 'k1', from: 'Hello', to: 'Hi' }] }, undefined, {
      'x-editor': 'a',
    }),
  );
  assert.equal(first.status, 202);
  text = 'Hi'; // the first editor's change has merged
  const second = await h.submit(
    post({ edits: [{ key: 'k1', from: 'Hello', to: 'Hey' }] }, undefined, {
      'x-editor': 'b',
    }),
  );
  assert.equal(second.status, 409);
  assert.equal(calls.length, 1);
});

test('submit 422 on house rule failure', async () => {
  const host = makeHost({ validate: () => ['no'] });
  const r = await createHandlers(host, stubFetch().impl).submit(
    post({ edits: [edit] }),
  );
  assert.equal(r.status, 422);
});

test('submit 503 when the dispatch credential is missing', async () => {
  delete process.env[SECRET_ENV];
  const { impl, calls } = stubFetch();
  const h = createHandlers(makeHost(), impl);
  const r = await h.submit(post({ edits: [edit] }));
  assert.equal(r.status, 503);
  assert.equal(calls.length, 0);
});

test('submit 429 with Retry-After from the hook', async () => {
  const { impl, calls } = stubFetch();
  const host = makeHost({ hooks: { rateLimit: async () => 42 } });
  const r = await createHandlers(host, impl).submit(post({ edits: [edit] }));
  assert.equal(r.status, 429);
  assert.equal(r.headers.get('retry-after'), '42');
  assert.equal(calls.length, 0);
});

test('submit 429 on a second submit within 60 seconds by default', async () => {
  const h = createHandlers(makeHost(), stubFetch().impl);
  assert.equal((await h.submit(post({ edits: [edit] }))).status, 202);
  const r = await h.submit(post({ edits: [edit] }));
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get('retry-after')) >= 1);
});

test('submit 202 dispatches once with the expected payload', async () => {
  const { impl, calls } = stubFetch();
  const h = createHandlers(makeHost(), impl);
  const r = await h.submit(post({ edits: [edit] }));
  assert.equal(r.status, 202);
  const { branch } = (await r.json()) as { branch: string };
  assert.match(branch, /^copy-edit\/[0-9a-z-]+$/);
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(
    call.url,
    'https://api.github.com/repos/org/app/actions/workflows/copy.yml/dispatches',
  );
  assert.equal(call.init.method, 'POST');
  const sent = JSON.parse(String(call.init.body)) as {
    ref: string;
    inputs: { edits: string; branch: string; actor: string };
  };
  assert.equal(sent.ref, 'main');
  assert.equal(sent.inputs.branch, branch);
  assert.equal(sent.inputs.actor, 'ed1');
  assert.deepEqual(JSON.parse(sent.inputs.edits), [edit]);
  assert.deepEqual(Object.keys(sent.inputs).sort(), [
    'actor',
    'branch',
    'edits',
  ]);
});

test('github client sends the host user agent', async () => {
  const { impl, calls } = stubFetch();
  await createHandlers(makeHost(), impl).submit(post({ edits: [edit] }));
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers['user-agent'], 'copy-editor-test');
});

test('branch name ignores request input', async () => {
  const { impl, calls } = stubFetch();
  const req = new Request(url('/api/copy?branch=evil'), {
    method: 'POST',
    headers: { 'x-branch': 'evil' },
    body: JSON.stringify({ edits: [edit], branch: 'evil', ref: 'evil' }),
  });
  const r = await createHandlers(makeHost(), impl).submit(req);
  const { branch } = (await r.json()) as { branch: string };
  assert.ok(branch.startsWith('copy-edit/'));
  assert.ok(!branch.includes('evil'));
  assert.ok(!String(calls[0]!.init.body).includes('evil'));
});

test('edits over the dispatch input limit are refused with 413', async () => {
  const { impl, calls } = stubFetch();
  const h = createHandlers(makeHost(), impl);
  const r = await h.submit(
    post({ edits: [{ key: 'k1', from: 'Hello', to: 'x'.repeat(66000) }] }),
  );
  assert.equal(r.status, 413);
  assert.equal(calls.length, 0);
});

test('dispatch failure is 502 and the credential is not leaked', async () => {
  const reports: string[] = [];
  const failing = (async () => {
    throw new Error('network down');
  }) as unknown as typeof fetch;
  const host = makeHost({
    hooks: { report: (_t, e) => void reports.push(String(e)) },
  });
  const r = await createHandlers(host, failing).submit(post({ edits: [edit] }));
  assert.equal(r.status, 502);
  assert.ok(!(await everything(r)).includes(SECRET));
  assert.ok(!reports.join().includes(SECRET));
});

test('the credential never appears in any response', async () => {
  const h = createHandlers(makeHost(), stubFetch().impl);
  const rs = [
    await h.submit(post({ edits: [edit] })),
    await h.submit(post({ edits: [edit] })),
    await h.submit(post('nope')),
    await h.rows(new Request(url())),
    await h.status(new Request(url('/s?branch=copy-edit/abc-1'))),
  ];
  for (const r of rs) assert.ok(!(await everything(r)).includes(SECRET));
});

test('github client puts the credential only in the authorization header', async () => {
  const { impl, calls } = stubFetch();
  await createHandlers(makeHost(), impl).submit(post({ edits: [edit] }));
  const c = calls[0]!;
  const headers = c.init.headers as Record<string, string>;
  assert.equal(headers['authorization'], `Bearer ${SECRET}`);
  assert.ok(!c.url.includes(SECRET));
  assert.ok(!String(c.init.body).includes(SECRET));
});

test('status 400 on a branch outside the pattern', async () => {
  const h = createHandlers(makeHost(), stubFetch().impl);
  const r = await h.status(new Request(url('/s?branch=main')));
  assert.equal(r.status, 400);
});

test('status finds PR by head branch', async () => {
  const { impl, calls } = stubFetch(200, [
    [{ html_url: 'https://github.example.test/pr/1' }],
  ]);
  const h = createHandlers(makeHost(), impl);
  const r = await h.status(new Request(url('/s?branch=copy-edit/abc-1')));
  assert.deepEqual(await r.json(), {
    state: 'pr',
    prUrl: 'https://github.example.test/pr/1',
  });
  assert.ok(calls[0]!.url.includes('head=org%3Acopy-edit%2Fabc-1'));
});

test('status falls back to run by title', async () => {
  const { impl } = stubFetch(200, [
    [],
    {
      workflow_runs: [
        {
          display_title: 'copy edit copy-edit/zzz-9',
          status: 'completed',
          conclusion: 'success',
        },
        {
          display_title: 'copy edit copy-edit/abc-1',
          status: 'in_progress',
          conclusion: null,
        },
      ],
    },
  ]);
  const h = createHandlers(makeHost(), impl);
  const r = await h.status(new Request(url('/s?branch=copy-edit/abc-1')));
  assert.deepEqual(await r.json(), { state: 'running' });
});

test('status reports failed for a failed run and none when unknown', async () => {
  const failed = stubFetch(200, [
    [],
    {
      workflow_runs: [
        {
          display_title: 'copy-edit/abc-1',
          status: 'completed',
          conclusion: 'failure',
        },
      ],
    },
  ]);
  const r1 = await createHandlers(makeHost(), failed.impl).status(
    new Request(url('/s?branch=copy-edit/abc-1')),
  );
  assert.deepEqual(await r1.json(), { state: 'failed' });
  const none = stubFetch(200, [[], { workflow_runs: [] }]);
  const r2 = await createHandlers(makeHost(), none.impl).status(
    new Request(url('/s?branch=copy-edit/abc-1')),
  );
  assert.deepEqual(await r2.json(), { state: 'none' });
});

test('default rate slot is released when dispatch fails', async () => {
  let n = 0;
  const impl = (async () =>
    new Response(null, { status: n++ === 0 ? 500 : 204 })) as typeof fetch;
  const h = createHandlers(makeHost(), impl);
  assert.equal((await h.submit(post({ edits: [edit] }))).status, 502);
  assert.equal((await h.submit(post({ edits: [edit] }))).status, 202);
  assert.equal((await h.submit(post({ edits: [edit] }))).status, 429);
});

test('default rate slot is not consumed by a rejected submit', async () => {
  const h = createHandlers(makeHost(), stubFetch().impl);
  assert.equal(
    (await h.submit(post({ edits: [{ ...edit, from: 'Old' }] }))).status,
    409,
  );
  assert.equal((await h.submit(post({ edits: [edit] }))).status, 202);
});

test('default rate limit expires after 60 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const h = createHandlers(makeHost(), stubFetch().impl);
  assert.equal((await h.submit(post({ edits: [edit] }))).status, 202);
  t.mock.timers.tick(61_000);
  assert.equal((await h.submit(post({ edits: [edit] }))).status, 202);
});

test('custom rateLimit is not called when checks fail, called once on success', async () => {
  let n = 0;
  const host = makeHost({
    hooks: {
      rateLimit: async () => {
        n += 1;
        return null;
      },
    },
  });
  const h = createHandlers(host, stubFetch().impl);
  await h.submit(post({ edits: [{ ...edit, from: 'Old' }] }));
  await h.submit(post({ edits: [] }));
  await h.submit(post('nope'));
  assert.equal(n, 0);
  assert.equal((await h.submit(post({ edits: [edit] }))).status, 202);
  assert.equal(n, 1);
});

test('submit 503 when the rate limiter throws, with no detail', async () => {
  const tags: string[] = [];
  const host = makeHost({
    hooks: {
      rateLimit: async () => {
        throw new Error('redis host 10.0.0.1');
      },
      report: (t) => void tags.push(t),
    },
  });
  const { impl, calls } = stubFetch();
  const r = await createHandlers(host, impl).submit(post({ edits: [edit] }));
  assert.equal(r.status, 503);
  assert.ok(!(await r.text()).includes('redis'));
  assert.deepEqual(tags, ['copy-editor.rateLimit']);
  assert.equal(calls.length, 0);
});

test('a streamed body is aborted past the cap without reading it all', async () => {
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      pulled += 1;
      c.enqueue(new Uint8Array(10));
    },
    cancel() {
      cancelled = true;
    },
  });
  const req = new Request(url(), {
    method: 'POST',
    body: stream,
    duplex: 'half',
  } as RequestInit);
  const r = await createHandlers(
    makeHost({ maxBodyBytes: 25 }),
    stubFetch().impl,
  ).submit(req);
  assert.equal(r.status, 413);
  assert.ok(cancelled);
  assert.ok(pulled < 10);
});

test('submit 400 when the body cannot be read', async () => {
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      c.error(new Error('socket reset'));
    },
  });
  const req = new Request(url(), {
    method: 'POST',
    body: stream,
    duplex: 'half',
  } as RequestInit);
  const r = await createHandlers(makeHost(), stubFetch().impl).submit(req);
  assert.equal(r.status, 400);
  assert.ok(!(await r.text()).includes('socket'));
});

test('empty edits are refused before any host I/O', async () => {
  let listed = 0;
  const host = makeHost({
    listStrings: async () => {
      listed += 1;
      return [];
    },
  });
  const r = await createHandlers(host, stubFetch().impl).submit(
    post({ edits: [] }),
  );
  assert.equal(r.status, 422);
  assert.equal(listed, 0);
});

test('dispatch non-204 reports the status number only and drains the body', async () => {
  const reports: string[] = [];
  let cancelled = false;
  const failing = (async () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('secret body'));
        },
        cancel() {
          cancelled = true;
        },
      }),
      { status: 403 },
    )) as unknown as typeof fetch;
  const host = makeHost({
    hooks: { report: (_t, e) => void reports.push(String(e)) },
  });
  const r = await createHandlers(host, failing).submit(post({ edits: [edit] }));
  assert.equal(r.status, 502);
  assert.ok(cancelled);
  assert.equal(reports.length, 1);
  assert.ok(reports[0]!.includes('403'));
  assert.ok(!reports[0]!.includes('secret body'));
});

test('dispatch passes a 422 from GitHub through', async () => {
  const r = await createHandlers(makeHost(), stubFetch(422).impl).submit(
    post({ edits: [edit] }),
  );
  assert.equal(r.status, 422);
});

test('status matches the branch as a whole word, not a substring', async () => {
  const { impl, calls } = stubFetch(200, [
    [],
    {
      workflow_runs: [
        {
          display_title: 'copy-edit copy-edit/abc-12',
          status: 'in_progress',
          conclusion: null,
        },
      ],
    },
  ]);
  const h = createHandlers(makeHost(), impl);
  const r = await h.status(new Request(url('/s?branch=copy-edit/abc-1')));
  assert.deepEqual(await r.json(), { state: 'none' });
  assert.ok(calls[1]!.url.includes('per_page=100'));
});

test('status exact title token matches', async () => {
  const { impl } = stubFetch(200, [
    [],
    {
      workflow_runs: [
        {
          display_title: 'copy-edit copy-edit/abc-1',
          status: 'in_progress',
          conclusion: null,
        },
      ],
    },
  ]);
  const r = await createHandlers(makeHost(), impl).status(
    new Request(url('/s?branch=copy-edit/abc-1')),
  );
  assert.deepEqual(await r.json(), { state: 'running' });
});

for (const code of [401, 403, 404, 429, 500]) {
  test(`status returns error and reports ${code} when GitHub is not OK`, async () => {
    const reports: string[] = [];
    const host = makeHost({
      hooks: { report: (_t, e) => void reports.push(String(e)) },
    });
    const r = await createHandlers(host, stubFetch(code).impl).status(
      new Request(url('/s?branch=copy-edit/abc-1')),
    );
    assert.deepEqual(await r.json(), { state: 'error' });
    assert.ok(reports[0]!.includes(String(code)));
  });
}

test('status returns error when the run lookup is not OK', async () => {
  let n = 0;
  const impl = (async () =>
    n++ === 0
      ? new Response('[]', { status: 200 })
      : new Response(null, { status: 503 })) as unknown as typeof fetch;
  const r = await createHandlers(makeHost(), impl).status(
    new Request(url('/s?branch=copy-edit/abc-1')),
  );
  assert.deepEqual(await r.json(), { state: 'error' });
});

test('11th submit attempt in a window is 429 without calling listStrings', async () => {
  let listed = 0;
  const host = makeHost({
    listStrings: async () => {
      listed += 1;
      return [];
    },
  });
  const h = createHandlers(host, stubFetch().impl);
  for (let i = 0; i < 10; i++) {
    assert.equal(
      (await h.submit(post({ edits: [{ ...edit, key: 'x' }] }))).status,
      404,
    );
  }
  assert.equal(listed, 10);
  const r = await h.submit(post({ edits: [{ ...edit, key: 'x' }] }));
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get('retry-after')) >= 1);
  assert.equal(listed, 10);
});

for (const bad of [Number.NaN, Infinity, 0, -5]) {
  test(`maxBodyBytes ${bad} falls back to the default`, async () => {
    const h = createHandlers(makeHost({ maxBodyBytes: bad }), stubFetch().impl);
    const r = await h.submit(post({ edits: [edit] }));
    assert.equal(r.status, 202);
    const big = await createHandlers(
      makeHost({ maxBodyBytes: bad }),
      stubFetch().impl,
    ).submit(post({ edits: [{ ...edit, to: 'x'.repeat(300 * 1024) }] }));
    assert.equal(big.status, 413);
  });
}

test('zero-byte chunks do not stall or grow the body', async () => {
  let n = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      n += 1;
      if (n < 1000) c.enqueue(new Uint8Array(0));
      else {
        c.enqueue(new TextEncoder().encode(JSON.stringify({ edits: [edit] })));
        c.close();
      }
    },
  });
  const req = new Request(url(), {
    method: 'POST',
    body: stream,
    duplex: 'half',
  } as RequestInit);
  const r = await createHandlers(makeHost(), stubFetch().impl).submit(req);
  assert.equal(r.status, 202);
});

test('submit 500 when validate throws, with no detail', async () => {
  const tags: string[] = [];
  const host = makeHost({
    validate: () => {
      throw new Error('rule engine exploded');
    },
    hooks: { report: (t) => void tags.push(t) },
  });
  const { impl, calls } = stubFetch();
  const r = await createHandlers(host, impl).submit(post({ edits: [edit] }));
  assert.equal(r.status, 500);
  assert.ok(!(await r.text()).includes('exploded'));
  assert.deepEqual(tags, ['copy-editor.validate']);
  assert.equal(calls.length, 0);
});

test('a never-resolving rateLimit hook times out to 503', async () => {
  const host = makeHost({
    hooks: { rateLimit: () => new Promise<number | null>(() => undefined) },
  });
  const { impl, calls } = stubFetch();
  const r = await createHandlers(host, impl, { rateTimeoutMs: 20 }).submit(
    post({ edits: [edit] }),
  );
  assert.equal(r.status, 503);
  assert.equal(calls.length, 0);
});

test('two status calls within the TTL make one set of GitHub calls', async () => {
  const { impl, calls } = stubFetch(200, [
    [{ html_url: 'https://github.example.test/pr/1' }],
  ]);
  const h = createHandlers(makeHost(), impl);
  const q = () => new Request(url('/s?branch=copy-edit/abc-1'));
  const a = await h.status(q());
  const b = await h.status(q());
  assert.deepEqual(await a.json(), await b.json());
  assert.equal(calls.length, 1);
});

test('status calls again after the TTL', async () => {
  const { impl, calls } = stubFetch(200, [[], { workflow_runs: [] }, [], {}]);
  const h = createHandlers(makeHost(), impl, { statusTtlMs: 0 });
  const q = () => new Request(url('/s?branch=copy-edit/abc-1'));
  await h.status(q());
  await h.status(q());
  assert.equal(calls.length, 4);
});

test('a broken target fails closed with a report tag', async () => {
  const tags: string[] = [];
  const host = {
    ...makeHost({ hooks: { report: (t) => void tags.push(t) } }),
    target: undefined,
  } as unknown as ReturnType<typeof makeHost>;
  const { impl, calls } = stubFetch();
  const h = createHandlers(host, impl);
  const s = await h.submit(post({ edits: [edit] }));
  assert.equal(s.status, 502);
  const st = await h.status(new Request(url('/s?branch=copy-edit/abc-1')));
  assert.deepEqual(await st.json(), { state: 'error' });
  assert.deepEqual(tags, ['copy-editor.dispatch', 'copy-editor.status']);
  assert.equal(calls.length, 0);
});

test('status error report has the HTTP code and not the credential', async () => {
  const reports: string[] = [];
  const host = makeHost({
    hooks: { report: (_t, e) => void reports.push(String(e)) },
  });
  const r = await createHandlers(host, stubFetch(403).impl).status(
    new Request(url('/s?branch=copy-edit/abc-1')),
  );
  assert.deepEqual(await r.json(), { state: 'error' });
  assert.ok(reports[0]!.includes('403'));
  assert.ok(!reports.join().includes(SECRET));
});

test('a status transport throw does not leak the credential', async () => {
  const reports: string[] = [];
  const failing = (async () => {
    throw new Error(`boom ${SECRET}`);
  }) as unknown as typeof fetch;
  const host = makeHost({
    hooks: { report: (_t, e) => void reports.push(String(e)) },
  });
  const r = await createHandlers(host, failing).status(
    new Request(url('/s?branch=copy-edit/abc-1')),
  );
  assert.ok(!(await everything(r)).includes(SECRET));
  assert.ok(!reports.join().includes(SECRET));
});
