/**
 * Touch-Gesten ohne Bibliothek: Wischen über Listenzeilen, Wischen zum Blättern
 * bzw. Zurückgehen, langes Drücken und Ziehen zum Aktualisieren.
 *
 * Bewusst über Touch- statt Pointer-Ereignisse: Pointer-Ereignisse bricht der
 * Browser mit `pointercancel` ab, sobald er selbst scrollt – Touch-Ereignisse
 * laufen weiter, und wir entscheiden am Ende, ob es eine Wischgeste war.
 *
 * Mail-Inhalte stecken in einem iframe; dessen Touch-Ereignisse erreichen das
 * App-Dokument nicht. MailFrame reicht sie deshalb als `k-frame-touch` weiter
 * (siehe {@link forwardFrameTouches}).
 */
import { useEffect, useRef, type ReactNode, type RefObject, type TouchEvent as ReactTouchEvent } from 'react';

/** Mindestweg für eine Wischgeste (px) */
const SWIPE_MIN = 70;
/** Breite der Randzone für „vom Rand wischen“ (px) */
const EDGE = 28;

export const FRAME_TOUCH_EVENT = 'k-frame-touch';

export interface FrameTouchDetail {
  phase: 'start' | 'move' | 'end';
  /** Koordinaten im App-Fenster (bereits um die iframe-Position verschoben) */
  x: number;
  y: number;
  /** Inhalt des iframes ist selbst waagerecht scrollbar → nicht als Wischgeste werten */
  scrollable: boolean;
}

/** Touch-Ereignisse eines (same-origin) iframes als `k-frame-touch` am iframe-Element melden */
export function forwardFrameTouches(iframe: HTMLIFrameElement, doc: Document): () => void {
  const send = (phase: FrameTouchDetail['phase'], e: TouchEvent) => {
    const t = e.changedTouches[0];
    if (!t || e.touches.length > 1) return;
    const r = iframe.getBoundingClientRect();
    const root = doc.documentElement;
    const detail: FrameTouchDetail = {
      phase,
      x: r.left + t.clientX,
      y: r.top + t.clientY,
      scrollable: root.scrollWidth > root.clientWidth + 2,
    };
    iframe.dispatchEvent(new CustomEvent(FRAME_TOUCH_EVENT, { bubbles: true, detail }));
  };
  const start = (e: TouchEvent) => send('start', e);
  const move = (e: TouchEvent) => send('move', e);
  const end = (e: TouchEvent) => send('end', e);
  const opts = { passive: true } as const;
  doc.addEventListener('touchstart', start, opts);
  doc.addEventListener('touchmove', move, opts);
  doc.addEventListener('touchend', end, opts);
  doc.addEventListener('touchcancel', end, opts);
  return () => {
    doc.removeEventListener('touchstart', start);
    doc.removeEventListener('touchmove', move);
    doc.removeEventListener('touchend', end);
    doc.removeEventListener('touchcancel', end);
  };
}

/** Liegt das Element in einem waagerecht scrollbaren Bereich (Tabelle, Code, Bildergalerie)? */
function inHorizontalScroller(el: Element | null, stop: Element): boolean {
  for (let n = el; n && n !== stop; n = n.parentElement) {
    if (n.scrollWidth > n.clientWidth + 2) {
      const ox = getComputedStyle(n).overflowX;
      if (ox === 'auto' || ox === 'scroll') return true;
    }
  }
  return false;
}

/** Wurde gerade Text markiert? Dann ist die Bewegung keine Wischgeste. */
function hasSelection(): boolean {
  const sel = window.getSelection();
  return !!sel && !sel.isCollapsed;
}

export function isStandalone(): boolean {
  return (
    typeof window !== 'undefined' &&
    (window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true)
  );
}

/**
 * Waagerechtes Wischen über einem Bereich (z. B. Leseansicht).
 * - `onSwipeLeft` / `onSwipeRight`: Wischen irgendwo im Bereich
 * - `onEdgeBack`: vom linken Rand nach rechts – nur in der installierten App (PWA),
 *   im Browser übernimmt das die Zurück-Geste des Systems.
 */
export function useSwipeNav(
  ref: RefObject<HTMLElement | null>,
  handlers: { onSwipeLeft?: () => void; onSwipeRight?: () => void; onEdgeBack?: () => void },
  enabled = true,
) {
  const h = useRef(handlers);
  h.current = handlers;
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    let s: { x: number; y: number; t: number; edge: boolean; ignore: boolean } | null = null;
    let last = { x: 0, y: 0 };

    const begin = (x: number, y: number, ignore: boolean) => {
      // Randzonen gehören im Browser der System-Zurück-Geste
      const edge = x < EDGE;
      const rightEdge = x > window.innerWidth - EDGE;
      s = { x, y, t: Date.now(), edge, ignore: ignore || rightEdge || (edge && !isStandalone()) };
      last = { x, y };
    };
    const finish = () => {
      const st = s;
      s = null;
      if (!st || st.ignore || hasSelection()) return;
      const dx = last.x - st.x;
      const dy = last.y - st.y;
      if (Date.now() - st.t > 800 || Math.abs(dx) < SWIPE_MIN || Math.abs(dx) < Math.abs(dy) * 2) return;
      if (st.edge && dx > 0 && h.current.onEdgeBack) h.current.onEdgeBack();
      else if (dx < 0) h.current.onSwipeLeft?.();
      else h.current.onSwipeRight?.();
    };

    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        s = null;
        return;
      }
      const t = e.touches[0]!;
      begin(t.clientX, t.clientY, inHorizontalScroller(e.target as Element, el));
    };
    const onMove = (e: TouchEvent) => {
      if (e.touches.length !== 1) s = null;
      const t = e.touches[0];
      if (t) last = { x: t.clientX, y: t.clientY };
    };
    const onFrame = (e: Event) => {
      const d = (e as CustomEvent<FrameTouchDetail>).detail;
      if (d.phase === 'start') begin(d.x, d.y, d.scrollable);
      else {
        last = { x: d.x, y: d.y };
        if (d.phase === 'end') finish();
      }
    };
    const onCancel = () => (s = null);
    const opts = { passive: true } as const;
    el.addEventListener('touchstart', onStart, opts);
    el.addEventListener('touchmove', onMove, opts);
    el.addEventListener('touchend', finish, opts);
    el.addEventListener('touchcancel', onCancel, opts);
    el.addEventListener(FRAME_TOUCH_EVENT, onFrame);
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', finish);
      el.removeEventListener('touchcancel', onCancel);
      el.removeEventListener(FRAME_TOUCH_EVENT, onFrame);
    };
  }, [ref, enabled]);
}

export interface SwipeRowAction {
  /** Hintergrundfarbe (CSS) */
  color: string;
  icon: ReactNode;
  label: string;
  run: () => void;
  /** Zeile gleitet nach dem Auslösen hinaus (Archivieren/Löschen) statt zurückzuschnappen */
  removes?: boolean;
}

/**
 * Wischen über eine Listenzeile mit sichtbarer Aktion dahinter, dazu langes Drücken.
 * Gibt Touch-Handler für die Zeile, den Ref auf den verschiebbaren Inhalt und
 * die momentan sichtbare Seite zurück.
 */
export function useSwipeRow({
  left,
  right,
  onLongPress,
  onReveal,
}: {
  /** Aktion beim Wischen nach links (liegt rechts) */
  left?: SwipeRowAction;
  /** Aktion beim Wischen nach rechts (liegt links) */
  right?: SwipeRowAction;
  onLongPress?: () => void;
  /** Welche Seite gerade aufgedeckt wird (für die Darstellung dahinter) */
  onReveal: (side: 'left' | 'right' | null, armed: boolean) => void;
}) {
  const content = useRef<HTMLDivElement>(null);
  const st = useRef<{
    x: number;
    y: number;
    axis: 'x' | 'y' | null;
    dx: number;
    timer: ReturnType<typeof setTimeout> | null;
    armed: boolean;
  } | null>(null);
  /** Nach einer Geste den folgenden Klick verschlucken */
  const suppressClick = useRef(false);
  const cfg = useRef({ left, right, onLongPress, onReveal });
  cfg.current = { left, right, onLongPress, onReveal };

  const setX = (x: number, animate: boolean) => {
    const el = content.current;
    if (!el) return;
    el.style.transition = animate ? 'transform 200ms cubic-bezier(0.16, 1, 0.3, 1)' : 'none';
    el.style.transform = x ? `translateX(${x}px)` : '';
  };

  const clearTimer = () => {
    if (st.current?.timer) clearTimeout(st.current.timer);
    if (st.current) st.current.timer = null;
  };

  const onTouchStart = (e: ReactTouchEvent) => {
    if (e.touches.length !== 1) return;
    const t = e.touches[0]!;
    suppressClick.current = false;
    st.current = { x: t.clientX, y: t.clientY, axis: null, dx: 0, timer: null, armed: false };
    if (cfg.current.onLongPress) {
      st.current.timer = setTimeout(() => {
        if (!st.current || st.current.axis) return;
        st.current.timer = null;
        st.current.axis = 'y'; // keine Wischgeste mehr
        suppressClick.current = true;
        navigator.vibrate?.(12);
        cfg.current.onLongPress?.();
      }, 480);
    }
  };

  const onTouchMove = (e: ReactTouchEvent) => {
    const s = st.current;
    const t = e.touches[0];
    if (!s || !t) return;
    const dx = t.clientX - s.x;
    const dy = t.clientY - s.y;
    if (!s.axis) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      clearTimer();
      // Waagerecht nur, wenn klar waagerecht und in die Richtung eine Aktion existiert
      const horizontal = Math.abs(dx) > Math.abs(dy) * 1.3 && (dx < 0 ? !!cfg.current.left : !!cfg.current.right);
      s.axis = horizontal ? 'x' : 'y';
      if (horizontal) s.x = t.clientX - Math.sign(dx) * 8;
    }
    if (s.axis !== 'x') return;
    let off = t.clientX - s.x;
    if (off < 0 && !cfg.current.left) off = 0;
    if (off > 0 && !cfg.current.right) off = 0;
    s.dx = off;
    const width = content.current?.offsetWidth ?? 320;
    const armed = Math.abs(off) > Math.min(110, width * 0.3);
    if (armed !== s.armed) {
      s.armed = armed;
      if (armed) navigator.vibrate?.(8);
    }
    cfg.current.onReveal(off < 0 ? 'left' : off > 0 ? 'right' : null, armed);
    setX(off, false);
  };

  const onTouchEnd = () => {
    const s = st.current;
    st.current = null;
    if (!s) return;
    if (s.timer) clearTimeout(s.timer);
    if (s.axis !== 'x') return;
    suppressClick.current = true;
    const action = s.dx < 0 ? cfg.current.left : cfg.current.right;
    if (s.armed && action) {
      if (action.removes) {
        const width = content.current?.offsetWidth ?? 320;
        setX(Math.sign(s.dx) * width, true);
        setTimeout(() => {
          action.run();
          // Falls die Zeile bleibt (z. B. Fehler), wieder einblenden
          setTimeout(() => {
            setX(0, false);
            cfg.current.onReveal(null, false);
          }, 600);
        }, 180);
      } else {
        action.run();
        setX(0, true);
        setTimeout(() => cfg.current.onReveal(null, false), 200);
      }
    } else {
      setX(0, true);
      setTimeout(() => cfg.current.onReveal(null, false), 200);
    }
  };

  return {
    content,
    handlers: { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel: onTouchEnd },
    /** Im onClick(Capture) der Zeile prüfen: true → Klick stammt aus einer Geste */
    consumeClick: () => {
      const v = suppressClick.current;
      suppressClick.current = false;
      return v;
    },
  };
}

/**
 * Ziehen zum Aktualisieren für einen Scrollbereich. Liefert den aktuellen
 * Zugweg über `onPull` (0 = nichts) und ruft `onRefresh`, wenn weit genug gezogen.
 */
export function usePullToRefresh(
  ref: RefObject<HTMLElement | null>,
  { onRefresh, onPull, enabled = true }: { onRefresh: () => void; onPull: (distance: number) => void; enabled?: boolean },
) {
  const cb = useRef({ onRefresh, onPull });
  cb.current = { onRefresh, onPull };
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    let start: { x: number; y: number } | null = null;
    let pulling = false;
    let dist = 0;
    const onStart = (e: TouchEvent) => {
      start = e.touches.length === 1 && el.scrollTop <= 0 ? { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY } : null;
      pulling = false;
      dist = 0;
    };
    const onMove = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!start || !t) return;
      const dy = t.clientY - start.y;
      if (!pulling) {
        if (dy < 10 || Math.abs(t.clientX - start.x) > dy || el.scrollTop > 0) {
          if (dy < 0 || Math.abs(t.clientX - start.x) > 10) start = null;
          return;
        }
        pulling = true;
      }
      // Gedämpfter Zugweg, damit es sich „gummiartig“ anfühlt
      dist = Math.max(0, Math.min(110, (dy - 10) * 0.5));
      cb.current.onPull(dist);
    };
    const onEnd = () => {
      if (pulling) {
        if (dist >= PULL_TRIGGER) {
          navigator.vibrate?.(10);
          cb.current.onRefresh();
        }
        cb.current.onPull(0);
      }
      start = null;
      pulling = false;
      dist = 0;
    };
    const opts = { passive: true } as const;
    el.addEventListener('touchstart', onStart, opts);
    el.addEventListener('touchmove', onMove, opts);
    el.addEventListener('touchend', onEnd, opts);
    el.addEventListener('touchcancel', onEnd, opts);
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onEnd);
    };
  }, [ref, enabled]);
}

/** Zugweg, ab dem „Ziehen zum Aktualisieren“ auslöst */
export const PULL_TRIGGER = 60;
