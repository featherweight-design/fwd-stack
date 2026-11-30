import type { CopyString } from '../core/types.ts';

export type Matcher = (dom: string) => Match | null;
export type Match = { row: CopyString; values: Record<string, string> };

const FILL = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

type Filled = { row: CopyString; lits: string[]; names: string[] };

/** Literal pieces and placeholder names of a row: lits has one more entry than names. */
function compile(row: CopyString): Filled | null {
  if (row.fills.length === 0) return null;
  const lits: string[] = [];
  const names: string[] = [];
  let last = 0;
  for (const m of row.text.matchAll(FILL)) {
    lits.push(row.text.slice(last, m.index));
    names.push(m[1]!);
    last = m.index + m[0].length;
  }
  if (names.length === 0) return null;
  lits.push(row.text.slice(last));
  // Only placeholders: it would match every string, so it matches by exact text only.
  if (lits.every((l) => l === '')) return null;
  return { row, lits, names };
}

/**
 * Glob-style match: each placeholder takes at least one character and the literals between them are
 * placed leftmost. That is linear in the input, with no regex backtracking, so a long near-match
 * string cannot stall the page.
 */
function fillValues(
  dom: string,
  { lits, names }: Filled,
): Record<string, string> | null {
  const first = lits[0]!;
  const last = lits[lits.length - 1]!;
  if (!dom.startsWith(first) || !dom.endsWith(last)) return null;
  const values = Object.create(null) as Record<string, string>;
  const put = (name: string, v: string): boolean => {
    if (Object.hasOwn(values, name) && values[name] !== v) return false;
    values[name] = v;
    return true;
  };
  let pos = first.length;
  for (let i = 1; i < names.length; i++) {
    const lit = lits[i]!;
    const at = dom.indexOf(lit, pos + 1);
    if (at < 0 || !put(names[i - 1]!, dom.slice(pos, at))) return null;
    pos = at + lit.length;
  }
  const end = dom.length - last.length;
  if (end < pos + 1 || !put(names[names.length - 1]!, dom.slice(pos, end))) {
    return null;
  }
  return values;
}

/**
 * Index rows once, then match many DOM strings. Exact text wins over fill-aware. Two rows with the
 * same exact text, or two fill-aware candidates, are ambiguous and match nothing.
 */
export function createMatcher(rows: CopyString[]): Matcher {
  const exact = new Map<string, CopyString[]>();
  for (const row of rows) {
    const list = exact.get(row.text);
    if (list) list.push(row);
    else exact.set(row.text, [row]);
  }
  // A candidate must start with its first literal or end with its last, so index on those
  // characters and test only the rows a string can match.
  const byStart = new Map<string, Filled[]>();
  const byEnd = new Map<string, Filled[]>();
  const rest: Filled[] = [];
  const add = (m: Map<string, Filled[]>, ch: string, f: Filled): void => {
    const list = m.get(ch);
    if (list) list.push(f);
    else m.set(ch, [f]);
  };
  for (const row of rows) {
    const f = compile(row);
    if (!f) continue;
    const head = f.lits[0]!;
    const tail = f.lits[f.lits.length - 1]!;
    if (head) add(byStart, head[0]!, f);
    else if (tail) add(byEnd, tail[tail.length - 1]!, f);
    else rest.push(f);
  }
  return (dom) => {
    const hit = exact.get(dom);
    if (hit)
      return hit.length === 1
        ? {
            row: hit[0]!,
            values: Object.create(null) as Record<string, string>,
          }
        : null;
    const found: Match[] = [];
    const candidates = [
      ...(byStart.get(dom[0] ?? '') ?? []),
      ...(byEnd.get(dom[dom.length - 1] ?? '') ?? []),
      ...rest,
    ];
    for (const f of candidates) {
      const values = fillValues(dom, f);
      if (values) found.push({ row: f.row, values });
    }
    return found.length === 1 ? found[0]! : null;
  };
}

/** The unindexed reference the indexed matcher must agree with. Exported for tests. */
export function matchNaive(dom: string, rows: CopyString[]): Match | null {
  const exactHits = rows.filter((r) => r.text === dom);
  if (exactHits.length > 0) {
    return exactHits.length === 1
      ? {
          row: exactHits[0]!,
          values: Object.create(null) as Record<string, string>,
        }
      : null;
  }
  const found: Match[] = [];
  for (const row of rows) {
    const f = compile(row);
    const values = f && fillValues(dom, f);
    if (f && values) found.push({ row, values });
  }
  return found.length === 1 ? found[0]! : null;
}

const cache = new WeakMap<CopyString[], Matcher>();
let last: { key: string; matcher: Matcher } | null = null;

/**
 * One matcher per rows array, and the latest one is also reused for an equal copy of the rows
 * (such as a re-fetch that returned the same copy), so the index is not rebuilt per call.
 */
export function matcherFor(rows: CopyString[]): Matcher {
  let m = cache.get(rows);
  if (m) return m;
  const key = JSON.stringify(rows);
  if (last?.key === key) m = last.matcher;
  else {
    m = createMatcher(rows);
    last = { key, matcher: m };
  }
  cache.set(rows, m);
  return m;
}

export function matchText(dom: string, rows: CopyString[]): CopyString | null {
  return matcherFor(rows)(dom)?.row ?? null;
}

export function matchWithValues(dom: string, rows: CopyString[]): Match | null {
  return matcherFor(rows)(dom);
}
