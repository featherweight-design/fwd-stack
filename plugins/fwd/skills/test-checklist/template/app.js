/* global extras, claude */
// The names from logic.mjs are readonly globals in eslint.config.mjs.
// Core page script. logic.mjs and extras.js are inlined before this file, so their names share
// this scope. Every dynamic string reaches the page through textContent or append(string).
(async function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const list = JSON.parse($('list').textContent);
  const sections = list.sections;
  const byId = new Map();
  sections.forEach((s) => s.items.forEach((it) => byId.set(it.id, { it, s })));
  const LOCK = [
    'revoked',
    'not_granted',
    'capability_disabled',
    'capability_removed',
  ];
  const state = {
    runId: '',
    db: null,
    results: new Map(),
    readOnly: false,
    inflight: 0,
  };
  const ui = new Map(); // item id -> { card, btn, notes, stamp }
  const pills = new Map(); // section id -> count element
  const pending = new Map(); // item id -> { timer }: notes typed and not yet saved
  const chains = new Map(); // item id -> last write, so one write runs at a time per doc
  const code = (e) => (e && e.code) || '';
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = () => 200 + Math.random() * 600;

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  // Text with [[Label]] parts: labels become bold text nodes, never HTML.
  function rich(parent, text) {
    String(text)
      .split(/\[\[\??(.+?)\]\]/)
      .forEach((part, i) => {
        if (i % 2) parent.append(el('b', '', part));
        else if (part) parent.append(part);
      });
    return parent;
  }
  function notice(text) {
    $('notice').textContent = text;
    $('notice').hidden = !text;
  }
  function currentRunId() {
    const re = /^r-\d{8}-\d{4}-[a-z0-9]{4}$/;
    try {
      const saved = localStorage.getItem('checklist.run');
      if (re.test(saved)) return saved;
    } catch {
      /* storage blocked: a fresh run id each load */
    }
    const d = new Date().toISOString();
    const rand = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
    const id = `r-${d.slice(0, 10).replace(/-/g, '')}-${d.slice(11, 16).replace(':', '')}-${rand}`;
    try {
      localStorage.setItem('checklist.run', id);
    } catch {
      /* storage blocked */
    }
    return id;
  }

  function stamp(id, text) {
    const s = ui.get(id).stamp;
    s.textContent = text;
    s.className = 'stamp' + (text.startsWith('Not saved') ? ' bad' : '');
  }
  function lockPage(text) {
    state.readOnly = true;
    notice(text);
    ui.forEach((u) => {
      RESULT_VALUES.forEach((k) => (u.btn[k].disabled = true));
      u.notes.readOnly = true;
    });
  }
  function fail(id, e) {
    const c = code(e);
    if (LOCK.includes(c))
      lockPage(
        'Saving has been turned off for this page. What is on screen is not saved.',
      );
    stamp(
      id,
      c === 'quota_exceeded' || c === 'resource_exhausted'
        ? 'Not saved: storage limit reached'
        : 'Not saved',
    );
  }

  // One field-level write. update first, so a doc another device already made is never replaced;
  // only a missing doc (invalid_argument) gets the skeleton set. unavailable retries once.
  function write(id, kind, value) {
    const patch = resultPatch(kind, value, new Date().toISOString());
    if (patch.error) return Promise.resolve(false);
    const ref = state.db.doc('results/' + resultDocId(state.runId, id));
    const once = async () => {
      try {
        await ref.update(patch);
      } catch (e) {
        if (code(e) !== 'invalid_argument') throw e;
        await ref.set({
          ...skeleton(
            state.runId,
            id,
            byId.get(id).s.defaultEnv,
            patch.updatedAt,
          ),
          ...patch,
        });
      }
    };
    const run = async () => {
      state.inflight += 1;
      stamp(id, 'Saving...');
      try {
        try {
          await once();
        } catch (e) {
          if (code(e) !== 'unavailable') throw e;
          await wait(jitter());
          await once();
        }
        stamp(
          id,
          'Saved ' +
            new Date().toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            }),
        );
        return true;
      } catch (e) {
        fail(id, e);
        return false;
      } finally {
        state.inflight -= 1;
      }
    };
    const next = (chains.get(id) || Promise.resolve()).then(run);
    chains.set(id, next);
    return next;
  }

  function refreshHeader() {
    const c = counts(list, state.results);
    $('legend').textContent = `${c.done} of ${c.total} done`;
    const pct = c.total ? Math.round((c.done / c.total) * 100) : 0;
    $('bar').setAttribute('aria-valuenow', String(pct));
    $('bar').setAttribute('aria-valuetext', `${c.done} of ${c.total} done`);
    $('fill').style.width = pct + '%';
    sections.forEach(
      (s) =>
        (pills.get(s.id).textContent =
          `${c.bySection[s.id].done}/${c.bySection[s.id].total}`),
    );
  }
  // The focused-or-pending guard: a snapshot never sets a textarea's value while the tester is in
  // it or has typed text that is not saved yet (including text whose save failed).
  function refreshItem(id) {
    const u = ui.get(id);
    const doc = normalizeResult(state.results.get(id));
    const r = doc ? doc.result : null;
    RESULT_VALUES.forEach((k) =>
      u.btn[k].setAttribute('aria-pressed', String(r === k)),
    );
    u.card.className = 'item' + (r ? ' is-' + r : '');
    if (
      doc &&
      typeof doc.notes === 'string' &&
      !pending.has(id) &&
      u.notes !== document.activeElement &&
      u.notes.value !== doc.notes
    )
      u.notes.value = doc.notes;
  }

  async function pick(id, clicked) {
    if (state.readOnly) return;
    const prev = state.results.get(id);
    const cur = normalizeResult(prev);
    const next = nextResult(cur ? cur.result : null, clicked);
    state.results.set(id, {
      ...prev,
      itemId: id,
      result: next,
      type: next === 'issue' && cur ? cur.type : null,
    });
    refreshItem(id);
    refreshHeader();
    if (await write(id, 'result', next)) return;
    if (prev) state.results.set(id, prev);
    else state.results.delete(id);
    refreshItem(id);
    refreshHeader();
  }

  async function saveNotes(id) {
    const entry = pending.get(id);
    if (!entry || state.readOnly) return;
    clearTimeout(entry.timer);
    entry.timer = 0;
    const notes = ui.get(id).notes;
    const value = notes.value;
    const ok = await write(id, 'notes', value);
    if (
      ok &&
      pending.get(id) === entry &&
      !entry.timer &&
      notes.value === value
    )
      pending.delete(id);
  }

  function buildItem(it, s, n) {
    const card = el('article', 'item');
    card.id = 'item-' + it.id;
    const h = el('h3');
    h.append(el('span', 'num', String(n)), it.title);
    card.append(h);
    if (it.tags.length) {
      const tags = el('p');
      it.tags.forEach((t) => tags.append(el('span', 'tag', t)));
      card.append(tags);
    }
    const steps = el('ol');
    it.steps.forEach((t) => steps.append(rich(el('li'), t)));
    card.append(steps);
    const where = el('p');
    Object.entries(it.where).forEach(([env, path]) => {
      const w = el('span', 'wh');
      w.append(el('span', 'env', env), el('code', '', path));
      where.append(w);
    });
    card.append(where);
    if (it.see) {
      const see = el('p');
      see.append(el('span', 'lbl', 'You should see'));
      card.append(rich(see, it.see));
    }
    const seg = el('div', 'seg');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Result for ' + it.title);
    const btn = {};
    RESULT_VALUES.forEach((k) => {
      const b = el('button', 'segb ' + k, k[0].toUpperCase() + k.slice(1));
      b.type = 'button';
      b.dataset.item = it.id;
      b.dataset.act = k;
      b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', () => pick(it.id, k));
      btn[k] = b;
      seg.append(b);
    });
    card.append(seg);
    const notes = el('textarea');
    notes.dataset.item = it.id;
    notes.setAttribute('aria-label', 'Notes for ' + it.title);
    notes.placeholder = 'Notes (optional)';
    notes.addEventListener('input', () => {
      const entry = pending.get(it.id) || { timer: 0 };
      pending.set(it.id, entry);
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => saveNotes(it.id), 800);
    });
    notes.addEventListener('focusout', () => saveNotes(it.id));
    const lab = el('label');
    lab.append(el('span', 'lbl', 'Notes'), notes);
    const st = el('span', 'stamp');
    st.dataset.item = it.id;
    st.setAttribute('aria-live', 'polite');
    card.append(lab, st);
    ui.set(it.id, { card, btn, notes, stamp: st });
    return card;
  }

  function build() {
    $('title').textContent = list.title;
    const before = $('before');
    const items = list.before.items || [];
    if (items.length) {
      before.append(el('h2', '', list.before.title));
      const ul = el('ul');
      items.forEach((t) => ul.append(rich(el('li'), t)));
      before.append(ul);
    } else before.hidden = true;
    let n = 0;
    sections.forEach((s, si) => {
      const sec = el('section', 'sec' + (s.destructive ? ' danger' : ''));
      sec.id = 'sec-' + s.id;
      const h = el('h2', '', `${si + 1}. ${s.title}`);
      if (s.destructive) h.append(el('span', 'badge', 'Removes data'));
      sec.append(h);
      if (s.note) sec.append(el('p', 'note', s.note));
      if (!s.items.length)
        sec.append(el('p', 'muted', 'No items in this section.'));
      s.items.forEach((it) => sec.append(buildItem(it, s, (n += 1))));
      $('main').append(sec);
      const pill = el('a', 'pill');
      pill.setAttribute('href', '#sec-' + s.id);
      const count = el('span', 'count');
      pill.append(el('span', '', s.title), count);
      pills.set(s.id, count);
      $('nav').append(pill);
    });
    if (!n)
      $('main').append(el('p', 'muted', 'This checklist has no items yet.'));
  }

  let loadTimer = 0;
  let loadingNotice = false;
  let retried = false;
  function onSnap(snap) {
    if (!snap.metadata || !snap.metadata.fromCache) {
      clearTimeout(loadTimer);
      if (loadingNotice && !state.readOnly) notice('');
      loadingNotice = false;
    }
    const m = new Map();
    (snap.docs || []).forEach((d) => {
      const data = d.data();
      if (data && byId.has(data.itemId)) m.set(data.itemId, data);
    });
    state.results = m;
    byId.forEach((_, id) => refreshItem(id));
    refreshHeader();
  }
  // Called once from start-up, and once more after a transient error. Never from render.
  function subscribe() {
    state.db
      .collection('results')
      .where('runId', '==', state.runId)
      .onSnapshot(onSnap, (e) => {
        clearTimeout(loadTimer);
        const c = code(e);
        if (c === 'unavailable' && !retried) {
          retried = true;
          setTimeout(subscribe, jitter());
        } else if (LOCK.includes(c))
          lockPage(
            'Saving has been turned off for this page. What is on screen is not saved.',
          );
        else
          notice(
            'Saved results could not be loaded. Changes you make may not sync.',
          );
      });
  }

  state.runId = currentRunId();
  build();
  refreshHeader();
  try {
    state.db = typeof claude === 'undefined' ? null : await claude.use('db');
  } catch {
    state.db = null;
  }
  if (!state.db)
    lockPage(
      'Saving is not available in this view, so the checklist is read-only.',
    );
  else {
    loadingNotice = true;
    loadTimer = setTimeout(
      () =>
        notice(
          'Still loading saved results. You can keep going; changes sync when the connection returns.',
        ),
      10000,
    );
    subscribe();
  }
  window.addEventListener('online', () =>
    pending.forEach((_, id) => saveNotes(id)),
  );
  extras({
    list,
    state,
    ui,
    byId,
    el,
    rich,
    write,
    refreshItem,
    refreshHeader,
  });
})();
