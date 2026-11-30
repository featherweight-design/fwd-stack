import type { CopyString } from '../core/types.ts';
import { ELEMENT_NODE, isExempt, TEXT_NODE, type NodeLike } from './dom.ts';
import { createMatcher } from './match.ts';

export type ScannedNode =
  | {
      kind: 'text';
      node: NodeLike;
      row: CopyString;
      values: Record<string, string>;
    }
  | {
      kind: 'attr';
      node: NodeLike;
      attr: string;
      row: CopyString;
      values: Record<string, string>;
    };

export const DEFAULT_ATTRS: readonly string[] = [
  'placeholder',
  'title',
  'alt',
  'aria-label',
];

const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA']);

/** Find text nodes and attributes whose value is a known row. Exempt subtrees are skipped whole. */
export function scanDom(
  root: NodeLike,
  rows: CopyString[],
  opts: { attrs?: readonly string[] } = {},
): ScannedNode[] {
  const match = createMatcher(rows);
  const attrs = opts.attrs ?? DEFAULT_ATTRS;
  const out: ScannedNode[] = [];
  const visit = (node: NodeLike): void => {
    if (node.nodeType === TEXT_NODE) {
      const raw = node.nodeValue ?? '';
      const hit = match(raw) ?? (raw.trim() ? match(raw.trim()) : null);
      if (hit) out.push({ kind: 'text', node, ...hit });
      return;
    }
    if (node.nodeType !== ELEMENT_NODE) return;
    if (isExempt(node) || SKIP.has((node.nodeName ?? '').toUpperCase())) return;
    for (const attr of attrs) {
      const v = node.getAttribute?.(attr);
      const hit = v ? match(v) : null;
      if (hit) out.push({ kind: 'attr', node, attr, ...hit });
    }
    for (let i = 0; i < node.childNodes.length; i++) visit(node.childNodes[i]!);
  };
  visit(root);
  return out;
}
