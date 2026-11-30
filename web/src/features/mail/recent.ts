/**
 * Zuletzt geöffnete Nachrichten für die Tab-Leiste unten. Wie last-view nur für die Sitzung des
 * Tabs (sessionStorage), damit nach einem Benutzerwechsel keine fremden Betreffzeilen übrig bleiben.
 */
import { useSyncExternalStore } from 'react';
import { encodeMessageRef, type MessageLinkRef } from './links';

export interface RecentMessage {
  /** Kodierte Referenz (wie ?m= in der URL) */
  key: string;
  ref: MessageLinkRef;
  subject: string;
}

const KEY = 'kuvert.mail.recent';
const MAX = 6;

function load(): RecentMessage[] {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) ?? '[]') as RecentMessage[];
    return Array.isArray(v) ? v.filter((r) => r && typeof r.key === 'string' && r.ref && typeof r.subject === 'string') : [];
  } catch {
    return [];
  }
}

let list: RecentMessage[] = load();
const listeners = new Set<() => void>();

function save(next: RecentMessage[]) {
  list = next;
  try {
    sessionStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* egal */
  }
  listeners.forEach((l) => l());
}

/** Neueste zuerst; eine schon vorhandene Nachricht wandert nach vorn */
export function rememberRecentMessage(ref: MessageLinkRef, subject: string) {
  const key = encodeMessageRef(ref);
  if (list[0]?.key === key && list[0].subject === subject) return;
  save([{ key, ref, subject }, ...list.filter((r) => r.key !== key)].slice(0, MAX));
}

export function forgetRecentMessage(key: string) {
  save(list.filter((r) => r.key !== key));
}

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
};

export function useRecentMessages(): RecentMessage[] {
  return useSyncExternalStore(subscribe, () => list);
}
