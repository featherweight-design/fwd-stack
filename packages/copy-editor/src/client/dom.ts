/** The slice of a DOM node the engine reads. Real nodes satisfy it; tests use plain objects. */
export type NodeLike = {
  nodeType: number;
  nodeValue: string | null;
  childNodes: ArrayLike<NodeLike>;
  nodeName?: string;
  getAttribute?(name: string): string | null;
  hasAttribute?(name: string): boolean;
};

export const ELEMENT_NODE = 1;
export const TEXT_NODE = 3;

/** Hosts put this attribute on their own chrome so the editor ignores it and never marks it inert. */
export const EXEMPT_ATTR = 'data-copy-editor-exempt';

export function isExempt(node: NodeLike): boolean {
  return node.nodeType === ELEMENT_NODE && !!node.hasAttribute?.(EXEMPT_ATTR);
}
