/* exported extras */
// Run record, issue type, per-item environment and retest. app.js calls this once after the page
// is built, with its own handles. Every write is field-level through resultPatch; the item
// writes go through app.js's per-doc queue (`edit`, `enqueue`); the run doc has its own
// one-at-a-time guard. Every dynamic string reaches the page through textContent.
function extras(api) {
  const { list, state, ui, byId, el, edit, enqueue, confirmed } = api;
  const panel = document.getElementById('run');
  if (!state.db || !panel) return;
  const db = state.db;
  const now = () => new Date().toISOString();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const cap = (t) => t[0].toUpperCase() + t.slice(1);
  // The list carries no environments of its own: they are every defaultEnv and every `where` key.
  // A saved env outside this set is added to the select by `paint`, never blanked.
  const envs = [
    ...new Set(
      list.sections.flatMap((s) => [
        s.defaultEnv,
        ...s.items.flatMap((i) => Object.keys(i.where || {})),
      ]),
    ),
  ].filter(Boolean);
  const why = (e) => {
    const c = (e && e.code) || '';
    if (c === 'quota_exceeded' || c === 'resource_exhausted')
      return 'storage limit reached';
    if (
      [
        'revoked',
        'not_granted',
        'capability_disabled',
        'capability_removed',
      ].includes(c)
    )
      return 'saving is turned off';
    return 'check the connection and try again';
  };
  // One retry after a short random wait for `unavailable`, as for every other db call here.
  async function once(fn) {
    try {
      return await fn();
    } catch (e) {
      if (!e || e.code !== 'unavailable') throw e;
      await wait(200 + Math.random() * 600);
      return fn();
    }
  }
  const say = (p, text, bad) => {
    p.textContent = text;
    p.className = 'stamp' + (bad ? ' bad' : '');
  };
  function field(label, node) {
    const l = el('label');
    l.append(el('span', 'lbl', label), node);
    return l;
  }
  function input(placeholder) {
    const i = el('input', 'fld');
    i.type = 'text';
    i.placeholder = placeholder;
    return i;
  }
  function select(values, labelOf) {
    const s = el('select', 'fld');
    values.forEach((v) => {
      const o = el('option', '', labelOf ? labelOf(v) : v);
      o.value = v;
      s.append(o);
    });
    return s;
  }
  function button(text, name, onClick) {
    const b = el('button', 'btn', text);
    b.type = 'button';
    b.setAttribute('aria-label', name);
    b.addEventListener('click', onClick);
    return b;
  }

  let run = null;
  const top = el('div');
  const box = el('div');
  panel.append(top, box);
  panel.hidden = false;
  const runRef = () => db.doc('runs/' + state.runId);

  // ---- retest -------------------------------------------------------------------------------
  const retest = new Map(); // item id -> the earlier run's doc
  let priorRun = '';
  let retestLoaded = Promise.resolve(); // writes wait for this, so no first result misses retestOf
  const parts = new Map();

  function drawRetest(id) {
    const p = parts.get(id);
    const doc = retest.get(id);
    p.rt.hidden = !doc;
    if (!doc) return;
    const bits = [
      `Retest of ${priorRun}: it was ${doc.type || 'an issue'}.`,
      doc.notes ? `Earlier notes: ${doc.notes}` : '',
      doc.fixed ? `Marked fixed: ${doc.fixed.pr}` : '',
    ];
    p.info.textContent = bits.filter(Boolean).join(' ');
  }

  // Updates the EARLIER run's doc, queued like any other write to a doc (one at a time, in order).
  // The copy kept on the page comes from the db after the write, not from the typed value.
  function markFixed(id, link, msg, form) {
    if (state.readOnly)
      return say(msg, 'Not saved: this page is read-only', true);
    const patch = resultPatch('fixed', link.value, now());
    if (patch.error) return say(msg, 'Not saved: ' + patch.error, true);
    const key = 'results/' + resultDocId(priorRun, id);
    const ref = db.doc(key);
    say(msg, 'Saving...');
    return enqueue(key, async () => {
      try {
        await once(() => ref.update(patch));
        const snap = await once(() => ref.get());
        retest.set(
          id,
          snap.exists ? snap.data() : { ...retest.get(id), ...patch },
        );
        form.hidden = true;
        say(msg, 'Marked fixed');
        drawRetest(id);
      } catch (e) {
        say(msg, 'Not saved: ' + why(e), true);
      }
    });
  }

  async function loadRetest(prior) {
    const head = el('h2', '', 'Retest first');
    box.append(head);
    let docs;
    try {
      const snap = await once(() =>
        db.collection('results').where('runId', '==', prior).get(),
      );
      docs = snap.docs.map((d) => d.data());
    } catch {
      box.append(
        el(
          'p',
          'muted',
          'The earlier run could not be loaded, so retest details are missing.',
        ),
      );
      return;
    }
    priorRun = prior;
    carryOver(docs, list).forEach((id) =>
      retest.set(
        id,
        docs.find((d) => d.itemId === id),
      ),
    );
    head.textContent = `Retest first (${retest.size})`;
    if (!retest.size)
      box.append(el('p', 'muted', 'Nothing from that run needs a retest.'));
    retest.forEach((doc, id) => {
      const row = el('p');
      const a = el('a', 'jump', byId.get(id).it.title);
      a.setAttribute('href', '#item-' + id);
      row.append(a, ` (${doc.type || 'issue'})`);
      box.append(row);
      drawRetest(id);
    });
  }

  // A write that sets a result on a retested item carries retestOf until the db confirms a doc
  // that has it. Never a clear (result null) and never a notes, env or type write. It waits for the
  // earlier run to load first: a click made before then is held, not sent without retestOf.
  function wantRetest() {
    state.patchExtra = async (id, kind, patch) => {
      await retestLoaded;
      return kind === 'result' &&
        patch.result &&
        retest.has(id) &&
        !(confirmed.get(id) || {}).retestOf
        ? { retestOf: priorRun }
        : {};
    };
  }

  // ---- per-item controls --------------------------------------------------------------------
  function paint(id) {
    const p = parts.get(id);
    const raw = state.results.get(id);
    const doc = normalizeResult(raw);
    p.types.hidden = !(doc && doc.result === 'issue');
    TYPE_VALUES.forEach((t) => {
      p.tb[t].setAttribute('aria-pressed', String(!!doc && doc.type === t));
      p.tb[t].disabled = state.readOnly;
    });
    const env = (raw && raw.env) || byId.get(id).s.defaultEnv;
    if (![...p.env.children].some((o) => o.value === env)) {
      const o = el('option', '', env);
      o.value = env;
      p.env.append(o);
    }
    p.env.value = env;
    p.env.disabled = state.readOnly;
    p.open.disabled = state.readOnly;
    p.save.disabled = state.readOnly;
  }

  ui.forEach((u, id) => {
    const { it } = byId.get(id);
    const types = el('div', 'seg types');
    types.setAttribute('role', 'group');
    types.setAttribute('aria-label', 'Issue type for ' + it.title);
    types.hidden = true;
    const tb = {};
    TYPE_VALUES.forEach((t) => {
      const b = el('button', 'segb', cap(t));
      b.type = 'button';
      b.dataset.item = id;
      b.dataset.type = t;
      b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', () => {
        const cur = normalizeResult(state.results.get(id));
        const next = cur && cur.type === t ? null : t;
        edit(id, 'type', next, (p) => ({ ...p, itemId: id, type: next }));
      });
      tb[t] = b;
      types.append(b);
    });
    const env = select(envs);
    env.dataset.item = id;
    env.setAttribute('aria-label', 'Environment for ' + it.title);
    env.addEventListener('change', () => {
      const v = env.value;
      edit(id, 'env', v, (p) => ({ ...p, itemId: id, env: v }));
    });
    const rt = el('div', 'retest');
    rt.hidden = true;
    const info = el('p', 'muted');
    const form = el('div');
    form.hidden = true;
    const link = input('https://');
    link.setAttribute('aria-label', 'PR link for ' + it.title);
    const msg = el('span');
    msg.setAttribute('aria-live', 'polite');
    const save = button('Save link', 'Save PR link for ' + it.title, () =>
      markFixed(id, link, msg, form),
    );
    form.append(link, save, msg);
    const open = button('Mark fixed', 'Mark fixed: ' + it.title, () => {
      form.hidden = !form.hidden;
    });
    open.dataset.item = id;
    open.dataset.act = 'fixed';
    rt.append(info, open, form);
    u.extra.append(types, field('Environment', env), rt);
    parts.set(id, { types, tb, env, rt, info, open, save });
    paint(id);
  });
  state.afterItem.push(paint);

  // ---- run record ---------------------------------------------------------------------------
  function drawRun() {
    top.textContent = '';
    const t = el('p');
    t.textContent =
      `Run ${run.runId}: ${run.tester || 'no tester'}, ${run.device || 'device not given'}, ` +
      `${run.env}${run.deploy ? ', deploy ' + run.deploy : ''}.`;
    top.append(t);
    const msg = el('span', 'stamp');
    msg.setAttribute('aria-live', 'polite');
    if (run.finishedAt) {
      top.append(el('p', 'muted', 'Finished ' + run.finishedAt));
      return;
    }
    let finishing = false;
    top.append(
      button('Finish run', 'Finish this run', async () => {
        if (finishing) return;
        finishing = true;
        say(msg, 'Saving...');
        const at = now();
        try {
          await once(() => runRef().update({ finishedAt: at }));
          run = { ...run, finishedAt: at };
          drawRun();
        } catch (e) {
          say(msg, 'Not saved: ' + why(e), true);
        } finally {
          finishing = false;
        }
      }),
      msg,
    );
  }

  function adopt(doc) {
    run = doc;
    drawRun();
    if (run.retestFrom) {
      wantRetest();
      retestLoaded = loadRetest(run.retestFrom);
    }
  }

  // The first write of the run doc: get first, and set only when it is still absent. If another
  // device made it meanwhile its record is kept. The few ms between get and set are
  // last-writer-wins: the db has no create-if-absent.
  async function startRun(doc) {
    return once(async () => {
      const snap = await runRef().get();
      if (snap.exists) return snap.data();
      await runRef().set(doc);
      return doc;
    });
  }

  function drawStart(runs) {
    top.textContent = '';
    top.append(el('h2', '', 'Start a run'));
    const unfinished = state.fresh
      ? runs.filter((r) => !r.finishedAt && r.runId !== state.runId)
      : [];
    if (unfinished.length) {
      top.append(el('p', 'muted', 'Unfinished runs you can resume:'));
      unfinished.forEach((r) =>
        top.append(
          button(
            `Resume ${r.runId}${r.tester ? ' (' + r.tester + ')' : ''}`,
            'Resume run ' + r.runId,
            () => {
              try {
                localStorage.setItem('checklist.run', r.runId);
              } catch {
                return say(
                  msg,
                  'This browser blocks saving the run id, so it cannot resume.',
                  true,
                );
              }
              window.location.reload();
            },
          ),
        ),
      );
    }
    const tester = input('Your name or label');
    const device = input('Phone or computer');
    const deploy = input('Deploy id (optional)');
    const env = select(envs);
    const finished = runs.filter(
      (r) => r.finishedAt && r.runId !== state.runId,
    );
    const from = select(
      ['', ...finished.map((r) => r.runId)],
      (v) => v || 'No retest',
    );
    const msg = el('p', 'stamp');
    msg.setAttribute('aria-live', 'polite');
    const go = button('Start run', 'Start run', async () => {
      if (go.disabled) return;
      go.disabled = true;
      say(msg, 'Saving...');
      try {
        adopt(
          await startRun({
            runId: state.runId,
            deploy: deploy.value.trim(),
            env: env.value,
            tester: tester.value.trim(),
            device: device.value.trim(),
            startedAt: now(),
            finishedAt: null,
            ...(from.value ? { retestFrom: from.value } : {}),
          }),
        );
      } catch (e) {
        say(msg, 'Not saved: ' + why(e), true);
        go.disabled = false;
      }
    });
    top.append(
      field('Tester', tester),
      field('Device', device),
      field('Deploy', deploy),
      field('Environment', env),
      field('Retest from', from),
      go,
      msg,
    );
  }

  async function init() {
    let snap;
    try {
      snap = await once(() => runRef().get());
    } catch (e) {
      top.textContent = '';
      top.append(
        el('p', 'stamp bad', 'The run record could not be loaded: ' + why(e)),
        button('Retry', 'Retry loading the run record', init),
      );
      return;
    }
    if (snap.exists) return adopt(snap.data());
    let runs = [];
    try {
      // The 50 most recent runs. An older run cannot be picked to resume or retest here.
      const q = db.collection('runs').orderBy('startedAt', 'desc').limit(50);
      runs = (await once(() => q.get())).docs.map((d) => d.data());
    } catch {
      /* no resume or retest choices; a run can still start */
    }
    drawStart(runs);
  }
  init();
}
