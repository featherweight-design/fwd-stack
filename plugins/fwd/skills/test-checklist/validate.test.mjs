// node --test validate.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeRoute, routeMatches, validateList } from './validate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fx = (name) => join(here, 'fixtures', name);
const base = () => JSON.parse(readFileSync(fx('list.json'), 'utf8'));
const opts = {
  routes: [
    '/',
    '/notes',
    '/notes/[id]',
    '/settings',
    '/settings/delete-account',
  ],
  features: ['sharing'],
  environments: ['staging', 'production'],
};
const items = (l) => l.sections.flatMap((s) => s.items);
const find = (l, id) => items(l).find((i) => i.id === id);
const run = (list, o = opts) => validateList(list, o);

test('passes a complete list', () => {
  const { errors, warnings } = run(base());
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test('fails when a route has no item', () => {
  const { errors } = run(base(), {
    ...opts,
    routes: [...opts.routes, '/billing'],
  });
  assert.deepEqual(errors, ['route /billing has no item']);
});

test('normalises route params', () => {
  assert.equal(normalizeRoute('/notes/[id]'), '/notes/:param');
  assert.equal(normalizeRoute('/notes/:id/'), '/notes/:param');
  assert.equal(
    normalizeRoute('https://staging.example.test/files/[...path]?x=1'),
    '/files/:param',
  );
  assert.equal(normalizeRoute('https://staging.example.test'), '/');
  const l = base();
  find(l, 'open-note').where = { staging: '/notes/:id' };
  assert.deepEqual(run(l).errors, []);
});

test('normalises optional catch-alls, route groups, slots and intercepting prefixes', () => {
  assert.equal(normalizeRoute('/docs/[[...slug]]'), '/docs/:param');
  assert.equal(normalizeRoute('/(marketing)/pricing'), '/pricing');
  assert.equal(normalizeRoute('/@modal/notes/[id]'), '/notes/:param');
  assert.equal(normalizeRoute('/notes/(.)photo/[id]'), '/notes/photo/:param');
  assert.equal(normalizeRoute('/(..)(..)photo'), '/photo');
});

test('a concrete path covers a param route, segment by segment', () => {
  assert.equal(routeMatches('/notes/abc123', '/notes/[id]'), true);
  assert.equal(routeMatches('/notes/abc123', '/notes'), false);
  assert.equal(routeMatches('/notes/abc123/edit', '/notes/[id]'), false);
  assert.equal(routeMatches('/notes/abc123', '/tasks/[id]'), false);
  const l = base();
  find(l, 'open-note').where = { staging: '/notes/abc123' };
  assert.deepEqual(run(l).errors, []);
});

test('a route covered only by a non-default environment where entry counts', () => {
  const l = base();
  find(l, 'open-settings').where = { production: '/settings' };
  assert.deepEqual(run(l).errors, []);
});

test('feature coverage matches a whole word or phrase, not a substring', () => {
  const { errors } = run(base(), {
    ...opts,
    features: ['share', 'Turn on sharing', 'a.c'],
  });
  assert.deepEqual(errors, [
    'feature share has no item',
    'feature a.c has no item',
  ]);
});

test('fails when a feature has no item', () => {
  const { errors } = run(base(), { ...opts, features: ['sharing', 'themes'] });
  assert.deepEqual(errors, ['feature themes has no item']);
});

test('fails on an unverified marker', () => {
  const l = base();
  find(l, 'open-home').steps[1] = 'Tap [[?Get started]]';
  assert.match(run(l).errors.join(), /open-home has an unverified label/);
});

test('fails when the destructive section is not last', () => {
  const l = base();
  l.sections.reverse();
  const { errors } = run(l);
  assert.match(
    errors.join('\n'),
    /destructive section danger must be the last section/,
  );
});

test('fails when a destructive item is outside the destructive section', () => {
  const l = base();
  find(l, 'open-settings').tags = ['destructive'];
  assert.match(
    run(l).errors.join(),
    /destructive item open-settings is outside/,
  );
});

test('fails on a requires id that does not exist', () => {
  const l = base();
  find(l, 'write-note').requires = ['nope'];
  assert.match(
    run(l).errors.join(),
    /write-note requires nope, which does not exist/,
  );
});

test('fails on a requires cycle and names it', () => {
  const l = base();
  find(l, 'open-home').requires = ['open-note'];
  const cycle = run(l).errors.find((e) => e.startsWith('requires cycle'));
  assert.ok(cycle, 'a cycle error is reported');
  for (const id of ['open-home', 'write-note', 'open-note'])
    assert.match(cycle, new RegExp(id));
});

test('fails when a required item comes later in the list', () => {
  const l = base();
  find(l, 'open-home').requires = ['write-note'];
  find(l, 'write-note').requires = [];
  assert.match(
    run(l).errors.join(),
    /open-home requires write-note, which does not come earlier/,
  );
});

test('fails on a where key that is not a configured environment', () => {
  const l = base();
  find(l, 'open-home').where = { staging: '/', prod: '/' };
  assert.deepEqual(run(l).errors, [
    'item open-home where key "prod" is not one of the environments (staging, production)',
  ]);
});

test('warns on an empty section', () => {
  const l = base();
  l.sections.splice(1, 0, {
    id: 'empty',
    title: 'Empty',
    defaultEnv: 'staging',
    items: [],
  });
  const { errors, warnings } = run(l);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, ['section empty has no items']);
});

test('warns on an item with no see', () => {
  const l = base();
  find(l, 'open-home').see = '';
  assert.deepEqual(run(l).warnings, ['item open-home has no see']);
});

test('reports schema errors and stops', () => {
  const l = base();
  find(l, 'open-home').id = 'Bad Id';
  const { errors } = run(l);
  assert.match(errors.join(), /does not match/);
});

test('an empty list has no errors and no warnings', () => {
  const l = {
    title: 'Empty',
    before: { title: 'Before', items: [] },
    sections: [],
  };
  assert.deepEqual(run(l, { routes: [], features: [], environments: [] }), {
    errors: [],
    warnings: [],
  });
});

test('CLI exits 1 on error and 0 on clean', () => {
  const cli = (routes, extra = []) =>
    spawnSync(
      process.execPath,
      [
        join(here, 'validate.mjs'),
        '--list',
        fx('list.json'),
        '--config',
        fx('fwd.json'),
        '--routes',
        fx(routes),
        ...extra,
      ],
      { encoding: 'utf8' },
    );
  const clean = cli('routes.txt', ['--features', fx('features.txt')]);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.match(clean.stdout, /ok/);
  const bad = cli('routes-extra.txt');
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /route \/billing has no item/);
});
