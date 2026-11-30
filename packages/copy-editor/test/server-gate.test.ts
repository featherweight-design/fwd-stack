import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gate } from '../src/server/gate.ts';
import { createHandlers } from '../src/server/index.ts';
import { makeHost, url } from './server-helpers.ts';

const get = (host?: string, headers = {}) =>
  new Request(url('/api/copy', host), { headers });

async function expect404(res: Promise<Response>) {
  const r = await res;
  assert.equal(r.status, 404);
  assert.equal(await r.text(), '');
}

test('404 when environment is not staging', async () => {
  const h = createHandlers(makeHost({ environment: () => 'other' }));
  await expect404(h.rows(get()));
});

test('404 when env vars say staging but environment() says other (no env var fallback)', async () => {
  const keys = ['VERCEL_ENV', 'NODE_ENV', 'APP_ENV', 'COPY_EDITOR_ENV'];
  const saved = keys.map((k) => [k, process.env[k]] as const);
  for (const k of keys) process.env[k] = 'staging';
  try {
    const h = createHandlers(makeHost({ environment: () => 'other' }));
    await expect404(h.rows(get()));
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('404 when host is not on the allowlist', async () => {
  const h = createHandlers(makeHost());
  await expect404(h.rows(get('prod.example.test')));
});

test('404 when isEditor returns null', async () => {
  const h = createHandlers(makeHost({ isEditor: async () => null }));
  await expect404(h.rows(get()));
});

test('404 when isEditor throws, reported by tag only', async () => {
  const tags: string[] = [];
  const h = createHandlers(
    makeHost({
      isEditor: async () => {
        throw new Error('db detail');
      },
      hooks: { report: (tag) => void tags.push(tag) },
    }),
  );
  const r = await h.rows(get());
  assert.equal(r.status, 404);
  assert.equal(await r.text(), '');
  assert.deepEqual(tags, ['copy-editor.gate']);
});

test('404 when environment throws', async () => {
  const h = createHandlers(
    makeHost({
      environment: () => {
        throw new Error('x');
      },
    }),
  );
  await expect404(h.rows(get()));
});

test('404 when a host call is missing', async () => {
  const host = makeHost() as unknown as Record<string, unknown>;
  delete host['environment'];
  const h = createHandlers(host as never);
  await expect404(h.rows(get()));
});

test('a throwing reporter does not change the result', async () => {
  const h = createHandlers(
    makeHost({
      isEditor: async () => {
        throw new Error('x');
      },
      hooks: {
        report: () => {
          throw new Error('y');
        },
      },
    }),
  );
  await expect404(h.rows(get()));
});

test('forwarded host headers do not widen the allowlist', async () => {
  const h = createHandlers(makeHost());
  await expect404(
    h.rows(
      get('prod.example.test', {
        'x-forwarded-host': 'staging.example.test',
        host: 'staging.example.test',
        forwarded: 'host=staging.example.test',
      }),
    ),
  );
});

test('port is stripped and case folded on the request host', async () => {
  const id = await gate(
    makeHost(),
    new Request('https://STAGING.example.test:8443/x'),
  );
  assert.deepEqual(id, { id: 'ed1' });
});

test('a subdomain of an allowed host is not allowed', async () => {
  const id = await gate(
    makeHost(),
    new Request('https://evil.staging.example.test/x'),
  );
  assert.equal(id, null);
});

test('rows returns the list when the gate passes', async () => {
  const r = await createHandlers(makeHost()).rows(get());
  assert.equal(r.status, 200);
  const data = (await r.json()) as { rows: unknown[] };
  assert.equal(data.rows.length, 2);
});

test('status and submit are gated too', async () => {
  const h = createHandlers(makeHost({ environment: () => 'other' }));
  await expect404(h.status(get()));
  await expect404(h.submit(new Request(url(), { method: 'POST', body: '{}' })));
});

const sub = () => new Request(url(), { method: 'POST', body: '{}' });
const st = () => new Request(url('/s?branch=copy-edit/abc-1'));

test('isEditor null and throwing are 404 on status and submit', async () => {
  for (const isEditor of [
    async () => null,
    async () => {
      throw new Error('x');
    },
  ]) {
    const h = createHandlers(makeHost({ isEditor }));
    await expect404(h.status(st()));
    await expect404(h.submit(sub()));
  }
});

test('an empty or non-string editor id is 404', async () => {
  for (const bad of ['', 7, null, undefined]) {
    const h = createHandlers(
      makeHost({ isEditor: async () => ({ id: bad }) as never }),
    );
    await expect404(h.rows(get()));
    await expect404(h.status(st()));
    await expect404(h.submit(sub()));
  }
});

test('empty stagingHosts is 404', async () => {
  const h = createHandlers(makeHost({ stagingHosts: [] }));
  await expect404(h.rows(get()));
  await expect404(h.status(st()));
  await expect404(h.submit(sub()));
});
