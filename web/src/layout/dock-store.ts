/**
 * Einträge der Tab-Leiste unten (Desktop): Module melden ihre Einträge je Quelle (z. B. „mail“:
 * offene Entwürfe und zuletzt geöffnete Nachrichten), die Leiste zeigt alle in Reihenfolge der Quellen.
 */
import { useSyncExternalStore, type ComponentType } from 'react';

export interface DockItem {
  key: string;
  icon: ComponentType<{ className?: string }>;
  label: string;
  /** Tooltip (Standard: label) */
  title?: string;
  /** Gerade sichtbar (offener Entwurf, angezeigte Nachricht) */
  active?: boolean;
  /** Gruppe für Trennstriche, z. B. „Entwürfe“ */
  group: string;
  onClick: () => void;
  /** Ohne: kein Schließen-Knopf (z. B. Entwürfe – die schließt man im Fenster) */
  onClose?: () => void;
}

const sources = new Map<string, DockItem[]>();
let all: DockItem[] = [];
const listeners = new Set<() => void>();

export function setDockItems(source: string, items: DockItem[]) {
  if (items.length) sources.set(source, items);
  else if (!sources.delete(source)) return;
  all = [...sources.values()].flat();
  listeners.forEach((l) => l());
}

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
};

export function useDockItems(): DockItem[] {
  return useSyncExternalStore(subscribe, () => all);
}
