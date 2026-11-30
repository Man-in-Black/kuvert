import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import type { MenuItem } from './index';

/** Kontextmenü an Mausposition (Rechtsklick) */
export function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  // Vor dem Zeichnen in den sichtbaren Bereich schieben, damit das Menü nicht springt
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // offset* statt getBoundingClientRect: ignoriert die Skalierung der Einblend-Animation
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    setPos({ x: Math.max(8, Math.min(x, window.innerWidth - w - 8)), y: Math.max(8, Math.min(y, window.innerHeight - h - 8)) });
  }, [x, y]);
  useEffect(() => {
    const close = (e: Event) => !ref.current?.contains(e.target as Node) && onClose();
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    const blur = () => onClose();
    document.addEventListener('mousedown', close);
    // Ein weiterer Rechtsklick außerhalb schließt dieses Menü (der neue Handler öffnet ggf. ein eigenes)
    document.addEventListener('contextmenu', close, true);
    document.addEventListener('scroll', close, true);
    document.addEventListener('keydown', esc);
    window.addEventListener('resize', blur);
    window.addEventListener('blur', blur);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('contextmenu', close, true);
      document.removeEventListener('scroll', close, true);
      document.removeEventListener('keydown', esc);
      window.removeEventListener('resize', blur);
      window.removeEventListener('blur', blur);
    };
  }, [onClose]);
  // Aufeinanderfolgende und randständige Trenner entfernen (bedingte Einträge)
  const visible = items.filter((it, i, arr) => !it.divider || (i > 0 && i < arr.length - 1 && !arr[i - 1].divider));
  return createPortal(
    <div
      ref={ref}
      role="menu"
      className="fixed z-[70] min-w-52 max-w-80 animate-scale-in overflow-hidden rounded-xl border border-border bg-surface p-1 shadow-pop"
      style={{ left: pos.x, top: pos.y }}
      // Portal: React reicht Ereignisse sonst an die Zeile weiter, in der das Menü gerendert wird
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {visible.map((it, i) =>
        it.divider ? (
          <div key={i} className="mx-1 my-1 border-t border-border" />
        ) : (
          <button
            key={i}
            type="button"
            role="menuitem"
            disabled={it.disabled}
            onClick={() => {
              onClose();
              it.onClick?.();
            }}
            className={cn(
              'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent',
              it.danger ? 'text-danger hover:bg-danger/10' : 'text-fg',
            )}
          >
            {it.icon && <span className={cn('[&_svg]:h-4 [&_svg]:w-4', it.danger ? 'text-danger' : 'text-muted')}>{it.icon}</span>}
            <span className="min-w-0 flex-1 truncate">{it.label}</span>
            {it.checked && <Check className="h-4 w-4 text-primary" />}
            {it.hint && <span className="ml-3 text-xs text-subtle">{it.hint}</span>}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}

/**
 * Hook für Rechtsklick-Menüs: `open(e, items)` im onContextMenu-Handler aufrufen
 * und `menu` irgendwo in der Komponente rendern.
 * Bei Touch-Geräten und Shift+Rechtsklick bleibt das Browser-Menü erhalten.
 */
export function useContextMenu() {
  const [state, setState] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const close = useCallback(() => setState(null), []);
  const open = useCallback((e: ReactMouseEvent | MouseEvent, items: MenuItem[] | (() => MenuItem[])) => {
    if (e.shiftKey) return;
    // Rechtsklick in markiertem Text: Browser-Menü zum Kopieren lassen
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim() && (e.currentTarget as Node | null)?.contains(sel.anchorNode)) return;
    e.preventDefault();
    e.stopPropagation();
    const list = typeof items === 'function' ? items() : items;
    if (list.length) setState({ x: e.clientX, y: e.clientY, items: list });
  }, []);
  const menu: ReactNode = state ? <ContextMenu x={state.x} y={state.y} items={state.items} onClose={close} /> : null;
  return { open, close, menu };
}

/** Text in die Zwischenablage kopieren und kurz bestätigen */
export async function copyText(text: string, what = 'In die Zwischenablage kopiert') {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(what);
  } catch {
    toast.error('Kopieren nicht möglich');
  }
}
