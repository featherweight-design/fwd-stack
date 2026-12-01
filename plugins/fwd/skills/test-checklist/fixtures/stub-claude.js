/* global window */
// Probe stub: a plain browser script for the local copy of a checklist page (see SKILL.md,
// "Before first publish"). Include it before the page script. It defines window.claude with an
// in-memory fake db and a downloads.save that records its calls. It covers the surface the page
// calls and nothing else, so it shows layout and boot, not that saving works against the real db.
(function () {
  const docs = new Map();
  const saved = [];
  const subs = [];
  // The matching docs of one collection query, in the order the spec asks for.
  const run = (name, spec) => {
    let r = [...docs].filter(
      ([p, d]) => p.startsWith(name + '/') && (!spec.f || d[spec.f] === spec.v),
    );
    if (spec.order) {
      const [f, dir] = spec.order;
      r.sort(([, x], [, y]) =>
        dir === 'desc' ? (x[f] < y[f] ? 1 : -1) : x[f] < y[f] ? -1 : 1,
      );
    }
    if (spec.lim) r = r.slice(0, spec.lim);
    return r.map(([p, d]) => ({ id: p.slice(name.length + 1), data: () => d }));
  };
  // The page loads its saved results only through onSnapshot, so a subscriber gets the current
  // docs once on subscribing and again after every write, the way the real db pushes them.
  const push = (s) =>
    s.next({
      metadata: { fromCache: false, hasPendingWrites: false },
      docs: run(s.name, s.spec),
    });
  const changed = () =>
    subs.forEach((s) => Promise.resolve().then(() => push(s)));
  const db = {
    doc: (path) => ({
      get: async () => ({ exists: docs.has(path), data: () => docs.get(path) }),
      set: async (data) => {
        docs.set(path, { ...data });
        changed();
      },
      update: async (data) => {
        if (!docs.has(path)) throw { code: 'invalid_argument' };
        Object.assign(docs.get(path), data);
        changed();
      },
    }),
    collection: (name) => {
      const q = (spec) => ({
        where: (f, _op, v) => q({ ...spec, f, v }),
        orderBy: (f, dir) => q({ ...spec, order: [f, dir] }),
        limit: (n) => q({ ...spec, lim: n }),
        get: async () => ({ docs: run(name, spec) }),
        onSnapshot: (next, err) => {
          const s = { name, spec, next, err };
          subs.push(s);
          Promise.resolve().then(() => push(s));
        },
      });
      return q({});
    },
  };
  const downloads = {
    save: async (r) => {
      saved.push(r);
      return { status: 'saved' };
    },
  };
  window.claude = {
    use: async (name) =>
      name === 'db' ? db : name === 'downloads' ? downloads : null,
    // For poking at what the page wrote while probing.
    __stub: { docs, saved, subs },
  };
})();
