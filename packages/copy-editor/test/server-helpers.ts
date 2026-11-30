import type { CopyHost, CopyString } from '../src/core/types.ts';

export const SECRET = 'tok-secret-123';
export const SECRET_ENV = 'COPY_EDITOR_TEST_SECRET';

export const row = (over: Partial<CopyString> = {}): CopyString => ({
  key: 'k1',
  file: 'a.ts',
  text: 'Hello',
  fills: [],
  context: 'a',
  readOnly: false,
  ...over,
});

export function makeHost(over: Partial<CopyHost> = {}): CopyHost {
  return {
    listStrings: async () => [
      row(),
      row({ key: 'ro', readOnly: true, readOnlyReason: 'arrow function' }),
    ],
    applyEdits: async () => ({ files: 0, edits: 0 }),
    validate: () => [],
    isEditor: async () => ({ id: 'ed1' }),
    environment: () => 'staging',
    stagingHosts: ['staging.example.test'],
    target: { repo: 'org/app', workflowFile: 'copy.yml', baseBranch: 'main' },
    userAgent: 'copy-editor-test',
    tokenEnvName: SECRET_ENV,
    ...over,
  };
}

export const url = (path = '/api/copy', host = 'staging.example.test') =>
  `https://${host}${path}`;

export function post(body: unknown, host?: string, headers = {}) {
  return new Request(url('/api/copy', host), {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

export type Call = { url: string; init: RequestInit };
export function stubFetch(status = 204, payloads: unknown[] = []) {
  const calls: Call[] = [];
  const impl = (async (u: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(u), init: init ?? {} });
    const body = payloads.shift();
    return new Response(body === undefined ? null : JSON.stringify(body), {
      status: body === undefined ? status : 200,
    });
  }) as typeof fetch;
  return { impl, calls };
}
