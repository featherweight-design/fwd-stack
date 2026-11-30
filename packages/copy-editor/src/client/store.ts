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
/**
 * `saved`: every edit is in storage. `unsaved`: some edit exists only in memory (storage threw or is
 * missing). `blocked`: storage holds a payload from another version, which is never overwritten.
 */
export type Persistence = 'saved' | 'unsaved' | 'blocked';
export type EditStore = {
  /** key to pending text, null-prototype. The same object until something changes. */
  get(): Record<string, string>;
  entries(): SubmittedEdit[];
  persistence(): Persistence;
  set(key: string, to: string, from: string): void;
  remove(key: string): void;
  clear(): void;
  /**
   * Drop edits whose row is gone, read-only or changed since the edit was made. A null or empty
   * row list is a no-op: pass only rows the server has returned.
   */
  reconcile(rows: readonly CopyString[] | null | undefined): string[];
  subscribe(fn: () => void): () => void;
  /** Merge in what another tab saved. Wired to the `storage` event while anyone subscribes. */
  handleStorageEvent(e: { key: string | null }): void;
};

const VERSION = 1;

/** `foreign` is true when storage holds a JSON object stamped with another version. */
export function readStored(raw: string | null): {
  edits: Pending;
  foreign: boolean;
} {
  const edits: Pending = new Map();
  try {
    const data: unknown = raw ? JSON.parse(raw) : null;
    if (typeof data !== 'object' || data === null) {
      return { edits, foreign: false };
    }
    const d = data as { v?: unknown; edits?: unknown };
    if (d.v !== undefined && d.v !== VERSION) return { edits, foreign: true };
    if (d.v !== VERSION || typeof d.edits !== 'object' || d.edits === null) {
      return { edits, foreign: false };
    }
    for (const [key, e] of Object.entries(d.edits)) {
      const x = e as Partial<Entry> | null;
      if (typeof x?.from === 'string' && typeof x.to === 'string') {
        edits.set(key, { from: x.from, to: x.to });
      }
    }
  } catch {
    edits.clear();
  }
  return { edits, foreign: false };
}

export function parseStored(raw: string | null): Pending {
  return readStored(raw).edits;
}

/** Split pending edits into those still valid against the current rows and the dropped keys. */
export function reconcileEdits(
  pending: Pending,
  rows: readonly CopyString[],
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

const same = (a: Entry | undefined, b: Entry | undefined): boolean =>
  a === b || (!!a && !!b && a.from === b.from && a.to === b.to);

/** Keys whose entry differs, present on one side only or with different text. */
function diffKeys(a: Pending, b: Pending): Set<string> {
  const out = new Set<string>();
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    if (!same(a.get(k), b.get(k))) out.add(k);
  }
  return out;
}

/**
 * Storage is the truth for every key except the dirty ones, whose latest state (present or
 * removed) only exists in memory because a write failed. So a removal in another tab drops the
 * edit here, and a failed save is never overwritten.
 */
export function mergeStored(
  memory: Pending,
  stored: Pending,
  dirty: ReadonlySet<string>,
): Pending {
  const out: Pending = new Map();
  for (const [k, e] of stored) if (!dirty.has(k)) out.set(k, e);
  for (const [k, e] of memory) if (dirty.has(k)) out.set(k, e);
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
 * Memory is the source of truth for edits that failed to save; for everything else storage is, so
 * another tab's save, removal or clear shows up here. A stored payload with an unknown version is
 * never overwritten (`persistence()` is `blocked`).
 */
export function createEditStore(
  storageKey: string,
  opts: { storage?: StorageLike | null; events?: StorageEvents | null } = {},
): EditStore {
  const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
  const events = opts.events === undefined ? defaultEvents() : opts.events;
  const subs = new Set<() => void>();
  let pending: Pending = new Map();
  /** What storage held the last time we read or wrote it. */
  let saved: Pending = new Map();
  let dirty: ReadonlySet<string> = new Set();
  let blocked = false;
  let snap: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  let list: SubmittedEdit[] = [];

  const read = (): ReturnType<typeof readStored> | null => {
    if (!storage) return null;
    try {
      return readStored(storage.getItem(storageKey));
    } catch {
      return null;
    }
  };
  const persist = (next: Pending): void => {
    if (!storage) return;
    let ok = false;
    try {
      blocked = readStored(storage.getItem(storageKey)).foreign;
      if (!blocked) {
        if (next.size === 0) storage.removeItem(storageKey);
        else {
          storage.setItem(
            storageKey,
            JSON.stringify({ v: VERSION, edits: Object.fromEntries(next) }),
          );
        }
        ok = true;
      }
    } catch {
      // Quota or private mode: keep working from memory.
    }
    if (ok) saved = next;
    dirty = ok ? new Set() : diffKeys(next, saved);
  };
  const commit = (next: Pending, write: boolean): void => {
    pending = next;
    snap = Object.assign(
      Object.create(null) as Record<string, string>,
      Object.fromEntries([...next].map(([k, e]) => [k, e.to])),
    );
    list = [...next].map(([key, e]) => ({ key, ...e }));
    if (write) persist(next);
    for (const fn of [...subs]) fn();
  };
  const sync = (): void => {
    const r = read();
    if (!r) return;
    blocked = r.foreign;
    if (r.foreign) return;
    const merged = mergeStored(pending, r.edits, dirty);
    saved = r.edits;
    dirty = diffKeys(merged, saved);
    if (diffKeys(merged, pending).size > 0) commit(merged, false);
  };
  const onStorage = (e: { key: string | null }): void => {
    // A null key means storage was cleared: handled like any other change.
    if (e.key === null || e.key === storageKey) sync();
  };
  const first = read();
  blocked = first?.foreign ?? false;
  saved = new Map(first?.edits);
  commit(new Map(saved), false);

  return {
    get: () => snap,
    entries: () => list,
    persistence() {
      if (blocked) return 'blocked';
      const unsaved = storage ? dirty.size > 0 : pending.size > 0;
      return unsaved ? 'unsaved' : 'saved';
    },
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
      if (!rows || rows.length === 0) return [];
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
