import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { EXEMPT_ATTR } from '../dom.ts';
import type { Box } from './logic.ts';

export function CloseIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

export function CloseButton(props: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      className="ce-btn ce-btn--text"
      aria-label={props.label}
      onClick={props.onClick}
    >
      <CloseIcon />
    </button>
  );
}

const FOCUSABLE =
  'button:not([disabled]), a[href], textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * A modal sheet: a bottom sheet on a phone, a popover on desktop (the CSS decides). Focus moves in
 * on open, Tab stays inside, and focus goes back to the opener on close. Escape is handled once, by
 * the overlay's document listener, so it works wherever focus is.
 */
export function Sheet(props: {
  label: string;
  onDismiss: () => void;
  className?: string;
  /** Desktop popover anchor: the line on the page. Ignored by the phone layout. */
  anchor?: Box | undefined;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<CSSProperties>({});
  const { anchor } = props;
  useLayoutEffect(() => {
    if (!anchor) return;
    const h = ref.current?.offsetHeight ?? 0;
    const below = anchor.y + anchor.h + 12;
    const top =
      below + h > window.innerHeight - 8
        ? Math.max(8, anchor.y - 12 - h)
        : below;
    const left = Math.max(8, Math.min(anchor.x, window.innerWidth - 8 - 420));
    setPos({
      '--ce-top': `${top}px`,
      '--ce-left': `${left}px`,
    } as CSSProperties);
  }, [anchor]);
  useEffect(() => {
    const opener = document.activeElement;
    const first = ref.current?.querySelector<HTMLElement>('[data-autofocus]');
    (first ?? ref.current)?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Tab') return;
    const items = [
      ...(ref.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []),
    ];
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) return;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  return (
    <>
      <div className="ce-scrim" aria-hidden="true" onClick={props.onDismiss} />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={props.label}
        tabIndex={-1}
        className={`ce-sheet ${props.className ?? ''}`}
        style={pos}
        onKeyDown={onKeyDown}
      >
        {props.children}
      </div>
    </>
  );
}

const isExemptOrInside = (el: Element): boolean =>
  el.closest(`[${EXEMPT_ATTR}]`) !== null;

/**
 * Mark everything outside the exempt subtrees inert. A branch that contains an exempt node is
 * walked into rather than marked, so the exempt node stays live. Returns the restore function.
 * Safe to call again: it marks only what is not marked yet.
 */
export function inertOutsideExempt(
  root: HTMLElement = document.body,
): () => void {
  const marked: Element[] = [];
  const walk = (el: Element): void => {
    if (isExemptOrInside(el) || el.hasAttribute('inert')) return;
    if (el.querySelector(`[${EXEMPT_ATTR}]`)) {
      for (const child of [...el.children]) walk(child);
      return;
    }
    el.setAttribute('inert', '');
    marked.push(el);
  };
  for (const child of [...root.children]) {
    if (child.tagName === 'SCRIPT' || child.tagName === 'STYLE') continue;
    walk(child);
  }
  return () => {
    for (const el of marked) el.removeAttribute('inert');
  };
}
