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
type Pending = Record<string, Entry>;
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
  /** Reload from storage. Wired to the `storage` event while anyone subscribes. */
  handleStorageEvent(e: { key: string | null }): void;
};

const VERSION = 1;

export function parseStored(raw: string | null): Pending {
  try {
    const data: unknown = raw ? JSON.parse(raw) : null;
    if (typeof data !== 'object' || data === null) return {};
    const d = data as { v?: unknown; edits?: unknown };
    if (d.v !== VERSION || typeof d.edits !== 'object' || d.edits === null) {
      return {};
    }
    const out: Pending = {};
    for (const [key, e] of Object.entries(d.edits)) {
      const x = e as Partial<Entry> | null;
      if (typeof x?.from === 'string' && typeof x.to === 'string') {
        out[key] = { from: x.from, to: x.to };
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Split pending edits into those still valid against the current rows and the dropped keys. */
export function reconcileEdits(
  pending: Pending,
  rows: CopyString[],
): { kept: Pending; dropped: string[] } {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const kept: Pending = {};
  const dropped: string[] = [];
  for (const [key, e] of Object.entries(pending)) {
    const row = byKey.get(key);
    if (row && !row.readOnly && row.text === e.from && e.to !== e.from) {
      kept[key] = e;
    } else dropped.push(key);
  }
  return { kept, dropped };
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
 * persistence.
 */
export function createEditStore(
  storageKey: string,
  opts: { storage?: StorageLike | null; events?: StorageEvents | null } = {},
): EditStore {
  const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
  const events = opts.events === undefined ? defaultEvents() : opts.events;
  const subs = new Set<() => void>();
  let pending: Pending = {};
  let snap: Record<string, string> = {};
  let list: SubmittedEdit[] = [];

  const read = (): Pending => {
    try {
      return parseStored(storage ? storage.getItem(storageKey) : null);
    } catch {
      return {};
    }
  };
  const commit = (next: Pending, persist: boolean): void => {
    pending = next;
    snap = Object.fromEntries(Object.entries(next).map(([k, e]) => [k, e.to]));
    list = Object.entries(next).map(([key, e]) => ({ key, ...e }));
    if (persist && storage) {
      try {
        if (list.length === 0) storage.removeItem(storageKey);
        else
          storage.setItem(
            storageKey,
            JSON.stringify({ v: VERSION, edits: next }),
          );
      } catch {
        // Quota or private mode: keep working from memory.
      }
    }
    for (const fn of [...subs]) fn();
  };
  const onStorage = (e: { key: string | null }): void => {
    if (e.key === null || e.key === storageKey) commit(read(), false);
  };
  pending = read();
  commit(pending, false);

  return {
    get: () => snap,
    entries: () => list,
    set(key, to, from) {
      const next = { ...pending };
      if (to === from) delete next[key];
      else next[key] = { from, to };
      commit(next, true);
    },
    remove(key) {
      const next = { ...pending };
      delete next[key];
      commit(next, true);
    },
    clear: () => commit({}, true),
    reconcile(rows) {
      const { kept, dropped } = reconcileEdits(pending, rows);
      if (dropped.length > 0) commit(kept, true);
      return dropped;
    },
    subscribe(fn) {
      if (subs.size === 0) events?.addEventListener('storage', onStorage);
      subs.add(fn);
      return () => {
        subs.delete(fn);
        if (subs.size === 0) events?.removeEventListener('storage', onStorage);
      };
    },
    handleStorageEvent: onStorage,
  };
}
