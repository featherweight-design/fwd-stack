import type { CopyString, SubmittedEdit } from './types.ts';

const HEADER = ['key', 'file', 'context', 'text', 'next'];

/** Header plus one line per row. `next` starts equal to `text`. */
export function toSheet(rows: CopyString[]): string[][] {
  return [
    HEADER,
    ...rows.map((r) => [r.key, r.file, r.context, r.text, r.text]),
  ];
}

/**
 * Edits for rows whose `next` differs from the sheet's own `text` column. `from` comes from that
 * column, so a stale sheet fails `checkEdits` with 409.
 */
export function fromSheet(
  grid: string[][],
  rows: Map<string, CopyString>,
): SubmittedEdit[] {
  const [head, ...body] = grid;
  if (!head || head.join('\n') !== HEADER.join('\n')) {
    throw new Error('sheet header does not match');
  }
  const edits: SubmittedEdit[] = [];
  const seen = new Set<string>();
  for (const line of body) {
    const key = line[0] ?? '';
    if (!rows.has(key)) throw new Error(`unknown key: ${key}`);
    if (seen.has(key)) throw new Error(`duplicate key: ${key}`);
    seen.add(key);
    const from = line[3] ?? '';
    const next = line[4] ?? from;
    if (next !== from) edits.push({ key, from, to: next });
  }
  return edits;
}
