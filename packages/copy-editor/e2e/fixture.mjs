// A fixture host app and a stub copy-editor server, for the phone and desktop probe. Dev-only.
// Needs esbuild, react and react-dom, which the kit does not depend on: point E2E_ESBUILD and
// E2E_REACT_MODULES at installs you already have (see README "UI" section).
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export const ROWS = [
  {
    key: 'home.title',
    file: 'home.ts',
    text: 'Plan your week',
    fills: [],
    context: 'heading',
    readOnly: false,
  },
  {
    key: 'home.greeting',
    file: 'home.ts',
    text: 'Welcome back, {name}!',
    fills: ['name'],
    context: 'greeting',
    readOnly: false,
  },
  {
    key: 'home.support',
    file: 'home.ts',
    text: 'Support hours differ by region',
    fills: [],
    context: 'note',
    readOnly: true,
    readOnlyReason: 'Built by a function in code',
  },
  {
    key: 'home.body',
    file: 'home.ts',
    text: 'A long line of text that wraps on a narrow screen so the layout has to hold up without scrolling sideways.',
    fills: [],
    context: 'body',
    readOnly: false,
  },
  {
    key: 'home.link',
    file: 'home.ts',
    text: 'Review the list',
    fills: [],
    context: 'link',
    readOnly: false,
  },
];

async function load(spec, fromEnv) {
  const target = fromEnv ?? spec;
  if (path.isAbsolute(target)) return createRequire(import.meta.url)(target);
  const mod = await import(target);
  return mod.default ?? mod;
}

/** Bundle the fixture host once; every server below serves the same output. */
export async function buildFixture() {
  const esbuild = await load('esbuild', process.env.E2E_ESBUILD);
  const mods = process.env.E2E_REACT_MODULES;
  const alias = mods
    ? {
        react: path.join(mods, 'react'),
        'react-dom': path.join(mods, 'react-dom'),
      }
    : {};
  const built = await esbuild.build({
    entryPoints: [path.join(here, 'fixture-client.mjs')],
    bundle: true,
    splitting: true,
    format: 'esm',
    outdir: '/out',
    write: false,
    jsx: 'automatic',
    alias,
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'error',
  });
  // The chunk holding the overlay, found by a marker it renders, so the probe can tell whether it
  // loaded. Failing loudly here keeps "the chunk was never fetched" from passing for nothing.
  const overlay = built.outputFiles.find((f) =>
    f.text.includes('data-copy-editor-bar'),
  );
  if (!overlay)
    throw new Error('fixture: overlay chunk marker not found in the bundle');
  const overlayChunk = `/${path.basename(overlay.path)}`;
  if (path.basename(overlay.path).startsWith('fixture-client')) {
    throw new Error('fixture: the overlay is not a separate chunk');
  }
  return { outputFiles: built.outputFiles, overlayChunk };
}

/**
 * `rows` picks what the rows route does: `ok`, `404` (a gate that is shut), `500` (a broken
 * server) or `hang` (never answers).
 */
export async function startFixture({ bundle, rows = 'ok' } = {}) {
  const built = bundle ?? (await buildFixture());
  const files = new Map(
    built.outputFiles.map((f) => [`/${path.basename(f.path)}`, f]),
  );
  const state = {
    submitted: [],
    statusCalls: 0,
    chunkRequests: [],
    overlayChunk: built.overlayChunk,
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const send = (code, type, body) => {
      res.writeHead(code, {
        'content-type': type,
        'cache-control': 'no-store',
      });
      res.end(body);
    };
    if (url.pathname === '/') {
      return send(
        200,
        'text/html',
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><link rel="stylesheet" href="/fixture-client.css"><style>body{margin:0;font-family:system-ui}main{padding:16px}</style></head><body><div id="root"></div><script type="module" src="/fixture-client.js"></script></body></html>`,
      );
    }
    if (url.pathname === '/favicon.ico') return send(204, 'image/x-icon', '');
    const file = files.get(url.pathname);
    if (file) {
      if (file.path.endsWith('.js')) state.chunkRequests.push(url.pathname);
      return send(
        200,
        file.path.endsWith('.css') ? 'text/css' : 'text/javascript',
        file.contents,
      );
    }
    if (url.pathname === '/api/copy-editor/rows') {
      if (rows === 'hang') return;
      if (rows === '404') return send(404, 'text/plain', '');
      if (rows === '500') return send(500, 'text/plain', '');
      return send(200, 'application/json', JSON.stringify({ rows: ROWS }));
    }
    if (url.pathname === '/api/copy-editor/submit' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          state.submitted.push(JSON.parse(body));
        } catch {
          return send(400, 'text/plain', '');
        }
        send(
          202,
          'application/json',
          JSON.stringify({ branch: 'copy-edit/fixture-1' }),
        );
      });
      return;
    }
    if (url.pathname === '/api/copy-editor/status') {
      state.statusCalls++;
      // The workflow is stubbed: one running answer, then a pull request.
      return send(
        200,
        'application/json',
        JSON.stringify(
          state.statusCalls < 2
            ? { state: 'running' }
            : { state: 'pr', prUrl: 'https://github.com/example/site/pull/1' },
        ),
      );
    }
    send(404, 'text/plain', '');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    state,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
