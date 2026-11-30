import type { CopyString } from '../core/types.ts';

export type Match = { row: CopyString; values: Record<string, string> };

const FILL = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Anchored pattern for a row whose text has literal `{name}` placeholders. */
function compile(row: CopyString): { re: RegExp; names: string[] } | null {
  if (row.fills.length === 0) return null;
  const names: string[] = [];
  let src = '';
  let last = 0;
  for (const m of row.text.matchAll(FILL)) {
    src += `${escape(row.text.slice(last, m.index))}([\\s\\S]+?)`;
    names.push(m[1]!);
    last = m.index + m[0].length;
  }
  if (names.length === 0) return null;
  return { re: new RegExp(`^${src}${escape(row.text.slice(last))}$`), names };
}

/**
 * Index rows once, then match many DOM strings. Exact text wins over fill-aware. Two rows with the
 * same exact text, or two fill-aware candidates, are ambiguous and match nothing.
 */
export function createMatcher(
  rows: CopyString[],
): (dom: string) => Match | null {
  const exact = new Map<string, CopyString[]>();
  for (const row of rows) {
    const list = exact.get(row.text);
    if (list) list.push(row);
    else exact.set(row.text, [row]);
  }
  const filled = rows.flatMap((row) => {
    const c = compile(row);
    return c ? [{ row, ...c }] : [];
  });
  return (dom) => {
    const hit = exact.get(dom);
    if (hit) return hit.length === 1 ? { row: hit[0]!, values: {} } : null;
    const found: Match[] = [];
    for (const { row, re, names } of filled) {
      const m = re.exec(dom);
      if (!m) continue;
      const values: Record<string, string> = {};
      let consistent = true;
      names.forEach((name, i) => {
        const v = m[i + 1]!;
        if (name in values && values[name] !== v) consistent = false;
        values[name] = v;
      });
      if (consistent) found.push({ row, values });
    }
    return found.length === 1 ? found[0]! : null;
  };
}

export function matchText(dom: string, rows: CopyString[]): CopyString | null {
  return createMatcher(rows)(dom)?.row ?? null;
}

export function matchWithValues(dom: string, rows: CopyString[]): Match | null {
  return createMatcher(rows)(dom);
}
