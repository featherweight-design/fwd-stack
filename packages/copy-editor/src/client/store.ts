import type { CopyString, SubmittedEdit } from '../core/types.ts';

export type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};
export type StorageEvents = {
  addEventListener(
    type: 'storage',
    fn: (e: { key: string | null }) => void,
  ): void;
  removeEventListener(
    type: 'storage',
    fn: (e: { key: string | null }) => void,
  ): void;
};
type Entry = { from: string; to: string };
/** A Map, so a key such as `__proto__` is plain data. */
type Pending = Map<string, Entry>;
export type EditStore = {
  /** key to pending text. The same object until something changes. */
  get(): Record<string, string>;
  entries(): SubmittedEdit[];
  set(key: string, to: string, from: string): void;
  remove(key: string): void;
  clear(): void;
  /** Drop edits whose row is gone, read-only or changed since the edit was made. */
  reconcile(rows: CopyString[]): string[];
  subscribe(fn: () => void): () => void;
  /** Merge in what another tab saved. Wired to the `storage` event while anyone subscribes. */
  handleStorageEvent(e: { key: string | null }): void;
};

const VERSION = 1;

export function parseStored(raw: string | null): Pending {
  const out: Pending = new Map();
  try {
    const data: unknown = raw ? JSON.parse(raw) : null;
    if (typeof data !== 'object' || data === null) return out;
    const d = data as { v?: unknown; edits?: unknown };
    if (d.v !== VERSION || typeof d.edits !== 'object' || d.edits === null) {
      return out;
    }
    for (const [key, e] of Object.entries(d.edits)) {
      const x = e as Partial<Entry> | null;
      if (typeof x?.from === 'string' && typeof x.to === 'string') {
        out.set(key, { from: x.from, to: x.to });
      }
    }
  } catch {
    out.clear();
  }
  return out;
}

/** Split pending edits into those still valid against the current rows and the dropped keys. */
export function reconcileEdits(
  pending: Pending,
  rows: CopyString[],
): { kept: Pending; dropped: string[] } {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const kept: Pending = new Map();
  const dropped: string[] = [];
  for (const [key, e] of pending) {
    const row = byKey.get(key);
    if (row && !row.readOnly && row.text === e.from && e.to !== e.from) {
      kept.set(key, e);
    } else dropped.push(key);
  }
  return { kept, dropped };
}

/**
 * What another tab saved, merged into memory. Memory entries are kept when storage lacks them or
 * when they never reached storage; otherwise storage wins. A removal in another tab is not
 * propagated: `reconcile` drops edits that no longer apply.
 */
export function mergeStored(
  memory: Pending,
  stored: Pending,
  unsaved: ReadonlySet<string>,
): Pending {
  const out: Pending = new Map(stored);
  for (const [key, e] of memory) {
    if (!stored.has(key) || unsaved.has(key)) out.set(key, e);
  }
  return out;
}

function defaultStorage(): StorageLike | null {
  try {
    const s = (globalThis as { localStorage?: StorageLike }).localStorage;
    return s ?? null;
  } catch {
    return null;
  }
}

function defaultEvents(): StorageEvents | null {
  const g = globalThis as Partial<StorageEvents>;
  return typeof g.addEventListener === 'function' ? (g as StorageEvents) : null;
}

/**
 * `storageKey` comes from the host and should carry a version, such as `my-app:copy-edits:v1`.
 * Memory is the source of truth; storage is a mirror, so a throwing or missing storage only costs
 * persistence. Edits that failed to persist are never overwritten by another tab's write.
 */
export function createEditStore(
  storageKey: string,
  opts: { storage?: StorageLike | null; events?: StorageEvents | null } = {},
): EditStore {
  const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
  const events = opts.events === undefined ? defaultEvents() : opts.events;
  const subs = new Set<() => void>();
  let pending: Pending = new Map();
  let unsaved: ReadonlySet<string> = new Set();
  let snap: Record<string, string> = {};
  let list: SubmittedEdit[] = [];

  const read = (): Pending => {
    try {
      return parseStored(storage ? storage.getItem(storageKey) : null);
    } catch {
      return new Map();
    }
  };
  const commit = (next: Pending, persist: boolean): void => {
    pending = next;
    snap = Object.fromEntries([...next].map(([k, e]) => [k, e.to]));
    list = [...next].map(([key, e]) => ({ key, ...e }));
    if (persist && storage) {
      try {
        if (next.size === 0) storage.removeItem(storageKey);
        else {
          storage.setItem(
            storageKey,
            JSON.stringify({ v: VERSION, edits: Object.fromEntries(next) }),
          );
        }
        unsaved = new Set();
      } catch {
        // Quota or private mode: keep working from memory and remember none of it is saved.
        unsaved = new Set(next.keys());
      }
    }
    for (const fn of [...subs]) fn();
  };
  const sync = (): void => {
    const merged = mergeStored(pending, read(), unsaved);
    if (
      merged.size !== pending.size ||
      [...merged].some(([k, e]) => {
        const p = pending.get(k);
        return p?.to !== e.to || p.from !== e.from;
      })
    ) {
      commit(merged, false);
    }
  };
  const onStorage = (e: { key: string | null }): void => {
    // A null key is a clear of all storage; memory stays the source of truth.
    if (e.key === storageKey) sync();
  };
  commit(read(), false);

  return {
    get: () => snap,
    entries: () => list,
    set(key, to, from) {
      const next = new Map(pending);
      if (to === from) next.delete(key);
      else next.set(key, { from, to });
      commit(next, true);
    },
    remove(key) {
      const next = new Map(pending);
      next.delete(key);
      commit(next, true);
    },
    clear: () => commit(new Map(), true),
    reconcile(rows) {
      const { kept, dropped } = reconcileEdits(pending, rows);
      if (dropped.length > 0) commit(kept, true);
      return dropped;
    },
    subscribe(fn) {
      if (subs.size === 0) {
        sync();
        events?.addEventListener('storage', onStorage);
      }
      subs.add(fn);
      return () => {
        subs.delete(fn);
        if (subs.size === 0) events?.removeEventListener('storage', onStorage);
      };
    },
    handleStorageEvent: onStorage,
  };
}
