import { EXEMPT_ATTR } from '../dom.ts';

/** The slice of an element the guard needs, so it can be tested without a DOM. */
export type InertNode = {
  tagName: string;
  isConnected: boolean;
  children: ArrayLike<InertNode>;
  hasAttribute(name: string): boolean;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
};

/** Whether the subtree holds an exempt node. `memo` makes one pass visit each element once. */
const containsExempt = (
  el: InertNode,
  memo: Map<InertNode, boolean>,
): boolean => {
  const known = memo.get(el);
  if (known !== undefined) return known;
  let found = el.hasAttribute(EXEMPT_ATTR);
  for (let i = 0; !found && i < el.children.length; i++) {
    found = containsExempt(el.children[i]!, memo);
  }
  memo.set(el, found);
  return found;
};

export type InertGuard = {
  /** Mark what is not marked yet. Safe to call as often as the page changes. */
  apply(): void;
  /** Lift only the marks this guard set. */
  release(): void;
};

/**
 * Keep the page inert except exempt subtrees. A branch that contains an exempt node is walked into
 * rather than marked, so the exempt node stays live. An element the host already made inert is left
 * alone and stays the host's. Text sitting directly in a walked-into branch cannot be made inert
 * (inert is an element attribute); it is not interactive, and the overlay's capture-phase click
 * handler stops a press from reaching the page.
 */
export function createInertGuard(root: InertNode): InertGuard {
  const marked = new Set<InertNode>();
  const walk = (el: InertNode, memo: Map<InertNode, boolean>): void => {
    if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') return;
    if (el.hasAttribute(EXEMPT_ATTR) || marked.has(el)) return;
    if (el.hasAttribute('inert')) return;
    if (containsExempt(el, memo)) {
      for (let i = 0; i < el.children.length; i++) walk(el.children[i]!, memo);
      return;
    }
    el.setAttribute('inert', '');
    marked.add(el);
  };
  return {
    apply() {
      for (const el of marked) if (!el.isConnected) marked.delete(el);
      const memo = new Map<InertNode, boolean>();
      for (let i = 0; i < root.children.length; i++) {
        walk(root.children[i]!, memo);
      }
    },
    release() {
      for (const el of marked) el.removeAttribute('inert');
      marked.clear();
    },
  };
}
