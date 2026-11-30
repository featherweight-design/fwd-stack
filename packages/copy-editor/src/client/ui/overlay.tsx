import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
} from 'react';
import type { CopyString, SubmittedEdit } from '../../core/types.ts';
import type { ApiClient } from '../api.ts';
import { EXEMPT_ATTR } from '../dom.ts';
import { fillTemplate } from '../fill.ts';
import type { useSubmit } from '../hooks.ts';
import { scanDom, type ScannedNode } from '../scan.ts';
import type { EditStore } from '../store.ts';
import type { CopyEditorStrings } from '../strings.ts';
import { Editor } from './editor.tsx';
import { createInertGuard } from './inert.ts';
import {
  controlName,
  hitTest,
  isTouchPress,
  walk,
  type Box,
  type UiAction,
  type UiState,
} from './logic.ts';
import { Tray } from './tray.tsx';
import { WaitingNotice } from './waiting-notice.tsx';

export type OverlayProps = {
  strings: CopyEditorStrings;
  client: ApiClient;
  store: EditStore;
  rows: CopyString[];
  edits: readonly SubmittedEdit[];
  ui: UiState;
  dispatch: Dispatch<UiAction>;
  submit: ReturnType<typeof useSubmit>;
};

type Placed = { id: number; row: CopyString; box: Box };

const inExempt = (t: EventTarget | Node | null): boolean => {
  const el =
    t instanceof Element ? t : t instanceof Node ? t.parentElement : null;
  return el?.closest(`[${EXEMPT_ATTR}]`) != null;
};

function rectOf(n: ScannedNode): DOMRect {
  if (n.kind === 'attr')
    return (n.node as unknown as Element).getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(n.node as unknown as Node);
  return range.getBoundingClientRect();
}

/** The lazy chunk: outlines, the bar, the editor, the tray and the waiting notice. */
export default function Overlay(props: OverlayProps) {
  const { strings, store, rows, edits, ui, dispatch, submit } = props;
  const [placed, setPlaced] = useState<Placed[]>([]);
  // Announced to assistive tech on keyboard and tap targeting only, never on mouse hover.
  const [said, setSaid] = useState('');
  const entries = useRef<ScannedNode[]>([]);
  const placedRef = useRef<Placed[]>([]);
  const uiRef = useRef(ui);
  uiRef.current = ui;
  const frame = useRef(0);

  const measure = useCallback(() => {
    frame.current = 0;
    const next: Placed[] = [];
    entries.current.forEach((n, id) => {
      const r = rectOf(n);
      const inView =
        r.width > 0 &&
        r.height > 0 &&
        r.bottom > 0 &&
        r.top < window.innerHeight &&
        r.right > 0 &&
        r.left < window.innerWidth;
      if (inView)
        next.push({
          id,
          row: n.row,
          box: { x: r.left, y: r.top, w: r.width, h: r.height },
        });
    });
    const prev = placedRef.current;
    const same =
      prev.length === next.length &&
      prev.every((p, i) => {
        const n = next[i]!;
        return (
          p.id === n.id &&
          p.row === n.row &&
          p.box.x === n.box.x &&
          p.box.y === n.box.y &&
          p.box.w === n.box.w &&
          p.box.h === n.box.h
        );
      });
    if (same) return;
    placedRef.current = next;
    setPlaced(next);
  }, []);

  // While the mode is on: scan, outline, and keep the page inert except exempt nodes.
  useEffect(() => {
    if (!ui.on) return;
    const guard = createInertGuard(document.body);
    guard.apply();
    let timer = 0;
    const rescan = () => {
      entries.current = scanDom(document.body, rows);
      measure();
    };
    rescan();
    // Changes inside the kit's own UI never rescan. A burst of page changes rescans once, after it
    // goes quiet or after a second at most, so a busy page cannot starve it.
    let first = 0;
    const flush = () => {
      window.clearTimeout(timer);
      first = 0;
      guard.apply();
      rescan();
    };
    const watch = new MutationObserver((records) => {
      if (records.every((r) => inExempt(r.target))) return;
      window.clearTimeout(timer);
      const now = Date.now();
      if (first === 0) first = now;
      timer = window.setTimeout(flush, now - first >= 1000 ? 0 : 150);
    });
    watch.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    const schedule = (e?: Event) => {
      // The kit's own scrolling (tray list, textarea) moves nothing on the page.
      if (e && inExempt(e.target)) return;
      if (!frame.current) frame.current = requestAnimationFrame(measure);
    };
    window.addEventListener('scroll', schedule, {
      capture: true,
      passive: true,
    });
    window.addEventListener('resize', schedule);
    return () => {
      watch.disconnect();
      window.clearTimeout(timer);
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      cancelAnimationFrame(frame.current);
      frame.current = 0;
      guard.release();
      entries.current = [];
      placedRef.current = [];
      setPlaced([]);
      setSaid('');
    };
  }, [ui.on, rows, measure]);

  // The mode's grip on the page. A click targets text instead of following links; a mouse click
  // opens at once, a touch needs a second tap on the same line.
  useEffect(() => {
    if (!ui.on) return;
    const busy = () => uiRef.current.editing !== null;
    let pointerType: string | undefined;
    const coarse = window.matchMedia('(pointer: coarse)').matches;
    const onPointer = (e: PointerEvent) => {
      pointerType = e.pointerType;
    };
    const onClick = (e: MouseEvent) => {
      if (inExempt(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      if (busy()) return;
      const touch = isTouchPress(pointerType, coarse);
      const hit = hitTest(placedRef.current, e.clientX, e.clientY);
      if (!hit) return dispatch({ type: 'target', id: null, touch });
      if (!touch || uiRef.current.target === hit.id) {
        dispatch({ type: 'target', id: hit.id, touch });
        dispatch({ type: 'open', key: hit.row.key, id: hit.id });
      } else {
        dispatch({ type: 'target', id: hit.id, touch });
        setSaid(hit.row.key);
      }
    };
    const onMove = (e: PointerEvent) => {
      onPointer(e);
      if (e.pointerType === 'touch' || busy() || inExempt(e.target)) return;
      const hit = hitTest(placedRef.current, e.clientX, e.clientY);
      dispatch({ type: 'target', id: hit ? hit.id : null, touch: false });
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        return dispatch({ type: 'escape' });
      }
      const s = uiRef.current;
      if (s.editing || s.tray) return;
      if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        const id = walk(
          placedRef.current,
          s.target,
          e.key === 'ArrowDown' ? 1 : -1,
        );
        setSaid(placedRef.current.find((p) => p.id === id)?.row.key ?? '');
        return dispatch({ type: 'target', id, touch: false });
      }
      const interactive =
        e.target instanceof Element &&
        e.target.closest('button, a, input, textarea, select');
      if (e.key === 'Enter' && s.target !== null && !interactive) {
        const hit = placedRef.current.find((p) => p.id === s.target);
        if (hit) {
          e.preventDefault();
          dispatch({ type: 'open', key: hit.row.key, id: hit.id });
        }
      }
    };
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [ui.on, dispatch]);

  // A sent submit hands over to the waiting notice.
  const phase = submit.state.phase;
  useEffect(() => {
    if (phase === 'submitted') dispatch({ type: 'tray', open: false });
  }, [phase, dispatch]);

  const editedKeys = useMemo(() => new Set(edits.map((e) => e.key)), [edits]);
  const target = placed.find((p) => p.id === ui.target) ?? null;
  const rowOf = (key: string) => rows.find((r) => r.key === key);
  const editingRow = ui.editing ? rowOf(ui.editing.key) : undefined;
  const editingBox =
    ui.editing && ui.editing.id !== null
      ? placed.find((p) => p.id === ui.editing?.id)?.box
      : undefined;
  const onDirty = useCallback(
    (dirty: boolean) => dispatch({ type: 'dirty', dirty }),
    [dispatch],
  );
  const err = submit.state.phase === 'error' ? submit.state.error : null;
  const count = String(edits.length);
  const persistence = store.persistence();

  return (
    <>
      {ui.on && (
        <>
          <div className="ce-layer" aria-hidden="true">
            {placed.map((p) => {
              const cls =
                p.id === ui.target
                  ? ' ce-ol--target'
                  : p.row.readOnly
                    ? ' ce-ol--ro'
                    : editedKeys.has(p.row.key)
                      ? ' ce-ol--edited'
                      : '';
              return (
                <div
                  key={p.id}
                  className={`ce-ol${cls}`}
                  data-copy-outline={p.row.readOnly ? 'read-only' : 'editable'}
                  style={{
                    left: p.box.x,
                    top: p.box.y,
                    width: p.box.w,
                    height: p.box.h,
                  }}
                />
              );
            })}
            {target && (
              <div
                className="ce-tag"
                style={{
                  left: Math.max(
                    8,
                    Math.min(target.box.x, window.innerWidth - 220),
                  ),
                  top:
                    target.box.y + target.box.h + 36 > window.innerHeight
                      ? Math.max(8, target.box.y - 30)
                      : target.box.y + target.box.h + 8,
                }}
              >
                {target.row.key}
              </div>
            )}
          </div>
          <div
            className="ce-bar"
            role="region"
            aria-label={controlName(strings, 'bar')}
            data-copy-editor-bar=""
          >
            <span className="ce-title">{strings.editing}</span>
            <span className="ce-bar__hint">
              {persistence !== 'saved'
                ? strings.unsaved
                : target
                  ? target.row.key
                  : strings.hint}
            </span>
            <span className="ce-sr" role="status" aria-live="polite">
              {said}
            </span>
            <button
              type="button"
              className="ce-btn ce-btn--text"
              aria-haspopup="dialog"
              aria-expanded={ui.tray}
              onClick={() => dispatch({ type: 'tray', open: true })}
              data-copy-editor-tray-button=""
            >
              {fillTemplate(strings.trayTitle, { n: count })}
            </button>
            <button
              type="button"
              className="ce-btn ce-btn--primary"
              onClick={() => dispatch({ type: 'stop' })}
            >
              {controlName(strings, 'done')}
            </button>
          </div>
        </>
      )}
      {ui.on && ui.tray && (
        <Tray
          strings={strings}
          edits={edits}
          rows={rows}
          state={submit.state}
          persistence={persistence}
          onSubmit={(allow) => void submit.submit(allow).catch(() => false)}
          onEdit={(key) => dispatch({ type: 'open', key, id: null })}
          onRemove={(key) => store.remove(key)}
          onClear={() => store.clear()}
          onClose={() => dispatch({ type: 'tray', open: false })}
          inert={ui.editing !== null}
        />
      )}
      {ui.on && editingRow && (
        <Editor
          key={editingRow.key}
          strings={strings}
          row={editingRow}
          pending={store.get()[editingRow.key]}
          box={editingBox}
          confirm={ui.editing?.confirm ?? false}
          persistence={persistence}
          onDirty={onDirty}
          onRequestClose={() => dispatch({ type: 'requestClose' })}
          onKeep={() => dispatch({ type: 'keep' })}
          reasons={
            err?.kind === 'rejected' && err.key === editingRow.key
              ? (err.reasons ?? [])
              : []
          }
          onSave={(to) => {
            store.set(editingRow.key, to, editingRow.text);
            dispatch({ type: 'closeEditor' });
          }}
          onRemove={() => {
            store.remove(editingRow.key);
            dispatch({ type: 'closeEditor' });
          }}
          onClose={() => dispatch({ type: 'closeEditor' })}
        />
      )}
      {submit.state.phase === 'submitted' && (
        <WaitingNotice
          strings={strings}
          client={props.client}
          branch={submit.state.branch}
          onClose={submit.reset}
        />
      )}
    </>
  );
}
