import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApiClient } from '../src/client/api.ts';
import { createSubmission, isTerminal } from '../src/client/submission.ts';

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

test('useSubmission core blocks a second submit while one is in flight', async () => {
  let release: (r: Response) => void = () => undefined;
  const s = stub(() => new Promise<Response>((r) => void (release = r)));
  const sub = createSubmission(client(s));
  const edits = [{ key: 'k', from: 'a', to: 'b' }];
  const first = sub.submit(edits);
  assert.equal(await sub.submit(edits), false);
  assert.equal(s.calls.length, 1);
  assert.equal(sub.getState().phase, 'submitting');
  release(Response.json({ branch: 'copy-edit/1-a' }, { status: 202 }));
  assert.equal(await first, true);
  assert.deepEqual(sub.getState(), {
    phase: 'submitted',
    branch: 'copy-edit/1-a',
  });
});

test('submission surfaces 409 as stale and 429 retry time', async () => {
  const edits = [{ key: 'k', from: 'a', to: 'b' }];
  const stale = createSubmission(
    client(stub(() => Response.json({ key: 'k' }, { status: 409 }))),
  );
  await stale.submit(edits);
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
  );
  await limited.submit(edits);
  const lt = limited.getState();
  assert.ok(lt.phase === 'error' && lt.error.retryAfter === 30);
  assert.equal(await limited.submit([]), false);
});
