/* global window */
// Probe stub: a plain browser script for the local copy of a checklist page (see SKILL.md,
// "Before first publish"). Include it before the page script. It defines window.claude with an
// in-memory fake db and a downloads.save that records its calls. It covers the surface the page
// calls and nothing else, so it shows layout and boot, not that saving works against the real db.
(function () {
  const docs = new Map();
  const saved = [];
  const subs = [];
  const db = {
    doc: (path) => ({
      get: async () => ({ exists: docs.has(path), data: () => docs.get(path) }),
      set: async (data) => {
        docs.set(path, { ...data });
      },
      update: async (data) => {
        if (!docs.has(path)) throw { code: 'invalid_argument' };
        Object.assign(docs.get(path), data);
      },
    }),
    collection: (name) => {
      const q = (spec) => ({
        where: (f, _op, v) => q({ ...spec, f, v }),
        orderBy: (f, dir) => q({ ...spec, order: [f, dir] }),
        limit: (n) => q({ ...spec, lim: n }),
        get: async () => {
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
            docs: r.map(([p, d]) => ({
              id: p.slice(name.length + 1),
              data: () => d,
            })),
          };
        },
        // Recorded, never fired: the page runs on what it reads, not on pushed snapshots.
        onSnapshot: (next, err) => subs.push({ next, err }),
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
