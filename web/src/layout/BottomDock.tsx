/**
 * Tab-Leiste unten (Desktop, ähnlich Outlook): offene Entwürfe, zuletzt geöffnete Nachrichten …
 * Sitzt unter Inhalt und Seitenleiste rechts, die Navigation links reicht bis ganz unten.
 * Nur sichtbar, wenn es Einträge gibt. Ihre Höhe steht in --dock-h, damit fest positionierte
 * Fenster (angedocktes Verfassen, schwebendes Panel rechts) darüber enden.
 */
import { Fragment, useLayoutEffect } from 'react';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useIsMobile } from '@/lib/useIsMobile';
import { useDockItems, type DockItem } from './dock-store';

const HEIGHT = 36;

export function BottomDock() {
  const items = useDockItems();
  const mobile = useIsMobile();
  const visible = items.length > 0 && !mobile;

  useLayoutEffect(() => {
    if (!visible) return;
    const root = document.documentElement;
    root.style.setProperty('--dock-h', `${HEIGHT}px`);
    return () => void root.style.removeProperty('--dock-h');
  }, [visible]);

  if (!visible) return null;
  return (
    <nav
      className="flex shrink-0 items-stretch gap-1 overflow-x-auto border-t border-border bg-sidebar px-2 [scrollbar-width:none]"
      style={{ height: HEIGHT }}
      aria-label="Offene Entwürfe und zuletzt geöffnet"
    >
      {items.map((it, i) => (
        <Fragment key={it.key}>
          {i > 0 && items[i - 1].group !== it.group && <span className="my-2 w-px shrink-0 bg-border" aria-hidden />}
          <DockTab item={it} />
        </Fragment>
      ))}
    </nav>
  );
}

function DockTab({ item }: { item: DockItem }) {
  return (
    <div
      className={cn(
        'group relative my-1 flex w-52 min-w-0 shrink-0 items-center rounded-md text-[13px] transition-colors',
        item.active ? 'bg-primary-soft text-primary' : 'text-muted hover:bg-hover hover:text-fg',
      )}
    >
      <button
        type="button"
        onClick={item.onClick}
        title={item.title ?? item.label}
        aria-current={item.active ? 'true' : undefined}
        className="flex h-full min-w-0 flex-1 items-center gap-2 pl-2.5 pr-1 text-left"
      >
        <item.icon className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
      </button>
      {item.onClose && (
        <button
          type="button"
          onClick={item.onClose}
          className="mr-1 rounded p-0.5 opacity-0 transition-opacity hover:bg-hover focus-visible:opacity-100 group-hover:opacity-100"
          title="Aus der Leiste entfernen"
          aria-label={`${item.label} aus der Leiste entfernen`}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}
