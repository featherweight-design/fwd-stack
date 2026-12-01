// node --test render.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { renderPage, scriptOf } from './render.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const base = () =>
  JSON.parse(readFileSync(join(here, 'fixtures', 'list.json'), 'utf8'));
const first = (l) => l.sections[0].items[0];
const listOf = (html) =>
  html.match(
    /<script type="application\/json" id="list">([\s\S]*?)<\/script>/,
  )[1];

test('refuses a list with an unverified label', () => {
  const l = base();
  first(l).steps[0] = 'Tap [[?Missing]]';
  assert.throws(() => renderPage(l), /unverified label/);
});
test('refuses an unverified marker outside item text', () => {
  const l = base();
  l.sections[0].note = 'See [[?Missing]]';
  assert.throws(() => renderPage(l), /sections\[0\]\.note has an unverified/);
});
test('refuses a marker in a where path, a tag and a before item', () => {
  const where = base();
  first(where).where.staging = '/x?[[?A]]';
  assert.throws(() => renderPage(where), /where\.staging has an unverified/);
  const tag = base();
  first(tag).tags = ['[[?B]]'];
  assert.throws(() => renderPage(tag), /tags\[0\] has an unverified/);
  const before = base();
  before.before.items = ['Use [[?C]]'];
  assert.throws(
    () => renderPage(before),
    /before\.items\[0\] has an unverified/,
  );
});
test('an unverified item label is reported once', () => {
  const l = base();
  first(l).steps[0] = 'Tap [[?Missing]]';
  assert.equal(
    (() => {
      try {
        renderPage(l);
      } catch (e) {
        return e.message.split('unverified label').length - 1;
      }
    })(),
    1,
  );
});
test('refuses an export list or an import in an inlined file', () => {
  assert.throws(
    () => renderPage(base(), { logic: 'const a = 1;\nexport { a };' }),
    /logic has a top-level import or export/,
  );
  assert.throws(
    () => renderPage(base(), { extras: "import x from 'y';" }),
    /extras has a top-level import or export/,
  );
  assert.throws(
    () => renderPage(base(), { app: 'export default 1;' }),
    /app has a top-level/,
  );
});
test('refuses an inlined script that does not parse', () => {
  assert.throws(
    () => renderPage(base(), { app: 'function (' }),
    /does not parse/,
  );
});
test('refuses a template without a placeholder', () => {
  const t = readFileSync(join(here, 'template', 'page.html'), 'utf8');
  assert.throws(
    () => renderPage(base(), { template: t.replace('/*SCRIPT*/', '') }),
    /no \/\*SCRIPT\*\/ placeholder/,
  );
});
test('the shell has one script placeholder and a progressbar range', () => {
  const t = readFileSync(join(here, 'template', 'page.html'), 'utf8');
  assert.equal(t.split('/*SCRIPT*/').length - 1, 1);
  assert.ok(!/\/\*(LOGIC|EXTRAS|APP)\*\//.test(t));
  assert.match(t, /aria-valuemin="0"[^>]*aria-valuemax="100"/);
});
test('the two dark palettes declare the same properties', () => {
  const css = readFileSync(join(here, 'template', 'page.css'), 'utf8');
  const props = (block) =>
    Object.fromEntries(
      [...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]]),
    );
  const media = css.match(
    /prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme="light"\]\) \{([^}]*)\}/,
  )[1];
  const forced = css.match(/:root\[data-theme="dark"\] \{([^}]*)\}/)[1];
  assert.ok(Object.keys(props(media)).length > 10);
  assert.deepEqual(props(media), props(forced));
});
test('the tab title is collapsed and capped, the list keeps the full title', () => {
  const l = base();
  l.title = `A\n  ${'long '.repeat(30)}`;
  const html = renderPage(l);
  const tab = html.match(/<title>([^<]*)<\/title>/)[1];
  assert.equal(Array.from(tab).length, 60);
  assert.ok(tab.endsWith('\u2026') && tab.startsWith('A long long'));
  assert.equal(JSON.parse(listOf(html)).title, l.title);
});
test('refuses a list that fails checkList', () => {
  assert.throws(() => renderPage({}), /title is required/);
});
test('escapes </script> in item text', () => {
  const l = base();
  first(l).title = '</script><b>x</b> <!-- a & b';
  const html = renderPage(l);
  assert.equal(html.split('</script').length - 1, 2);
  assert.ok(!html.includes('<!-- a'));
  assert.ok(html.includes('<title>Pebble Notes checklist</title>'));
});
test('inlined JSON round-trips to the input list', () => {
  const l = base();
  first(l).see = 'line\u2028sep & <tags> "quotes"';
  assert.deepEqual(JSON.parse(listOf(renderPage(l))), l);
});
test('output has no external script or stylesheet URL', () => {
  const html = renderPage(base());
  assert.ok(!/<link\b|<script[^>]*\ssrc=|@import|url\(/i.test(html));
});
test('output has the dark mode guards', () => {
  const html = renderPage(base());
  assert.ok(html.includes('@media (prefers-color-scheme: dark)'));
  assert.ok(html.includes(':root:not([data-theme="light"])'));
  assert.ok(html.includes(':root[data-theme="dark"]'));
});
test('output has a body background and 16px gutter', () => {
  const html = renderPage(base());
  assert.match(html, /body\s*{[^}]*background:/);
  assert.match(html, /--gutter:\s*16px/);
  assert.match(html, /padding:\s*0 var\(--gutter\)/);
});
test('output has prefers-reduced-motion', () => {
  assert.ok(renderPage(base()).includes('prefers-reduced-motion: reduce'));
});
test('output declares no capability other than db and downloads in its manifest comment', () => {
  const m = renderPage(base()).match(/capabilities: ([^.]*)\./);
  assert.deepEqual(m[1].split(', ').sort(), ['db', 'downloads']);
});
test('output is under 1 MB for a 300-item list', () => {
  const l = base();
  const proto = first(l);
  l.sections[0].items = Array.from({ length: 300 }, (_, i) => ({
    ...proto,
    id: `item-${i}`,
    requires: [],
  }));
  l.sections[0].items[0].tags = ['new-account'];
  l.sections = [l.sections[0]];
  assert.ok(renderPage(l).length < 1_000_000);
});
test('CLI exits 1 on a refused list and 0 on a clean one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'));
  const run = (l) => {
    writeFileSync(join(dir, 'l.json'), JSON.stringify(l));
    return spawnSync(
      process.execPath,
      [
        join(here, 'render.mjs'),
        '--list',
        join(dir, 'l.json'),
        '--out',
        join(dir, 'p.html'),
      ],
      { encoding: 'utf8' },
    );
  };
  const bad = base();
  first(bad).steps[0] = '[[?X]]';
  const r = run(bad);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unverified/);
  assert.equal(run(base()).status, 0);
});

// ---- the page script, in a small hand-rolled DOM ----

let doc = null;
class N {
  constructor(tag) {
    Object.assign(this, {
      tag,
      children: [],
      attrs: {},
      on: {},
      style: {},
      dataset: {},
    });
    Object.assign(this, {
      className: '',
      value: '',
      hidden: false,
      disabled: false,
      _t: '',
    });
  }
  get textContent() {
    return this._t + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this._t = String(v);
    this.children = [];
  }
  append(...xs) {
    for (const x of xs)
      this.children.push(
        typeof x === 'string' ? Object.assign(new N('#text'), { _t: x }) : x,
      );
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  addEventListener(t, f) {
    (this.on[t] ??= []).push(f);
  }
  focus(o) {
    doc.activeElement = this;
    this.focusOpt = o;
  }
  select() {
    this.selected = true;
  }
  scrollIntoView() {
    scrolled.push(this);
  }
}
const scrolled = [];
const fire = (n, type) => (n.on[type] ?? []).forEach((f) => f({ target: n }));
const find = (root, p, out = []) => {
  if (p(root)) out.push(root);
  root.children.forEach((c) => find(c, p, out));
  return out;
};
const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
};

async function boot({
  list = base(),
  dbNull = false,
  failWith = null,
  plan = [],
  sumPlan = [], // the same, for writes to summary docs, so result-write plans stay exact
  onGet = null,
  runId = '',
  seed = [],
  hold = null,
  dl = null,
  nav = {},
  stored = {},
  storageThrows = false,
  stub = false, // use fixtures/stub-claude.js as window.claude instead of the inline fake
} = {}) {
  const ids = {};
  for (const id of [
    'list',
    'title',
    'legend',
    'bar',
    'fill',
    'nav',
    'notice',
    'before',
    'main',
    'run',
    'tools',
    'quick',
    'queue',
  ])
    ids[id] = new N('div');
  ids.list.textContent = JSON.stringify(list);
  doc = {
    activeElement: null,
    createElement: (t) => new N(t),
    getElementById: (i) => ids[i],
  };
  const timers = [];
  let now = 0;
  let seq = 0;
  const store = runId ? { 'checklist.run': runId, ...stored } : { ...stored };
  const docs = new Map(seed.map(([k, v]) => [k, { ...v }]));
  const reloads = [];
  const writes = [];
  const sums = []; // summary writes, kept apart so result-write tests stay exact
  const queries = [];
  const winOn = {};
  const active = {};
  const overlap = [];
  const navigator = { onLine: true, ...nav };
  scrolled.length = 0;
  const t = { next: null, err: null, subs: 0 };
  // plan: one entry per update/set call, in order: { wait: Promise, error } or nothing.
  const step = async () => {
    const b = plan.shift();
    if (b && b.wait) await b.wait;
    if (b && b.error) throw b.error;
  };
  const db = {
    doc: (path) => ({
      get: async () => {
        if (onGet) onGet(path, docs);
        return { exists: docs.has(path), data: () => docs.get(path) };
      },
      update: async (data) => {
        writes.push({ op: 'update', path, data });
        if (failWith) throw failWith;
        await step();
        if (!docs.has(path)) throw { code: 'invalid_argument' };
        Object.assign(docs.get(path), data);
      },
      set: async (data) => {
        (path.startsWith('summary/') ? sums : writes).push({
          op: 'set',
          path,
          data,
        });
        if ((active[path] = (active[path] || 0) + 1) > 1) overlap.push(path);
        try {
          if (path.startsWith('summary/')) {
            const b = sumPlan.shift();
            if (b && b.wait) await b.wait;
            if (b && b.error) throw b.error;
          } else await step();
          docs.set(path, { ...data });
        } finally {
          active[path] -= 1;
        }
      },
    }),
    // A query: where / orderBy / limit build it up; `hold` stalls a where query (the retest read).
    collection: (name) => {
      const q = (spec) => ({
        where: (f, _op, v) => q({ ...spec, f, v }),
        orderBy: (f, dir) => q({ ...spec, order: [f, dir] }),
        limit: (n) => q({ ...spec, lim: n }),
        get: async () => {
          queries.push({ name, ...spec });
          if (spec.f && hold) await hold;
          let r = [...docs].filter(
            ([p, d]) =>
              p.startsWith(name + '/') && (!spec.f || d[spec.f] === spec.v),
          );
          if (spec.order) {
            const [f, dir] = spec.order;
            r.sort(([, x], [, y]) =>
              dir === 'desc' ? (x[f] < y[f] ? 1 : -1) : x[f] < y[f] ? -1 : 1,
            );
          }
          if (spec.lim) r = r.slice(0, spec.lim);
          return {
            docs: r.map(([pth, d]) => ({
              id: pth.slice(name.length + 1),
              data: () => d,
            })),
          };
        },
        onSnapshot: (n, e) => (
          (t.subs += 1),
          Object.assign(t, { next: n, err: e })
        ),
      });
      return q({});
    },
  };
  const ctx = vm.createContext({
    document: doc,
    navigator,
    window: {
      addEventListener: (t, f) => (winOn[t] ??= []).push(f),
      location: { reload: () => reloads.push(1) },
    },
    localStorage: {
      getItem: (k) => {
        if (storageThrows) throw new Error('blocked');
        return store[k] ?? null;
      },
      setItem: (k, v) => {
        if (storageThrows) throw new Error('blocked');
        store[k] = v;
      },
    },
    claude: stub
      ? undefined
      : {
          use: async (n) =>
            n === 'db' && !dbNull ? db : n === 'downloads' ? dl : null,
        },
    setTimeout: (f, ms) => (timers.push({ id: ++seq, f, at: now + ms }), seq),
    clearTimeout: (id) => {
      const i = timers.findIndex((x) => x.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
  });
  if (stub) {
    vm.runInContext(
      readFileSync(join(here, 'fixtures', 'stub-claude.js'), 'utf8'),
      ctx,
    );
    ctx.claude = ctx.window.claude;
    for (const [k, v] of seed) ctx.window.claude.__stub.docs.set(k, { ...v });
  }
  // The real extras, with one line added so tests can reach the page's own handles.
  const grab = readFileSync(
    join(here, 'template', 'extras.js'),
    'utf8',
  ).replace(
    'function extras(api) {',
    'function extras(api) {\n  globalThis.__api = api;',
  );
  await vm.runInContext(scriptOf({ extras: grab }), ctx);
  const h = {
    api: ctx.__api,
    stub: ctx.window.claude?.__stub,
    reloads,
    queries,
    nav: navigator,
    overlap,
    sums,
    store,
    win: (type) => (winOn[type] ?? []).forEach((f) => f()),
    runId: () => store['checklist.run'],
    ids,
    docs,
    writes,
    t,
    path: (item) => `results/${store['checklist.run']}:${item}`,
    emit: (fromCache = false, hasPendingWrites = false) =>
      t.next({
        metadata: { fromCache, hasPendingWrites },
        docs: [...docs]
          .filter(
            ([p, d]) =>
              p.startsWith('results/') && d.runId === store['checklist.run'],
          )
          .map(([, d]) => ({ data: () => d })),
      }),
    btn: (item, act) =>
      find(
        ids.main,
        (n) => n.dataset.item === item && n.dataset.act === act,
      )[0],
    notes: (item) =>
      find(ids.main, (n) => n.tag === 'textarea' && n.dataset.item === item)[0],
    stamp: (item) =>
      find(
        ids.main,
        (n) => n.className.startsWith('stamp') && n.dataset.item === item,
      )[0],
    advance: async (ms) => {
      now += ms;
      for (const x of timers.filter((y) => y.at <= now)) {
        timers.splice(timers.indexOf(x), 1);
        x.f();
      }
      await settle();
    },
    remote(item, fields) {
      const path = h.path(item);
      docs.set(path, {
        ...docs.get(path),
        runId: store['checklist.run'],
        itemId: item,
        ...fields,
      });
      h.emit();
    },
  };
  await settle(); // the run record loads asynchronously
  return h;
}

test('remote snapshot does not overwrite a focused textarea', async () => {
  const h = await boot();
  const ta = h.notes('open-home');
  ta.value = 'mine';
  ta.focus();
  h.remote('open-home', { result: null, notes: 'theirs' });
  assert.equal(ta.value, 'mine');
  doc.activeElement = null;
  h.emit();
  assert.equal(ta.value, 'theirs');
});

test('remote snapshot does not overwrite a pending debounce', async () => {
  const h = await boot();
  const ta = h.notes('open-home');
  ta.value = 'draft';
  fire(ta, 'input');
  h.remote('open-home', { result: null, notes: 'theirs' });
  assert.equal(ta.value, 'draft');
  await h.advance(800);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].data.notes, 'draft');
  h.emit();
  assert.equal(ta.value, 'draft');
});

test('item text with markup renders as text', async () => {
  const l = base();
  first(l).title = '<img src=x onerror=1>';
  first(l).steps[0] = '<script>x</script> [[Go]]';
  const h = await boot({ list: l });
  assert.equal(
    find(h.ids.main, (n) => ['img', 'script'].includes(n.tag)).length,
    0,
  );
  assert.ok(
    find(h.ids.main, (n) => n.tag === 'h3')[0].textContent.includes(
      '<img src=x onerror=1>',
    ),
  );
  const bold = find(h.ids.main, (n) => n.tag === 'b' && n.textContent === 'Go');
  assert.equal(bold.length, 1);
});

test('the shipped probe stub boots the page, takes a write and records a download', async () => {
  const h = await boot({ stub: true, runId: RUN });
  // Not read-only: no lock notice text, and the result buttons are live. (The fake DOM starts
  // every node with hidden false, so the notice's own flag says nothing before the page sets it.)
  assert.equal(h.ids.notice.textContent, '');
  assert.equal(h.btn('open-home', 'pass').disabled, false);
  h.btn('open-home', 'pass').on.click[0]();
  await settle();
  assert.equal(h.stub.docs.get(h.path('open-home')).result, 'pass');
  bt(h, DL).on.click[0]();
  await settle();
  assert.equal(h.stub.saved.length, 1);
  assert.equal(h.stub.saved[0].filename, `${RUN}.md`);
});

test('the shipped probe stub delivers saved results through onSnapshot', async () => {
  const h = await boot({
    stub: true,
    runId: RUN,
    seed: [
      [
        `results/${RUN}:open-home`,
        { runId: RUN, itemId: 'open-home', result: 'pass' },
      ],
    ],
  });
  assert.equal(h.ids.legend.textContent, '1 of 5 done');
  assert.equal(h.btn('open-home', 'pass').attrs['aria-pressed'], 'true');
  await h.advance(10000); // the "Still loading" notice would fire here if no snapshot came
  assert.doesNotMatch(h.ids.notice.textContent, /Still loading/);
  h.btn('open-home', 'issue').on.click[0]();
  await settle();
  assert.equal(h.stub.docs.get(h.path('open-home')).result, 'issue');
  assert.equal(h.btn('open-home', 'issue').attrs['aria-pressed'], 'true');
});

test('db null renders read-only with a notice', async () => {
  const h = await boot({ dbNull: true });
  assert.equal(h.ids.notice.hidden, false);
  assert.match(h.ids.notice.textContent, /read-only/);
  assert.equal(h.btn('open-home', 'pass').disabled, true);
  assert.equal(find(h.ids.main, (n) => n.tag === 'article').length, 5);
  assert.equal(h.ids.legend.textContent, '0 of 5 done');
});

test('notes save runs on focusout', async () => {
  const h = await boot();
  const ta = h.notes('open-home');
  ta.value = 'abc';
  fire(ta, 'input');
  fire(ta, 'focusout');
  await settle();
  // The doc is missing, so the field-level update is followed by the skeleton set.
  assert.deepEqual(
    h.writes.map((w) => w.op),
    ['update', 'set'],
  );
  assert.deepEqual(Object.keys(h.writes[0].data).sort(), [
    'notes',
    'updatedAt',
  ]);
});

test('result click writes only result fields', async () => {
  const h = await boot();
  h.remote('open-home', { result: null, type: null, notes: 'keep' });
  h.btn('open-home', 'pass').on.click[0]();
  await settle();
  assert.deepEqual(Object.keys(h.writes[0].data).sort(), [
    'result',
    'type',
    'updatedAt',
  ]);
  assert.equal(h.btn('open-home', 'pass').attrs['aria-pressed'], 'true');
  assert.equal(h.ids.legend.textContent, '1 of 5 done');
  assert.equal(h.docs.get(h.path('open-home')).notes, 'keep');
  h.btn('open-home', 'pass').on.click[0]();
  await settle();
  assert.equal(h.writes[1].data.result, null);
});

test('a first write to a missing doc sets the skeleton with the patch', async () => {
  const h = await boot();
  h.btn('open-home', 'skip').on.click[0]();
  await settle();
  assert.deepEqual(
    h.writes.map((w) => w.op),
    ['update', 'set'],
  );
  assert.equal(h.writes[1].data.result, 'skip');
  assert.equal(h.writes[1].data.env, 'staging');
  assert.equal(h.writes[1].data.notes, '');
});

test('a failed save keeps the typed text and says so', async () => {
  const h = await boot({ failWith: { code: 'unavailable' } });
  const ta = h.notes('open-home');
  ta.value = 'precious';
  fire(ta, 'input');
  fire(ta, 'focusout');
  await settle();
  await h.advance(1000);
  assert.equal(h.writes.length, 2);
  assert.equal(h.stamp('open-home').textContent, 'Not saved');
  h.remote('open-home', { notes: 'theirs' });
  assert.equal(ta.value, 'precious');
});

test('a revoked db degrades the page to read-only', async () => {
  const h = await boot({ failWith: { code: 'revoked' } });
  h.btn('open-home', 'pass').on.click[0]();
  await settle();
  assert.equal(h.writes.length, 1);
  assert.equal(h.btn('open-settings', 'pass').disabled, true);
  assert.match(h.ids.notice.textContent, /turned off/);
  assert.equal(h.ids.legend.textContent, '0 of 5 done');
});

test('progress writes a percentage and the count text', async () => {
  const h = await boot();
  h.remote('open-home', { result: null, type: null });
  h.btn('open-home', 'pass').on.click[0]();
  await settle();
  assert.equal(h.ids.bar.attrs['aria-valuenow'], '20');
  assert.equal(h.ids.bar.attrs['aria-valuetext'], '1 of 5 done');
  assert.equal(h.ids.fill.style.width, '20%');
  assert.equal(h.ids.title.textContent, 'Pebble Notes checklist');
});

test('every id the script reads exists in the shell', () => {
  const html = renderPage(base());
  const app = readFileSync(join(here, 'template', 'app.js'), 'utf8');
  const ex = readFileSync(join(here, 'template', 'extras.js'), 'utf8');
  for (const [, id] of [
    ...app.matchAll(/\$\('([a-z-]+)'\)/g),
    ...ex.matchAll(/getElementById\('([a-z-]+)'\)/g),
  ])
    assert.ok(html.includes(`id="${id}"`), id);
});

const click = (h, item, act) => h.btn(item, act).on.click[0]();
const gate = () => {
  let go;
  const wait = new Promise((r) => (go = r));
  return { wait, go };
};

test('a doc another device creates between update and get is updated, not replaced', async () => {
  const h = await boot({
    onGet: (path, docs) =>
      path.startsWith('results/') &&
      docs.set(path, {
        runId: 'x',
        itemId: 'open-home',
        notes: 'theirs',
        result: null,
      }),
  });
  click(h, 'open-home', 'pass');
  await settle();
  assert.deepEqual(
    h.writes.map((w) => w.op),
    ['update', 'update'],
  );
  const d = h.docs.get(h.path('open-home'));
  assert.equal(d.notes, 'theirs');
  assert.equal(d.result, 'pass');
});

test('invalid_argument on a doc that exists is a real error, never a set', async () => {
  const e = { code: 'invalid_argument' };
  const h = await boot({ plan: [{ error: e }, { error: e }] });
  h.remote('open-home', { result: null, notes: 'keep' });
  click(h, 'open-home', 'pass');
  await settle();
  assert.deepEqual(
    h.writes.map((w) => w.op),
    ['update', 'update'],
  );
  assert.equal(h.stamp('open-home').textContent, 'Not saved');
  assert.equal(h.docs.get(h.path('open-home')).notes, 'keep');
});

test('a patch the logic refuses stamps the reason and writes nothing', async () => {
  const h = await boot();
  assert.equal(await h.api.write('open-home', 'type', 'bogus'), false);
  assert.match(h.stamp('open-home').textContent, /^Not saved: unknown type/);
  assert.equal(h.writes.length, 0);
});

test('a rejected result click reverts with a notice', async () => {
  const h = await boot({ failWith: { code: 'resource_exhausted' } });
  click(h, 'open-home', 'pass');
  await settle();
  assert.equal(h.btn('open-home', 'pass').attrs['aria-pressed'], 'false');
  assert.equal(h.ids.legend.textContent, '0 of 5 done');
  assert.match(h.ids.notice.textContent, /put back/);
  assert.equal(
    h.stamp('open-home').textContent,
    'Not saved: storage limit reached',
  );
});

test('a lock stops the load timer and keeps its notice', async () => {
  const h = await boot({ failWith: { code: 'revoked' } });
  click(h, 'open-home', 'pass');
  await settle();
  await h.advance(10000);
  assert.match(h.ids.notice.textContent, /turned off/);
});

test('a retried subscribe re-arms the load timer; a server snapshot clears it', async () => {
  const h = await boot();
  h.t.err({ code: 'unavailable' });
  await h.advance(1000);
  assert.equal(h.t.subs, 2);
  await h.advance(10000);
  assert.match(h.ids.notice.textContent, /Still loading/);
  h.emit(false);
  assert.equal(h.ids.notice.hidden, true);
});

test('two quick picks on one doc: the first fails, the second decides', async () => {
  const g = gate();
  const h = await boot({
    plan: [{ wait: g.wait, error: { code: 'resource_exhausted' } }],
  });
  click(h, 'open-home', 'pass');
  click(h, 'open-home', 'issue');
  await settle();
  g.go();
  await settle();
  assert.equal(h.btn('open-home', 'issue').attrs['aria-pressed'], 'true');
  assert.equal(h.btn('open-home', 'pass').attrs['aria-pressed'], 'false');
  assert.equal(h.docs.get(h.path('open-home')).result, 'issue');
});

test('two quick picks that both fail go back to the confirmed state', async () => {
  const g = gate();
  const e = { code: 'resource_exhausted' };
  const h = await boot({ plan: [{ wait: g.wait, error: e }, { error: e }] });
  h.remote('open-home', { result: 'skip' });
  click(h, 'open-home', 'pass');
  click(h, 'open-home', 'issue');
  await settle();
  g.go();
  await settle();
  assert.equal(h.btn('open-home', 'skip').attrs['aria-pressed'], 'true');
  assert.equal(h.btn('open-home', 'issue').attrs['aria-pressed'], 'false');
});

test('a snapshot that arrives mid-write does not revert the button', async () => {
  const g = gate();
  const h = await boot({ plan: [{ wait: g.wait }] });
  click(h, 'open-home', 'pass');
  await settle();
  h.emit(true);
  h.emit(false);
  assert.equal(h.btn('open-home', 'pass').attrs['aria-pressed'], 'true');
  assert.equal(h.ids.legend.textContent, '1 of 5 done');
  g.go();
  await settle();
  assert.equal(h.btn('open-home', 'pass').attrs['aria-pressed'], 'true');
});

test('a snapshot redraws only the docs that changed', async () => {
  const h = await boot();
  h.remote('open-home', { result: 'pass' });
  h.btn('open-home', 'pass').attrs['aria-pressed'] = 'sentinel';
  h.ids.legend.textContent = 'sentinel';
  h.emit();
  assert.equal(h.btn('open-home', 'pass').attrs['aria-pressed'], 'sentinel');
  assert.equal(h.ids.legend.textContent, 'sentinel');
  h.remote('open-home', { result: 'skip' });
  assert.equal(h.btn('open-home', 'pass').attrs['aria-pressed'], 'false');
  assert.equal(h.btn('open-home', 'skip').attrs['aria-pressed'], 'true');
});

test('a failed subscription makes the page read-only and keeps typed text', async () => {
  const h = await boot();
  const ta = h.notes('open-home');
  ta.value = 'draft';
  fire(ta, 'input');
  h.t.err({ code: 'internal' });
  assert.equal(h.btn('open-home', 'pass').disabled, true);
  assert.match(h.ids.notice.textContent, /read-only/);
  assert.equal(ta.value, 'draft');
  const h2 = await boot();
  h2.t.err({ code: 'unavailable' });
  await h2.advance(1000);
  assert.equal(h2.btn('open-home', 'pass').disabled, false);
  h2.t.err({ code: 'unavailable' });
  assert.equal(h2.btn('open-home', 'pass').disabled, true);
});

test('notes typed while read-only stay pending and say Not saved', async () => {
  const h = await boot({ dbNull: true });
  const ta = h.notes('open-home');
  ta.value = 'kept';
  fire(ta, 'input');
  await h.advance(800);
  assert.equal(h.writes.length, 0);
  assert.equal(
    h.stamp('open-home').textContent,
    'Not saved: this page is read-only',
  );
  assert.equal(ta.value, 'kept');
});

const RUN = 'r-20261201-0900-cccc';
const PRIOR = 'r-20261101-1000-aaaa';
const runDoc = (o = {}) => [
  'runs/' + RUN,
  {
    runId: RUN,
    deploy: 'd1',
    env: 'staging',
    tester: 'Sam',
    device: 'phone',
    startedAt: '2026-12-01T09:00:00.000Z',
    finishedAt: null,
    ...o,
  },
];
const priorIssue = (o = {}) => [
  `results/${PRIOR}:open-home`,
  {
    runId: PRIOR,
    itemId: 'open-home',
    result: 'issue',
    type: 'bug',
    env: 'staging',
    notes: 'it broke',
    fixed: null,
    retestOf: null,
    updatedAt: '2026-11-01T10:00:00.000Z',
    ...o,
  },
];
const retestSeed = () => [runDoc({ retestFrom: PRIOR }), priorIssue()];
const pathOf = (path, f) => (n) => n.tag === path && f(n);
const byText = (h, text) =>
  find(h.ids.run, (n) => n.tag === 'button' && n.textContent === text)[0];
const runWrites = (h) => h.writes.filter((w) => w.path.startsWith('runs/'));
const typeBtn = (h, item, t) =>
  find(h.ids.main, (n) => n.dataset.item === item && n.dataset.type === t)[0];
const envSel = (h, item) =>
  find(
    h.ids.main,
    pathOf('select', (n) => n.dataset.item === item),
  )[0];
const home = 'Open the home page';
const named = (h, label) =>
  find(
    h.ids.main,
    (n) => n.tag === 'button' && n.attrs['aria-label'] === label,
  )[0];
const inputs = (h) => find(h.ids.run, (n) => n.tag === 'input');

test('starting a run writes a run doc once', async () => {
  const h = await boot();
  inputs(h)[0].value = '  Sam ';
  const go = byText(h, 'Start run');
  go.on.click[0]();
  go.on.click[0]();
  await settle();
  const w = runWrites(h);
  assert.deepEqual(
    w.map((x) => x.op),
    ['set'],
  );
  assert.equal(w[0].data.tester, 'Sam');
  assert.equal(w[0].data.finishedAt, null);
  assert.equal(w[0].data.runId, h.runId());
  assert.match(h.ids.run.textContent, /Run r-/);
});

test('a run doc another device made first is kept, not replaced', async () => {
  let n = 0;
  const h = await boot({
    runId: RUN,
    onGet: (path, docs) => {
      if (path.startsWith('runs/') && ++n === 2)
        docs.set(...runDoc({ tester: 'theirs' }));
    },
  });
  byText(h, 'Start run').on.click[0]();
  await settle();
  assert.equal(runWrites(h).length, 0);
  assert.match(h.ids.run.textContent, /theirs/);
});

test('a run doc that cannot be saved says so and keeps the form', async () => {
  const h = await boot({ plan: [{ error: { code: 'resource_exhausted' } }] });
  inputs(h)[0].value = 'Sam';
  byText(h, 'Start run').on.click[0]();
  await settle();
  assert.match(h.ids.run.textContent, /Not saved: storage limit reached/);
  assert.equal(inputs(h)[0].value, 'Sam');
  assert.equal(byText(h, 'Start run').disabled, false);
});

test('finish writes finishedAt only', async () => {
  const h = await boot({ runId: RUN, seed: [runDoc()] });
  byText(h, 'Finish run').on.click[0]();
  await settle();
  assert.deepEqual(
    runWrites(h).map((w) => [w.op, Object.keys(w.data)]),
    [['update', ['finishedAt']]],
  );
  assert.match(h.ids.run.textContent, /Finished 20/);
});

test('a finish that fails says so and can be retried', async () => {
  const h = await boot({
    runId: RUN,
    seed: [runDoc()],
    plan: [{ error: { code: 'resource_exhausted' } }],
  });
  byText(h, 'Finish run').on.click[0]();
  await settle();
  assert.match(h.ids.run.textContent, /Not saved: storage limit reached/);
  assert.ok(byText(h, 'Finish run'));
});

test('a fresh load lists unfinished runs to resume, and resuming reloads', async () => {
  const h = await boot({
    seed: [
      ['runs/' + PRIOR, { ...runDoc()[1], runId: PRIOR }],
      [
        'runs/r-20261001-1000-bbbb',
        { ...runDoc()[1], runId: 'r-20261001-1000-bbbb', finishedAt: 'x' },
      ],
    ],
  });
  assert.ok(!byText(h, 'Resume r-20261001-1000-bbbb'));
  byText(h, 'Resume ' + PRIOR + ' (Sam)').on.click[0]();
  assert.equal(h.reloads.length, 1);
  assert.equal(h.runId(), PRIOR);
});

test('a stored run id does not offer other runs to resume', async () => {
  const h = await boot({
    runId: RUN,
    seed: [['runs/' + PRIOR, { ...runDoc()[1], runId: PRIOR }]],
  });
  assert.ok(!byText(h, 'Resume ' + PRIOR + ' (Sam)'));
});

test('choosing issue shows the type picker and writes no notes field', async () => {
  const h = await boot();
  h.remote('open-home', { result: null, type: null, env: 'staging' });
  click(h, 'open-home', 'issue');
  await settle();
  assert.deepEqual(Object.keys(h.writes[0].data).sort(), [
    'result',
    'updatedAt',
  ]);
  const picker = find(h.ids.main, (n) => n.className === 'seg types')[0];
  assert.equal(picker.hidden, false);
  typeBtn(h, 'open-home', 'bug').on.click[0]();
  await settle();
  assert.deepEqual(Object.keys(h.writes[1].data).sort(), ['type', 'updatedAt']);
  assert.equal(typeBtn(h, 'open-home', 'bug').attrs['aria-pressed'], 'true');
});

test('a type that cannot be saved goes back to the confirmed state', async () => {
  const h = await boot({
    plan: [null, { error: { code: 'resource_exhausted' } }],
  });
  h.remote('open-home', { result: null, type: null });
  click(h, 'open-home', 'issue');
  await settle();
  typeBtn(h, 'open-home', 'copy').on.click[0]();
  await settle();
  assert.equal(typeBtn(h, 'open-home', 'copy').attrs['aria-pressed'], 'false');
  assert.match(h.stamp('open-home').textContent, /^Not saved/);
});

// A list with a second environment, so a select has more than one real option.
const twoEnvs = () => {
  const l = base();
  l.sections[0].items[0].where.production = '/';
  return l;
};
const optionValues = (sel) => sel.children.map((o) => o.value);

test('environment change writes env only', async () => {
  const h = await boot({ list: twoEnvs() });
  h.remote('open-home', { result: null, env: 'staging' });
  const sel = envSel(h, 'open-home');
  assert.equal(sel.value, 'staging');
  sel.value = 'production';
  fire(sel, 'change');
  await settle();
  assert.deepEqual(Object.keys(h.writes[0].data).sort(), ['env', 'updatedAt']);
  assert.equal(h.writes[0].data.env, 'production');
});

test('retest result sets retestOf in the first write and leaves the old doc unchanged', async () => {
  const h = await boot({ runId: RUN, seed: retestSeed() });
  const before = JSON.stringify(h.docs.get(`results/${PRIOR}:open-home`));
  assert.match(h.ids.run.textContent, /Retest first \(1\)/);
  assert.match(h.ids.main.textContent, /it broke/);
  click(h, 'open-home', 'pass');
  await settle();
  assert.equal(h.writes[0].data.retestOf, PRIOR);
  click(h, 'open-home', 'pass');
  await settle();
  const last = h.writes[h.writes.length - 1];
  assert.equal(last.data.result, null);
  assert.equal('retestOf' in last.data, false);
  assert.equal(
    JSON.stringify(h.docs.get(`results/${PRIOR}:open-home`)),
    before,
  );
  assert.ok(h.writes.every((w) => !w.path.includes(PRIOR)));
});

test('retestOf is sent again when the first write failed', async () => {
  const h = await boot({
    runId: RUN,
    seed: retestSeed(),
    plan: [{ error: { code: 'resource_exhausted' } }],
  });
  click(h, 'open-home', 'pass');
  await settle();
  click(h, 'open-home', 'pass');
  await settle();
  assert.equal(h.writes[0].data.retestOf, PRIOR);
  assert.equal(h.writes[1].data.retestOf, PRIOR);
});

test('an item that is not carried over gets no retestOf', async () => {
  const h = await boot({ runId: RUN, seed: retestSeed() });
  h.remote('open-home', { result: 'pass' }); // write-note needs it, so it is not blocked
  h.remote('write-note', { result: null });
  click(h, 'write-note', 'pass');
  await settle();
  assert.equal('retestOf' in h.writes[0].data, false);
});

test('mark fixed rejects a non-https link and keeps what was typed', async () => {
  const h = await boot({ runId: RUN, seed: retestSeed() });
  named(h, 'Mark fixed: ' + home).on.click[0]();
  const link = find(h.ids.main, (n) => n.tag === 'input')[0];
  link.value = 'http://example.test/pr/1';
  named(h, 'Save PR link for ' + home).on.click[0]();
  await settle();
  assert.equal(h.writes.length, 0);
  assert.equal(link.value, 'http://example.test/pr/1');
  const card = h.ids.main.textContent;
  assert.match(card, /Not saved: the PR link must start with https:\/\//);
  link.value = 'https://example.test/pr/1';
  named(h, 'Save PR link for ' + home).on.click[0]();
  await settle();
  assert.deepEqual(
    h.writes.map((w) => [w.path, Object.keys(w.data).sort()]),
    [[`results/${PRIOR}:open-home`, ['fixed', 'updatedAt']]],
  );
  const stored = h.docs.get(`results/${PRIOR}:open-home`).fixed;
  assert.deepEqual(Object.keys(stored).sort(), ['at', 'pr']);
  assert.equal(stored.pr, 'https://example.test/pr/1');
  assert.match(stored.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(
    h.ids.main.textContent,
    /Marked fixed: https:\/\/example.test\/pr\/1/,
  );
});

test('a mark fixed write that fails says so', async () => {
  const h = await boot({
    runId: RUN,
    seed: retestSeed(),
    plan: [{ error: { code: 'resource_exhausted' } }],
  });
  const link = find(h.ids.main, (n) => n.tag === 'input')[0];
  link.value = 'https://example.test/pr/2';
  named(h, 'Save PR link for ' + home).on.click[0]();
  await settle();
  assert.match(h.ids.main.textContent, /Not saved: storage limit reached/);
  assert.equal(link.value, 'https://example.test/pr/2');
  assert.equal(h.docs.get(`results/${PRIOR}:open-home`).fixed, null);
});

test('a revoked db disables the type and environment controls', async () => {
  const h = await boot({ failWith: { code: 'revoked' } });
  click(h, 'open-home', 'pass');
  await settle();
  assert.equal(envSel(h, 'open-settings').disabled, true);
  assert.equal(typeBtn(h, 'open-settings', 'bug').disabled, true);
});

test('an env picked on an item with no result is kept after a snapshot', async () => {
  const h = await boot({ list: twoEnvs() });
  const sel = envSel(h, 'open-home');
  sel.value = 'production';
  fire(sel, 'change');
  await settle();
  h.emit();
  assert.equal(sel.value, 'production');
  assert.equal(h.docs.get(h.path('open-home')).result, null);
});

test('a saved env outside the list is added as an option, not blanked', async () => {
  const h = await boot();
  h.remote('open-home', { result: null, env: 'qa' });
  const sel = envSel(h, 'open-home');
  assert.equal(sel.value, 'qa');
  assert.ok(optionValues(sel).includes('qa'));
  assert.ok(optionValues(sel).includes('staging'));
});

test('an item with no where still gets an environment select', async () => {
  const l = base();
  delete l.sections[0].items[1].where;
  const h = await boot({ list: l });
  assert.deepEqual(optionValues(envSel(h, 'write-note')), ['staging']);
});

test('toggling a retested result on then off sends retestOf on the set, not the clear', async () => {
  const g = gate();
  const h = await boot({
    runId: RUN,
    seed: retestSeed(),
    plan: [{ wait: g.wait }],
  });
  click(h, 'open-home', 'pass');
  click(h, 'open-home', 'pass');
  await settle();
  g.go();
  await settle();
  // The doc did not exist: update, then set (both with retestOf), then the clear as an update.
  assert.deepEqual(
    h.writes.map((w) => w.op),
    ['update', 'set', 'update'],
  );
  assert.equal(h.writes[0].data.retestOf, PRIOR);
  assert.equal(h.writes[1].data.retestOf, PRIOR);
  assert.equal(h.writes[2].data.result, null);
  assert.equal('retestOf' in h.writes[2].data, false);
});

test('notes and env writes on a retested item carry no retestOf', async () => {
  const h = await boot({ runId: RUN, seed: retestSeed(), list: twoEnvs() });
  const sel = envSel(h, 'open-home');
  sel.value = 'production';
  fire(sel, 'change');
  await settle();
  assert.equal('retestOf' in h.writes[0].data, false);
});

test('a result clicked before the earlier run loads is held, then sent with retestOf', async () => {
  const g = gate();
  const h = await boot({ runId: RUN, seed: retestSeed(), hold: g.wait });
  click(h, 'open-home', 'pass');
  await settle();
  assert.equal(h.writes.length, 0);
  g.go();
  await settle();
  assert.equal(h.writes[0].data.retestOf, PRIOR);
});

test('mark fixed is disabled once saving is turned off, and refuses at click', async () => {
  const h = await boot({
    runId: RUN,
    seed: retestSeed(),
    failWith: { code: 'revoked' },
  });
  click(h, 'open-home', 'pass');
  await settle();
  assert.equal(named(h, 'Mark fixed: ' + home).disabled, true);
  assert.equal(named(h, 'Save PR link for ' + home).disabled, true);
  const link = find(h.ids.main, (n) => n.tag === 'input')[0];
  link.value = 'https://example.test/pr/3';
  named(h, 'Save PR link for ' + home).on.click[0]();
  await settle();
  assert.ok(h.writes.every((w) => !w.path.includes(PRIOR)));
  assert.match(h.ids.main.textContent, /Not saved: this page is read-only/);
});

test('a second mark fixed on the same doc waits for the first', async () => {
  const g = gate();
  const h = await boot({
    runId: RUN,
    seed: retestSeed(),
    plan: [{ wait: g.wait }],
  });
  const link = find(h.ids.main, (n) => n.tag === 'input')[0];
  const save = named(h, 'Save PR link for ' + home);
  link.value = 'https://example.test/pr/1';
  save.on.click[0]();
  link.value = 'https://example.test/pr/2';
  save.on.click[0]();
  await settle();
  assert.equal(h.writes.length, 1);
  g.go();
  await settle();
  assert.equal(h.writes.length, 2);
  assert.equal(
    h.docs.get(`results/${PRIOR}:open-home`).fixed.pr,
    'https://example.test/pr/2',
  );
});

test('the run record read retries once on unavailable, then shows the start form', async () => {
  let n = 0;
  const h = await boot({
    onGet: (path) => {
      if (path.startsWith('runs/') && ++n === 1) throw { code: 'unavailable' };
    },
  });
  assert.ok(!byText(h, 'Start run'));
  await h.advance(1000);
  assert.ok(byText(h, 'Start run'));
});

test('a run record that cannot be read says so and offers Retry', async () => {
  let broken = true;
  const h = await boot({
    onGet: (path) => {
      if (broken && path.startsWith('runs/'))
        throw { code: 'resource_exhausted' };
    },
  });
  assert.match(h.ids.run.textContent, /could not be loaded: storage limit/);
  assert.ok(!byText(h, 'Start run'));
  broken = false;
  byText(h, 'Retry').on.click[0]();
  await settle();
  assert.ok(byText(h, 'Start run'));
});

test('the runs list is a bounded, newest-first query', async () => {
  const seed = Array.from({ length: 55 }, (_, i) => [
    `runs/r-2026-${i}`,
    {
      runId: `r-2026-${i}`,
      startedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      finishedAt: 'x',
    },
  ]);
  const h = await boot({ seed });
  const q = h.queries.find((x) => x.name === 'runs');
  assert.deepEqual(q.order, ['startedAt', 'desc']);
  assert.equal(q.lim, 50);
  const from = find(h.ids.run, (n) => n.tag === 'select').pop();
  assert.equal(from.children.length, 51); // 50 runs and "No retest"
  assert.ok(optionValues(from).includes('r-2026-54'));
  assert.ok(!optionValues(from).includes('r-2026-4'));
});

// ---- filters, blocked items, queue, summary, export ----
const bt = (h, label) =>
  [h.ids.quick, h.ids.tools]
    .flatMap((r) =>
      find(r, (n) => n.tag === 'button' && n.attrs['aria-label'] === label),
    )
    .at(0);
const cardOf = (h, item) =>
  find(h.ids.main, (n) => n.tag === 'article' && n.id === 'item-' + item)[0];
const sumWrites = (h) => h.sums;
const NEXT = 'Go to the next item to do';
const ISSUES = 'Show issues only';

test('next undone scrolls to and focuses the item', async () => {
  const h = await boot();
  click(h, 'open-home', 'pass');
  await settle();
  bt(h, NEXT).on.click[0]();
  assert.equal(scrolled.at(-1), cardOf(h, 'write-note'));
  assert.equal(doc.activeElement, cardOf(h, 'write-note'));
});

test('next undone says so when nothing is left', async () => {
  const h = await boot({
    stored: { 'checklist.view': JSON.stringify({ issuesOnly: true }) },
  });
  bt(h, NEXT).on.click[0]();
  assert.equal(scrolled.length, 0);
  assert.match(h.ids.tools.textContent, /Nothing left to do/);
});

test('blocked item control is disabled and names its required ids', async () => {
  const h = await boot();
  const b = h.btn('write-note', 'pass');
  assert.equal(b.disabled, true);
  assert.equal(b.attrs['aria-disabled'], 'true');
  assert.match(cardOf(h, 'write-note').textContent, /Needs open-home first/);
  assert.match(cardOf(h, 'write-note').className, /is-blocked/);
  b.on.click[0]();
  await settle();
  assert.equal(h.writes.length, 0);
  assert.match(h.stamp('write-note').textContent, /^Not saved/);
  click(h, 'open-home', 'pass');
  await settle();
  assert.equal(h.btn('write-note', 'pass').disabled, false);
  assert.doesNotMatch(cardOf(h, 'write-note').textContent, /Needs/);
});

test('a blocked item that already has a result can still be cleared', async () => {
  const h = await boot();
  h.remote('write-note', { result: 'pass' });
  assert.equal(h.btn('write-note', 'pass').disabled, false);
});

test('issues only hides the other items and the empty sections', async () => {
  const h = await boot();
  h.remote('open-home', { result: 'issue' });
  bt(h, ISSUES).on.click[0]();
  assert.equal(cardOf(h, 'open-home').hidden, false);
  assert.equal(cardOf(h, 'write-note').hidden, true);
  assert.equal(bt(h, ISSUES).attrs['aria-pressed'], 'true');
  const secs = find(h.ids.main, (n) => n.tag === 'section');
  assert.equal(secs[0].hidden, false);
  assert.equal(secs[1].hidden, true);
  assert.equal(h.writes.length, 0);
});

test('filter state survives storage throwing', async () => {
  const h = await boot({ storageThrows: true });
  bt(h, ISSUES).on.click[0]();
  assert.equal(cardOf(h, 'write-note').hidden, true);
  const phone = find(h.ids.tools, (n) => n.tag === 'select')[0];
  phone.value = 'phone';
  fire(phone, 'change');
  assert.equal(cardOf(h, 'open-home').hidden, true);
});

test('a saved view is restored, and a stored value outside the options is ignored', async () => {
  const h = await boot({
    stored: {
      'checklist.view': JSON.stringify({
        device: 'tablet',
        account: 'second-account',
        issuesOnly: true,
      }),
    },
  });
  const [dev, acct] = find(h.ids.tools, (n) => n.tag === 'select');
  assert.equal(dev.value, '');
  assert.ok(!optionValues(dev).includes('tablet'));
  assert.equal(acct.value, 'second-account');
  assert.equal(bt(h, ISSUES).attrs['aria-pressed'], 'true');
  assert.equal(cardOf(h, 'write-note').hidden, true);
  acct.value = '';
  fire(acct, 'change');
  assert.deepEqual(JSON.parse(h.store['checklist.view']), {
    device: '',
    account: '',
    issuesOnly: true,
  });
});

test('filter choices are stored for the next visit', async () => {
  const h = await boot();
  bt(h, ISSUES).on.click[0]();
  const h2 = await boot({
    stored: { 'checklist.view': JSON.stringify({ issuesOnly: true }) },
  });
  assert.equal(bt(h2, ISSUES).attrs['aria-pressed'], 'true');
});

test('queue shows Offline with the pending count', async () => {
  const g = gate();
  const h = await boot({
    seed: [[`results/${RUN}:open-home`, { runId: RUN, itemId: 'open-home' }]],
    runId: RUN,
    plan: [{ wait: g.wait }],
  });
  assert.equal(h.ids.queue.textContent, 'Saved');
  h.nav.onLine = false;
  h.win('offline');
  click(h, 'open-home', 'pass');
  await settle();
  assert.equal(h.ids.queue.textContent, 'Offline, 1 waiting');
  assert.equal(h.ids.queue.hidden, false);
  h.nav.onLine = true;
  h.win('online');
  g.go();
  await settle();
  assert.equal(h.ids.queue.textContent, 'Saved');
});

test('queue says Saving while a snapshot still holds local writes', async () => {
  const h = await boot();
  h.emit(false, true);
  await settle();
  assert.equal(h.ids.queue.textContent, 'Saving 1');
  h.emit(false, false);
  await settle();
  assert.equal(h.ids.queue.textContent, 'Saved');
});

test('summary is not rewritten when unchanged', async () => {
  const h = await boot();
  h.emit();
  await settle();
  assert.equal(sumWrites(h).length, 0);
  click(h, 'open-home', 'pass');
  await settle();
  assert.equal(sumWrites(h).length, 1);
  assert.equal(sumWrites(h)[0].op, 'set');
  assert.equal(sumWrites(h)[0].data.counts.start.pass, 1);
  h.emit();
  h.emit();
  await settle();
  assert.equal(sumWrites(h).length, 1);
});

test('a summary the db already holds is not written again', async () => {
  const h = await boot({ runId: RUN });
  h.remote('open-home', { result: 'pass' });
  await settle();
  const first = sumWrites(h)[0].data;
  const h2 = await boot({
    runId: RUN,
    seed: [
      [
        `results/${RUN}:open-home`,
        { runId: RUN, itemId: 'open-home', result: 'pass' },
      ],
      ['summary/' + RUN, first],
    ],
  });
  h2.emit();
  await settle();
  assert.equal(sumWrites(h2).length, 0);
});

test('summary writes are serialised', async () => {
  const g = gate();
  const h = await boot({
    runId: RUN,
    seed: [[`results/${RUN}:open-home`, { runId: RUN, itemId: 'open-home' }]],
    sumPlan: [{ wait: g.wait }],
  });
  h.emit();
  click(h, 'open-home', 'pass');
  await settle();
  assert.equal(sumWrites(h).length, 1); // started, held
  h.remote('open-settings', { result: 'pass' }); // a change arrives meanwhile
  await settle();
  assert.equal(sumWrites(h).length, 1);
  g.go();
  await settle();
  assert.equal(sumWrites(h).length, 2);
  assert.deepEqual(h.overlap, []);
  assert.equal(sumWrites(h)[1].data.counts.settings.pass, 1);
});

test('a snapshot arriving mid-write does not change what the summary says', async () => {
  const g = gate();
  const h = await boot({
    runId: RUN,
    seed: [
      [
        `results/${RUN}:open-home`,
        { runId: RUN, itemId: 'open-home', result: null },
      ],
    ],
    plan: [{ wait: g.wait }],
  });
  h.emit();
  click(h, 'open-home', 'pass');
  await settle();
  h.emit(); // the doc still says null: this write is not in the snapshot yet
  assert.equal(h.btn('open-home', 'pass').attrs['aria-pressed'], 'true');
  assert.equal(sumWrites(h).length, 0);
  g.go();
  await settle();
  assert.equal(sumWrites(h).length, 1);
  assert.equal(sumWrites(h)[0].data.counts.start.pass, 1);
});

test('a summary that cannot be saved says so and is not retried in a loop', async () => {
  const h = await boot({
    runId: RUN,
    seed: [[`results/${RUN}:open-home`, { runId: RUN, itemId: 'open-home' }]],
    sumPlan: [{ error: { code: 'resource_exhausted' } }],
  });
  h.emit();
  click(h, 'open-home', 'pass');
  await settle();
  assert.match(h.ids.tools.textContent, /Summary not saved: storage limit/);
  assert.equal(sumWrites(h).length, 1);
  h.emit();
  await settle();
  assert.equal(sumWrites(h).length, 1);
  h.win('online');
  await settle();
  assert.equal(sumWrites(h).length, 2);
});

const DL = 'Download the export as a file';
test('download hidden when downloads is null', async () => {
  const h = await boot();
  assert.equal(bt(h, DL).hidden, true);
  const h2 = await boot({ dl: { save: async () => ({ status: 'saved' }) } });
  assert.equal(bt(h2, DL).hidden, false);
});

test('download is called from the click with the run file name', async () => {
  const calls = [];
  const h = await boot({
    runId: RUN,
    dl: {
      save: async (r) => {
        calls.push(r);
        return { status: 'saved' };
      },
    },
  });
  bt(h, DL).on.click[0]();
  assert.equal(calls.length, 1); // before any await
  assert.equal(calls[0].filename, `${RUN}.md`);
  assert.match(calls[0].data, /^# /);
  await settle();
  assert.match(h.ids.tools.textContent, /Saved/);
});

test('declined download does not retry', async () => {
  const calls = [];
  const h = await boot({
    dl: {
      save: async (r) => {
        calls.push(r);
        throw { code: 'declined' };
      },
    },
  });
  bt(h, DL).on.click[0]();
  await settle();
  await h.advance(10000);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(h.ids.tools.textContent, /could not|Saved|Wait/);
  assert.equal(bt(h, DL).hidden, false);
  bt(h, DL).on.click[0](); // the tester asks again: that is a new request
  await settle();
  assert.equal(calls.length, 2);
});

test('a download the host cannot save hides the button and says so', async () => {
  const h = await boot({
    dl: {
      save: async () => {
        throw { code: 'host_unavailable' };
      },
    },
  });
  bt(h, DL).on.click[0]();
  await settle();
  assert.equal(bt(h, DL).hidden, true);
  assert.match(h.ids.tools.textContent, /could not be saved/);
});

test('copy uses the clipboard, then falls back to selecting the text', async () => {
  let got = '';
  const h = await boot({
    nav: {
      clipboard: {
        writeText: async (d) => {
          got = d;
        },
      },
    },
  });
  const copy = bt(h, 'Copy the export as Markdown');
  copy.on.click[0]();
  await settle();
  assert.match(got, /^# /);
  assert.match(h.ids.tools.textContent, /Copied/);
  const h2 = await boot();
  doc.execCommand = () => true;
  bt(h2, 'Copy the export as Markdown').on.click[0]();
  await settle();
  const box = find(h2.ids.tools, (n) => n.tag === 'textarea')[0];
  assert.equal(box.selected, true);
  assert.match(h2.ids.tools.textContent, /Copied/);
  doc.execCommand = () => false;
  bt(h2, 'Copy the export as Markdown').on.click[0]();
  await settle();
  assert.match(box.className, /shown/);
  assert.match(h2.ids.tools.textContent, /Copy it yourself/);
});

test('every control in the header and tools has an accessible name', async () => {
  const h = await boot({ dl: { save: async () => ({ status: 'saved' }) } });
  const ctl = [h.ids.quick, h.ids.tools].flatMap((r) =>
    find(r, (n) => ['button', 'select', 'textarea'].includes(n.tag)),
  );
  assert.ok(ctl.length >= 6);
  for (const n of ctl) assert.ok(n.attrs['aria-label'] || n.textContent, n.tag);
});

test('offline with nothing waiting is neutral, not an error', async () => {
  const h = await boot();
  h.nav.onLine = false;
  h.win('offline');
  assert.equal(h.ids.queue.textContent, 'Offline');
  assert.doesNotMatch(h.ids.queue.className, /bad/);
});

test('offline with writes waiting is shown as an error', async () => {
  const g = gate();
  const h = await boot({
    runId: RUN,
    seed: [[`results/${RUN}:open-home`, { runId: RUN, itemId: 'open-home' }]],
    plan: [{ wait: g.wait }],
  });
  h.nav.onLine = false;
  click(h, 'open-home', 'pass');
  await settle();
  h.win('offline');
  assert.equal(h.ids.queue.textContent, 'Offline, 1 waiting');
  assert.match(h.ids.queue.className, /bad/);
  g.go();
  await settle();
});

test('an issue with no type writes a summary with a null type', async () => {
  const h = await boot();
  h.emit();
  h.remote('open-home', { result: 'issue' });
  await settle();
  assert.equal(sumWrites(h).length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(sumWrites(h)[0].data.issues)), [
    { itemId: 'open-home', type: null, env: 'staging' },
  ]);
});

const RETRY = 'Retry saving the summary';
const seedHome = [
  [`results/${RUN}:open-home`, { runId: RUN, itemId: 'open-home' }],
];
test('a failed summary write is retried twice, then offers a Retry button', async () => {
  const e = { code: 'internal' };
  const h = await boot({
    runId: RUN,
    seed: seedHome,
    sumPlan: [{ error: e }, { error: e }, { error: e }, { error: e }],
  });
  h.emit();
  click(h, 'open-home', 'pass');
  await settle();
  assert.equal(sumWrites(h).length, 1);
  assert.equal(bt(h, RETRY).hidden, true);
  await h.advance(2000);
  assert.equal(sumWrites(h).length, 2);
  await h.advance(4000);
  assert.equal(sumWrites(h).length, 3);
  assert.equal(bt(h, RETRY).hidden, false);
  await h.advance(600000);
  assert.equal(sumWrites(h).length, 3);
  bt(h, RETRY).on.click[0]();
  await settle();
  assert.equal(sumWrites(h).length, 4);
});

test('a transient summary failure is retried and clears the message', async () => {
  const h = await boot({
    runId: RUN,
    seed: seedHome,
    sumPlan: [{ error: { code: 'internal' } }],
  });
  h.emit();
  click(h, 'open-home', 'pass');
  await settle();
  assert.match(h.ids.tools.textContent, /Summary not saved/);
  await h.advance(2000);
  assert.equal(sumWrites(h).length, 2);
  assert.doesNotMatch(h.ids.tools.textContent, /Summary not saved/);
  assert.deepEqual(h.overlap, []);
});

test('a burst of changes repaints once', async () => {
  const h = await boot();
  let n = 0;
  const d = Object.getOwnPropertyDescriptor(N.prototype, 'textContent');
  Object.defineProperty(h.ids.queue, 'textContent', {
    get() {
      return d.get.call(this);
    },
    set(v) {
      n += 1;
      d.set.call(this, v);
    },
  });
  for (let i = 0; i < 10; i += 1) h.api.state.onChange.forEach((f) => f());
  assert.equal(n, 0);
  await settle();
  assert.equal(n, 1);
});

test('the card being edited stays shown until the filter is applied again', async () => {
  const h = await boot();
  h.remote('open-home', { result: 'issue' });
  bt(h, ISSUES).on.click[0]();
  const pass = h.btn('open-home', 'pass');
  pass.focus();
  pass.on.click[0]();
  await settle();
  assert.equal(h.api.state.results.get('open-home').result, 'pass');
  assert.equal(cardOf(h, 'open-home').hidden, false);
  assert.equal(doc.activeElement, pass);
  bt(h, ISSUES).on.click[0]();
  bt(h, ISSUES).on.click[0]();
  assert.equal(cardOf(h, 'open-home').hidden, true);
});

test('copy keeps focus on the button when it works and shows the box when it does not', async () => {
  const h = await boot();
  const copy = bt(h, 'Copy the export as Markdown');
  const box = find(h.ids.tools, (n) => n.tag === 'textarea')[0];
  doc.execCommand = () => true;
  copy.focus();
  copy.on.click[0]();
  await settle();
  assert.equal(box.focusOpt.preventScroll, true);
  assert.equal(doc.activeElement, copy);
  assert.doesNotMatch(box.className, /shown/);
  doc.execCommand = () => {
    throw new Error('no');
  };
  copy.on.click[0]();
  await settle();
  assert.match(box.className, /shown/);
  assert.equal(doc.activeElement, box);
});
