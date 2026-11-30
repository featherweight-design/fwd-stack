import type { CopyString } from '../core/types.ts';
import { ELEMENT_NODE, isExempt, TEXT_NODE, type NodeLike } from './dom.ts';
import { matcherFor, type Matcher } from './match.ts';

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

/** Elements whose text children are code or user input. Their attributes are still scanned. */
const SKIP_TEXT = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'TEXTAREA',
]);

/** Find text nodes and attributes whose value is a known row. Exempt subtrees are skipped whole. */
export function scanDom(
  root: NodeLike,
  rows: CopyString[],
  opts: { attrs?: readonly string[]; matcher?: Matcher } = {},
): ScannedNode[] {
  const match = opts.matcher ?? matcherFor(rows);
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
    if (isExempt(node)) return;
    for (const attr of attrs) {
      const v = node.getAttribute?.(attr);
      const hit = v ? match(v) : null;
      if (hit) out.push({ kind: 'attr', node, attr, ...hit });
    }
    if (SKIP_TEXT.has((node.nodeName ?? '').toUpperCase())) return;
    for (let i = 0; i < node.childNodes.length; i++) visit(node.childNodes[i]!);
  };
  visit(root);
  return out;
}
