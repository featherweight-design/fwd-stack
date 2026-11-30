import type { CopyString, SubmittedEdit } from './types.ts';

const HEADER = ['key', 'file', 'context', 'text', 'next'];

/** Header plus one line per row. `next` starts equal to `text`. */
export function toSheet(rows: CopyString[]): string[][] {
  return [
    HEADER,
    ...rows.map((r) => [r.key, r.file, r.context, r.text, r.text]),
  ];
}

/** Edits for rows whose `next` differs from the row's current text. */
export function fromSheet(
  grid: string[][],
  rows: Map<string, CopyString>,
): SubmittedEdit[] {
  const [head, ...body] = grid;
  if (!head || head.join('\n') !== HEADER.join('\n')) {
    throw new Error('sheet header does not match');
  }
  const edits: SubmittedEdit[] = [];
  for (const line of body) {
    const key = line[0] ?? '';
    const row = rows.get(key);
    if (!row) throw new Error(`unknown key: ${key}`);
    const next = line[4] ?? row.text;
    if (next !== row.text) edits.push({ key, from: row.text, to: next });
  }
  return edits;
}
