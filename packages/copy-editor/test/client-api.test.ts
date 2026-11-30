import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEditStore } from '../src/client/store.ts';
import {
  createApiClient,
  MAX_RETRY_AFTER,
  parseRetryAfter,
} from '../src/client/api.ts';
import {
  createSubmission,
  isTerminal,
  pollStatus,
  retryDelayMs,
  type StatusPoll,
} from '../src/client/submission.ts';

type Call = { url: string; init: RequestInit };
function stub(respond: (call: Call) => Response | Promise<Response>): {
  fetch: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const call = { url, init };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}
const client = (s: ReturnType<typeof stub>, basePath = '/api/ce/') =>
  createApiClient({ basePath, fetch: s.fetch });

test('base path joins without a double slash and status encodes the branch', async () => {
  const s = stub(() => Response.json({ state: 'running' }));
  await client(s).status('copy-edit/1-ab');
  await client(s, '/x').rows();
  assert.equal(s.calls[0]!.url, '/api/ce/status?branch=copy-edit%2F1-ab');
  assert.equal(s.calls[1]!.url, '/x/rows');
});

test('rows parses the wire shape and drops malformed rows', async () => {
  const good = {
    key: 'k',
    file: 'f',
    text: 't',
    fills: [],
    context: '',
    readOnly: false,
  };
  const s = stub(() => Response.json({ rows: [good, { key: 1 }] }));
  const res = await client(s).rows();
  assert.deepEqual(res.ok && res.data, [good]);
});

test('submit posts the edits body and returns the branch', async () => {
  const s = stub(() =>
    Response.json({ branch: 'copy-edit/1-ab' }, { status: 202 }),
  );
  const edits = [{ key: 'k', from: ' a', to: 'b ' }];
  const res = await client(s).submit(edits);
  assert.deepEqual(res.ok && res.data, { branch: 'copy-edit/1-ab' });
  assert.deepEqual(JSON.parse(s.calls[0]!.init.body as string), { edits });
  assert.equal(s.calls[0]!.init.method, 'POST');
});

test('non-OK statuses map to typed errors', async () => {
  const kinds: Record<number, string> = {
    401: 'unauthorized',
    404: 'not-found',
    409: 'stale',
    413: 'too-large',
    422: 'rejected',
    429: 'rate-limited',
    503: 'unavailable',
    500: 'unavailable',
    418: 'unexpected',
  };
  for (const [status, kind] of Object.entries(kinds)) {
    const s = stub(
      () =>
        new Response('<html>secret page</html>', { status: Number(status) }),
    );
    const res = await client(s).submit([{ key: 'k', from: 'a', to: 'b' }]);
    assert.ok(!res.ok);
    assert.equal(res.error.kind, kind);
    assert.equal(res.error.status, Number(status));
    assert.ok(!JSON.stringify(res.error).includes('secret'));
  }
});

test('429 carries Retry-After and 422 carries key and capped reasons', async () => {
  const r429 = stub(
    () => new Response(null, { status: 429, headers: { 'retry-after': '42' } }),
  );
  const a = await client(r429).submit([{ key: 'k', from: 'a', to: 'b' }]);
  assert.ok(!a.ok && a.error.retryAfter === 42);
  const r422 = stub(() =>
    Response.json(
      { key: 'k', reasons: ['bad', 5, 'x'.repeat(999)], extra: 'no' },
      { status: 422 },
    ),
  );
  const b = await client(r422).submit([{ key: 'k', from: 'a', to: 'b' }]);
  assert.ok(!b.ok);
  assert.equal(b.error.key, 'k');
  assert.equal(b.error.reasons?.length, 2);
  assert.equal(b.error.reasons?.[1]?.length, 300);
  assert.ok(!('extra' in b.error));
});

test('network failure and odd 200 bodies are typed, not thrown', async () => {
  const down = createApiClient({
    basePath: '/x',
    fetch: (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch,
  });
  const a = await down.rows();
  assert.ok(!a.ok && a.error.kind === 'network');
  const odd = await client(
    stub(() => new Response('nope', { status: 200 })),
  ).status('b');
  assert.ok(!odd.ok && odd.error.kind === 'unexpected');
  const bad = await client(
    stub(() => Response.json({ state: 'weird' })),
  ).status('b');
  assert.ok(!bad.ok);
});

test('status keeps only http(s) PR links', async () => {
  const ok = await client(
    stub(() =>
      Response.json({ state: 'pr', prUrl: 'https://example.test/pr/1' }),
    ),
  ).status('b');
  assert.deepEqual(ok.ok && ok.data, {
    state: 'pr',
    prUrl: 'https://example.test/pr/1',
  });
  const js = await client(
    stub(() => Response.json({ state: 'pr', prUrl: 'javascript:alert(1)' })),
  ).status('b');
  assert.deepEqual(js.ok && js.data, { state: 'pr' });
  assert.equal(isTerminal({ state: 'running' }), false);
  assert.equal(isTerminal({ state: 'error' }), true);
});

const KEY = 'test:v1';
const memStore = () => createEditStore(KEY, { storage: null, events: null });
const seeded = () => {
  const store = memStore();
  store.set('k', 'b', 'a');
  return store;
};
const GO = { rowsReady: true, allowUnsaved: true };

test('useSubmission core blocks a second submit while one is in flight', async () => {
  let release: (r: Response) => void = () => undefined;
  const s = stub(() => new Promise<Response>((r) => void (release = r)));
  const sub = createSubmission(client(s), seeded());
  const first = sub.submit(GO);
  assert.equal(await sub.submit(GO), false);
  assert.equal(s.calls.length, 1);
  assert.equal(sub.getState().phase, 'submitting');
  release(Response.json({ branch: 'copy-edit/1-a' }, { status: 202 }));
  assert.equal(await first, true);
  assert.deepEqual(sub.getState(), {
    phase: 'submitted',
    branch: 'copy-edit/1-a',
  });
});

test('an accepted submit clears the sent edits, so a second submit sends nothing', async () => {
  const store = seeded();
  const s = stub(() =>
    Response.json({ branch: 'copy-edit/1-a' }, { status: 202 }),
  );
  const sub = createSubmission(client(s), store);
  assert.equal(await sub.submit(GO), true);
  assert.deepEqual(store.entries(), []);
  assert.equal(await sub.submit(GO), false);
  assert.equal(s.calls.length, 1);
});

test('an edit changed during the request is kept', async () => {
  const store = seeded();
  const sub = createSubmission(
    client(
      stub(() => {
        store.set('k', 'again', 'a');
        return Response.json({ branch: 'copy-edit/1-a' }, { status: 202 });
      }),
    ),
    store,
  );
  await sub.submit(GO);
  assert.deepEqual(store.entries(), [{ key: 'k', from: 'a', to: 'again' }]);
});

test('a failed submit keeps the edits', async () => {
  const store = seeded();
  const sub = createSubmission(
    client(stub(() => new Response(null, { status: 503 }))),
    store,
  );
  assert.equal(await sub.submit(GO), false);
  assert.equal(store.entries().length, 1);
});

test('submit is refused before any request unless rows are ready and edits are saved', async () => {
  const s = stub(() => Response.json({ branch: 'b' }, { status: 202 }));
  const sub = createSubmission(client(s), seeded());
  assert.equal(await sub.submit({ rowsReady: false }), false);
  let st = sub.getState();
  assert.ok(st.phase === 'error' && st.error.kind === 'not-ready');
  assert.equal(await sub.submit({ rowsReady: true }), false);
  st = sub.getState();
  assert.ok(st.phase === 'error' && st.error.kind === 'unsaved');
  assert.equal(s.calls.length, 0);
});

test('submission surfaces 409 as stale and 429 retry time', async () => {
  const stale = createSubmission(
    client(stub(() => Response.json({ key: 'k' }, { status: 409 }))),
    seeded(),
  );
  await stale.submit(GO);
  const st = stale.getState();
  assert.ok(
    st.phase === 'error' && st.error.kind === 'stale' && st.error.key === 'k',
  );
  const limited = createSubmission(
    client(
      stub(
        () =>
          new Response(null, { status: 429, headers: { 'retry-after': '30' } }),
      ),
    ),
    seeded(),
  );
  await limited.submit(GO);
  const lt = limited.getState();
  assert.ok(lt.phase === 'error' && lt.error.retryAfter === 30);
  assert.equal(
    await createSubmission(client(stub(() => run())), memStore()).submit(GO),
    false,
  );
});

test('the request body holds only key, from and to', async () => {
  const s = stub(() => Response.json({ branch: 'b' }, { status: 202 }));
  const extra = { key: 'k', from: 'a', to: 'b', admin: true } as never;
  await client(s).submit([extra]);
  assert.deepEqual(JSON.parse(s.calls[0]!.init.body as string), {
    edits: [{ key: 'k', from: 'a', to: 'b' }],
  });
});

test('a request that hangs times out as a network error and submit recovers', async () => {
  const hang = ((_: string, init: RequestInit) =>
    new Promise((_res, rej) =>
      init.signal?.addEventListener('abort', () => rej(new Error('aborted'))),
    )) as unknown as typeof fetch;
  // AbortSignal.timeout does not keep the loop alive; this does, so the test cannot exit early.
  const keep = setTimeout(() => undefined, 5000);
  const c = createApiClient({ basePath: '/x', fetch: hang, timeoutMs: 10 });
  const sub = createSubmission(c, seeded());
  assert.equal(await sub.submit(GO), false);
  const st = sub.getState();
  assert.ok(st.phase === 'error' && st.error.kind === 'network');
  assert.equal(await sub.submit(GO), false);
  assert.equal(sub.getState().phase, 'error');
  clearTimeout(keep);
});

test('an error body is read only up to a cap', async () => {
  const big = JSON.stringify({ key: 'k', reasons: ['x'.repeat(200_000)] });
  const res = await client(
    stub(() => new Response(big, { status: 422 })),
  ).submit([{ key: 'k', from: 'a', to: 'b' }]);
  assert.ok(!res.ok && res.error.kind === 'rejected');
  assert.equal(res.error.key, undefined);
  assert.equal(res.error.reasons, undefined);
});

test('poll ends in timeout at the wall-clock deadline', async () => {
  let t = 0;
  const seen: StatusPoll[] = [];
  await new Promise<void>((resolve) => {
    pollStatus(
      client(stub(() => run())),
      'b',
      (p) => {
        seen.push(p);
        if (p.phase === 'timeout') resolve();
      },
      { intervalMs: 0, deadlineMs: 100, now: () => (t += 40) },
    );
  });
  assert.deepEqual(seen.at(-1), { phase: 'timeout' });
});

test('Retry-After: digits only, HTTP date, clamped, bad forms refused', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(parseRetryAfter('12', now), 12);
  assert.equal(parseRetryAfter('12abc', now), null);
  assert.equal(parseRetryAfter('-5', now), null);
  assert.equal(parseRetryAfter('0', now), null);
  assert.equal(parseRetryAfter('1.5', now), null);
  assert.equal(parseRetryAfter(null, now), null);
  assert.equal(parseRetryAfter('Thu, 01 Jan 2026 00:00:30 GMT', now), 30);
  assert.equal(parseRetryAfter('Wed, 31 Dec 2025 23:00:00 GMT', now), null);
  assert.equal(parseRetryAfter('99999999', now), MAX_RETRY_AFTER);
});

function poll(
  responses: Response[],
  opts: Parameters<typeof pollStatus>[3] = {},
): Promise<StatusPoll[]> {
  const queue = [...responses];
  const c = client(
    stub(() => queue.shift() ?? Response.json({ state: 'running' })),
  );
  const seen: StatusPoll[] = [];
  return new Promise((resolve) => {
    pollStatus(
      c,
      'b',
      (p) => {
        seen.push(p);
        if (p.phase !== 'status' || isTerminal(p.status)) resolve(seen);
      },
      { intervalMs: 0, ...opts },
    );
  });
}
const fail = (status: number) => new Response(null, { status });
const run = () => Response.json({ state: 'running' });

test('poll retries transient failures and keeps going', async () => {
  const seen = await poll([
    fail(503),
    fail(503),
    Response.json({ state: 'pr' }),
  ]);
  assert.deepEqual(seen.at(-1), { phase: 'status', status: { state: 'pr' } });
});

test('poll surfaces the error after three failures in a row', async () => {
  const seen = await poll([fail(503), fail(500), fail(503)]);
  const last = seen.at(-1);
  assert.ok(last?.phase === 'error' && last.error.kind === 'unavailable');
});

test('a success resets the failure count', async () => {
  const seen = await poll([
    fail(503),
    fail(503),
    run(),
    fail(503),
    fail(503),
    Response.json({ state: 'failed' }),
  ]);
  assert.deepEqual(seen.at(-1), {
    phase: 'status',
    status: { state: 'failed' },
  });
});

test('poll treats 404 as terminal at once and honors a 429', async () => {
  const seen = await poll([fail(404)]);
  assert.ok(seen[0]?.phase === 'error' && seen[0].error.kind === 'not-found');
  assert.equal(
    retryDelayMs({ kind: 'rate-limited', status: 429, retryAfter: 30 }, 3000),
    30000,
  );
  assert.equal(retryDelayMs({ kind: 'network', status: 0 }, 3000), 3000);
  const r429 = await poll([
    new Response(null, { status: 429 }),
    Response.json({ state: 'pr' }),
  ]);
  assert.equal(r429.at(-1)?.phase, 'status');
});

test('poll ends in timeout after maxPolls', async () => {
  const queue: StatusPoll[] = [];
  await new Promise<void>((resolve) => {
    pollStatus(
      client(stub(() => run())),
      'b',
      (p) => {
        queue.push(p);
        if (p.phase === 'timeout') resolve();
      },
      { intervalMs: 0, maxPolls: 3 },
    );
  });
  assert.equal(queue.length, 4);
  assert.deepEqual(queue.at(-1), { phase: 'timeout' });
});

test('a client that throws leaves an error state, not a stuck submit', async () => {
  const bad = {
    ...client(stub(() => new Response())),
    submit: () => Promise.reject(new Error('boom')),
  } as unknown as ReturnType<typeof client>;
  const sub = createSubmission(bad, seeded());
  assert.equal(await sub.submit(GO), false);
  const state = sub.getState();
  assert.equal(state.phase, 'error');
  // A second try is allowed again.
  assert.equal(await sub.submit(GO), false);
});
