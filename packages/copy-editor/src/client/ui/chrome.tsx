import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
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
  /** Names the element that describes the dialog, by id. */
  describedBy?: string;
  /** Another sheet is on top: nothing in this one takes focus or clicks. */
  inert?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const scrim = useRef<HTMLDivElement>(null);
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
  const inert = props.inert === true;
  // A layout effect, so the sheet is live again before the one above it hands focus back.
  useLayoutEffect(() => {
    for (const el of [ref.current, scrim.current]) {
      if (inert) el?.setAttribute('inert', '');
      else el?.removeAttribute('inert');
    }
  }, [inert]);
  // While a sheet is open, the rest of the kit's chrome (bar, notice) is inert too, so focus has
  // nowhere to go but the sheets. Only what this sheet marked is lifted on close.
  useLayoutEffect(() => {
    const dialog = ref.current;
    const rootEl = dialog?.parentElement;
    if (!rootEl) return;
    const mine: Element[] = [];
    for (const el of rootEl.children) {
      if (
        el.classList.contains('ce-sheet') ||
        el.classList.contains('ce-scrim')
      )
        continue;
      if (el.hasAttribute('inert')) continue;
      el.setAttribute('inert', '');
      mine.push(el);
    }
    return () => {
      for (const el of mine) el.removeAttribute('inert');
    };
  }, []);
  useEffect(() => {
    const opener = document.activeElement;
    const first = ref.current?.querySelector<HTMLElement>('[data-autofocus]');
    (first ?? ref.current)?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
      else {
        // The opener is gone (a removed edit): land on the sheet still open, if any.
        const open = document.querySelectorAll<HTMLElement>(
          '[data-copy-editor-exempt] [role="dialog"]:not([inert])',
        );
        open[open.length - 1]?.focus();
      }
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
    // Shift+Tab from the dialog itself (where focus lands when nothing else takes it) wraps too.
    if (
      e.shiftKey &&
      (document.activeElement === first ||
        document.activeElement === ref.current)
    ) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  return (
    <>
      <div
        ref={scrim}
        className="ce-scrim"
        aria-hidden="true"
        onClick={props.onDismiss}
      />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={props.label}
        aria-describedby={props.describedBy}
        tabIndex={-1}
        className={`ce-sheet${anchor ? ' ce-sheet--anchored' : ''} ${props.className ?? ''}`}
        style={pos}
        onKeyDown={onKeyDown}
      >
        {props.children}
      </div>
    </>
  );
}
