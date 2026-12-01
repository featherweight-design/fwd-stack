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
    inflight: 0, // writes running
    queued: 0, // writes waiting or running, for any doc
    loaded: false, // a server snapshot of the results has arrived
    hasPending: false, // the last snapshot said it still holds local writes
    blocked: new Set(), // extras: unset items that cannot be set yet
    touched: new Set(), // extras: items the tester changed since a filter was last applied
    run: null, // extras: the run doc, once known
    onChange: [], // extras hooks: called after any change to results, queue or lock
    fresh: false, // no run id was stored: this load started a new one
    afterItem: [], // extras hooks: called with an item id after it is drawn
    patchExtra: null, // extras hook: async (id, kind, patch) => fields added to a write's patch
  };
  const confirmed = new Map(); // item id -> last doc the db confirmed (a snapshot or our own write)
  const stale = new Set(); // ids whose textarea was kept over a newer saved value
  const busy = new Map(); // item id -> writes queued or running for that doc
  const busyN = (id) => busy.get(id) || 0;
  const ui = new Map(); // item id -> { card, btn, notes, stamp }
  const pills = new Map(); // section id -> count element
  const secEls = new Map(); // section id -> section element
  const pending = new Map(); // item id -> { timer }: notes typed and not yet saved
  const chains = new Map(); // item id -> last write, so one write runs at a time per doc
  const code = (e) => (e && e.code) || '';
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = () => 200 + Math.random() * 600;
  let loadTimer = 0;
  let loadingNotice = false;
  let retried = false;
  let headerSig = '';
  let noticeKind = '';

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
  function notice(text, kind) {
    $('notice').textContent = text;
    $('notice').hidden = !text;
    noticeKind = text ? kind || '' : '';
  }
  // The lock notice wins: nothing else may replace it once the page is read-only.
  function say(text, kind) {
    if (!state.readOnly) notice(text, kind);
  }
  function clearNotice(kind) {
    if (noticeKind === kind) notice('');
  }
  function currentRunId() {
    const re = /^r-\d{8}-\d{4}-[a-z0-9]{4}$/;
    try {
      const saved = localStorage.getItem('checklist.run');
      if (re.test(saved)) return saved;
    } catch {
      /* storage blocked: a fresh run id each load */
    }
    state.fresh = true;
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
    clearTimeout(loadTimer);
    loadingNotice = false;
    notice(text, 'lock');
    ui.forEach((u) => {
      RESULT_VALUES.forEach((k) => (u.btn[k].disabled = true));
      u.notes.readOnly = true;
    });
    byId.forEach((_, id) => state.afterItem.forEach((f) => f(id)));
    state.onChange.forEach((f) => f());
  }
  function fail(id, e) {
    const c = code(e);
    if (LOCK.includes(c)) lockPage(LOCK_TEXT);
    stamp(
      id,
      c === 'quota_exceeded' || c === 'resource_exhausted'
        ? 'Not saved: storage limit reached'
        : 'Not saved',
    );
  }

  // Runs `job` after every earlier job under the same key, one at a time. The job must catch its
  // own errors. The key is an item id for this run's doc, or any other string for another doc.
  function enqueue(key, job) {
    busy.set(key, busyN(key) + 1);
    state.queued += 1;
    state.onChange.forEach((f) => f());
    const next = (chains.get(key) || Promise.resolve()).then(async () => {
      state.inflight += 1;
      try {
        return await job();
      } finally {
        state.inflight -= 1;
        state.queued -= 1;
        busy.set(key, busyN(key) - 1);
        state.onChange.forEach((f) => f());
      }
    });
    chains.set(
      key,
      next.catch(() => {}),
    );
    return next;
  }

  // One field-level write, queued behind any earlier write to the same doc. update first, so a
  // doc another device already made is never replaced. A missing doc rejects with
  // invalid_argument; then get() decides: if it exists now, update again (a second failure is a
  // real error); only if it is still absent is the skeleton set. The window between that get and
  // the set is a few ms and is last-writer-wins, because the db has no create-if-absent.
  // unavailable retries the whole write once.
  function write(id, kind, value) {
    state.touched.add(id);
    const reject = (why) => {
      stamp(id, 'Not saved: ' + why);
      return Promise.resolve(false);
    };
    const patch = resultPatch(kind, value, new Date().toISOString());
    if (patch.error) return reject(patch.error);
    const ref = state.db.doc('results/' + resultDocId(state.runId, id));
    const once = async () => {
      try {
        await ref.update(patch);
        return;
      } catch (e) {
        if (code(e) !== 'invalid_argument') throw e;
      }
      if ((await ref.get()).exists) {
        await ref.update(patch);
        return;
      }
      await ref.set({
        ...skeleton(
          state.runId,
          id,
          byId.get(id).s.defaultEnv,
          patch.updatedAt,
        ),
        ...patch,
      });
    };
    const run = async () => {
      stamp(id, 'Saving...');
      try {
        // Asked when this write's turn comes, so it sees what the db confirmed before it.
        if (state.patchExtra)
          Object.assign(patch, await state.patchExtra(id, kind, patch));
        try {
          await once();
        } catch (e) {
          if (code(e) !== 'unavailable') throw e;
          await wait(jitter());
          await once();
        }
        confirmed.set(id, {
          ...(confirmed.get(id) || { itemId: id, runId: state.runId }),
          ...patch,
        });
        clearNotice('save');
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
      }
    };
    return enqueue(id, run);
  }

  function refreshHeader() {
    state.onChange.forEach((f) => f());
    const c = counts(list, state.results);
    const sig = JSON.stringify(c);
    if (sig === headerSig) return;
    headerSig = sig;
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
    if (doc && typeof doc.notes === 'string' && u.notes.value !== doc.notes) {
      if (pending.has(id) || u.notes === document.activeElement)
        stale.add(id); // skipped now; a later snapshot redraws it even if the doc is unchanged
      else {
        u.notes.value = doc.notes;
        stale.delete(id);
      }
    }
    state.afterItem.forEach((f) => f(id));
  }

  // An optimistic field-level change: `local` makes the new doc, write sends the patch, and a
  // failure puts back what the db last confirmed (not the value before this change, which may
  // itself be unconfirmed), unless a later queued write for the doc decides the state.
  async function edit(id, kind, value, local) {
    if (state.readOnly) return;
    state.results.set(id, local(state.results.get(id)));
    refreshItem(id);
    refreshHeader();
    if (await write(id, kind, value)) return;
    if (busyN(id)) return;
    const ok = confirmed.get(id);
    if (ok) state.results.set(id, ok);
    else state.results.delete(id);
    refreshItem(id);
    refreshHeader();
    say('That change could not be saved, so it was put back.', 'save');
  }

  function pick(id, clicked) {
    if (state.blocked.has(id))
      return stamp(id, 'Not saved: the items it needs must pass first');
    const prev = state.results.get(id);
    const cur = normalizeResult(prev);
    const next = nextResult(cur ? cur.result : null, clicked);
    return edit(id, 'result', next, (p) => ({
      ...p,
      itemId: id,
      result: next,
      type: next === 'issue' && cur ? cur.type : null,
    }));
  }

  async function saveNotes(id) {
    const entry = pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = 0;
    if (state.readOnly) {
      stamp(id, 'Not saved: this page is read-only');
      return;
    }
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
    Object.entries(it.where || {}).forEach(([env, path]) => {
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
    const extra = el('div', 'extra');
    card.append(seg, extra);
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
    ui.set(it.id, { card, btn, notes, stamp: st, extra });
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
      secEls.set(s.id, sec);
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

  const sig = (doc) => JSON.stringify(normalizeResult(doc));
  // Merges into state.results: an item with a write queued or running keeps its local value
  // (a snapshot, a cached one especially, may not include that write yet). Only items whose
  // normalised doc changed are redrawn.
  function onSnap(snap) {
    if (!snap.metadata || !snap.metadata.fromCache) {
      clearTimeout(loadTimer);
      state.loaded = true;
      if (loadingNotice) clearNotice('load');
      loadingNotice = false;
    }
    state.hasPending = !!(snap.metadata && snap.metadata.hasPendingWrites);
    const server = new Map();
    (snap.docs || []).forEach((d) => {
      const data = d.data();
      if (data && byId.has(data.itemId)) server.set(data.itemId, data);
    });
    const changed = [];
    byId.forEach((_, id) => {
      if (busyN(id)) return;
      const doc = server.get(id);
      const before = sig(state.results.get(id));
      if (doc) {
        state.results.set(id, doc);
        confirmed.set(id, doc);
      } else {
        state.results.delete(id);
        confirmed.delete(id);
      }
      if (sig(doc) !== before || stale.has(id)) changed.push(id);
    });
    changed.forEach(refreshItem);
    refreshHeader();
  }
  const LOCK_TEXT =
    'Saving has been turned off for this page. What is on screen is not saved.';
  // Called once from start-up, and once more after a transient error. Never from render.
  function subscribe() {
    clearTimeout(loadTimer);
    loadingNotice = true;
    loadTimer = setTimeout(
      () =>
        say(
          'Still loading saved results. You can keep going; changes sync when the connection returns.',
          'load',
        ),
      10000,
    );
    state.db
      .collection('results')
      .where('runId', '==', state.runId)
      .onSnapshot(onSnap, (e) => {
        clearTimeout(loadTimer);
        const c = code(e);
        if (c === 'unavailable' && !retried) {
          retried = true;
          setTimeout(subscribe, jitter());
        } else if (LOCK.includes(c)) lockPage(LOCK_TEXT);
        else
          // Without the saved results a write could overwrite a teammate's, so stop writing.
          lockPage(
            'Saved results could not be loaded, so this checklist is read-only. Text you typed stays on screen.',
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
  else subscribe();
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
    edit,
    enqueue,
    confirmed,
    secEls,
    refreshItem,
    refreshHeader,
  });
})();
