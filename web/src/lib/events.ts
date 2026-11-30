/**
 * Echtzeit-Ereignisse vom Server (Server-Sent Events).
 * Eine einzige EventSource pro Tab; Komponenten abonnieren per `useServerEvent`.
 */
import { useEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { ServerEvent } from '@kuvert/shared';

type Handler = (e: ServerEvent) => void;
/** = qk.app (lib/queries) – nicht importiert, um keine Abhängigkeit queries → api → … zurück zu erzeugen */
const APP_QUERY_KEY = ['app'] as const;
const handlers = new Set<Handler>();
let source: EventSource | null = null;
let retry = 0;

/** Alle Ereignistypen – als Record, damit der Typecheck bei einem neuen ServerEvent-Typ auf das Fehlen hinweist */
const TYPE_SET: Record<ServerEvent['type'], true> = {
  hello: true,
  ping: true,
  'mail.new': true,
  'mail.changed': true,
  'mail.triage': true,
  'calendar.reminder': true,
  'calendar.changed': true,
  'account.status': true,
  'send.status': true,
  'chat.message': true,
  'chat.message.updated': true,
  'chat.conversation': true,
  'chat.read': true,
  'chat.typing': true,
  'chat.presence': true,
  'chat.connection': true,
  'chat.categories': true,
  'chat.call': true,
  'threecx.call': true,
  'timetrack.changed': true,
  'notes.changed': true,
  'meet.invite': true,
  'meet.state': true,
};
const TYPES = Object.keys(TYPE_SET) as ServerEvent['type'][];

export function connectEvents() {
  if (source) return;
  source = new EventSource('/api/events', { withCredentials: true });
  for (const t of TYPES) {
    source.addEventListener(t, (msg) => {
      retry = 0;
      try {
        const e = JSON.parse((msg as MessageEvent).data) as ServerEvent;
        handlers.forEach((h) => h(e));
      } catch {
        /* ignorieren */
      }
    });
  }
  source.onerror = () => {
    source?.close();
    source = null;
    retry = Math.min(retry + 1, 6);
    setTimeout(connectEvents, 1000 * 2 ** retry);
  };
}

export function disconnectEvents() {
  source?.close();
  source = null;
}

export function onServerEvent(fn: Handler): () => void {
  handlers.add(fn);
  return () => handlers.delete(fn);
}

/** Abonniert Server-Ereignisse (optional gefiltert nach Typ). */
export function useServerEvent<T extends ServerEvent['type']>(
  type: T | T[] | '*',
  handler: (e: Extract<ServerEvent, { type: T }>) => void,
) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    const types = type === '*' ? null : Array.isArray(type) ? type : [type];
    return onServerEvent((e) => {
      if (!types || (types as string[]).includes(e.type)) ref.current(e as Extract<ServerEvent, { type: T }>);
    });
  }, [Array.isArray(type) ? type.join(',') : type]);
}

/** Standard-Invalidierung von Query-Caches bei Ereignissen. Query-Keys siehe Feature-Module. */
export function installQueryInvalidation(qc: QueryClient) {
  let connectedBefore = false;
  return onServerEvent((e) => {
    switch (e.type) {
      case 'hello':
        // Neu verbunden (nach Netz-/Serverausfall, Ruhezustand …): App-Info neu laden – inzwischen kann die Sitzung
        // abgelaufen bzw. widerrufen sein oder in einem anderen Tab ein anderer Benutzer angemeldet (AuthGate prüft)
        if (connectedBefore) void qc.invalidateQueries({ queryKey: APP_QUERY_KEY });
        connectedBefore = true;
        break;
      case 'mail.new':
      case 'mail.changed':
        qc.invalidateQueries({ queryKey: ['mail'] });
        break;
      case 'calendar.changed':
        qc.invalidateQueries({ queryKey: ['calendar'] });
        break;
      case 'account.status':
        qc.invalidateQueries({ queryKey: ['accounts'] });
        break;
      case 'send.status':
        qc.invalidateQueries({ queryKey: ['mail', 'scheduled'] });
        break;
    }
  });
}

/* ───────────── Abgleich zwischen Fenstern/Tabs ───────────── */

let channel: BroadcastChannel | null | undefined;
function syncChannel(): BroadcastChannel | null {
  if (channel === undefined) {
    try {
      channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('kuvert.sync');
    } catch {
      channel = null;
    }
  }
  return channel;
}

/**
 * Andere Fenster/Tabs derselben Sitzung (z. B. Hauptfenster ↔ Lesefenster) bitten,
 * Daten unter `queryKey` neu zu laden – etwa nach Verschieben oder Markieren.
 */
export function notifyOtherWindows(queryKey: readonly unknown[]) {
  try {
    syncChannel()?.postMessage({ type: 'invalidate', queryKey: [...queryKey] });
  } catch {
    /* egal */
  }
}

/** Abmelden an andere Fenster/Tabs (Verfassen-/Lesefenster, weitere Tabs) melden – dort Speicher leeren und neu laden */
export function announceLogout() {
  try {
    syncChannel()?.postMessage({ type: 'logout' });
  } catch {
    /* egal */
  }
}

/** Erfolgreiche Anmeldung an andere Fenster/Tabs melden – dort wird neu geladen, wenn sie einen anderen Benutzer zeigen */
export function announceLogin(userId: string) {
  try {
    syncChannel()?.postMessage({ type: 'login', userId });
  } catch {
    /* egal */
  }
}

/** Reagiert auf announceLogin() aus anderen Fenstern; liefert die Abmeldung vom Kanal */
export function onLoginElsewhere(fn: (userId: string) => void): () => void {
  const ch = syncChannel();
  if (!ch) return () => {};
  const onMessage = (e: MessageEvent) => {
    const d = e.data as { type?: string; userId?: unknown } | null;
    if (d?.type === 'login' && typeof d.userId === 'string' && d.userId) fn(d.userId);
  };
  ch.addEventListener('message', onMessage);
  return () => ch.removeEventListener('message', onMessage);
}

/** Reagiert auf announceLogout() aus anderen Fenstern; liefert die Abmeldung vom Kanal */
export function onLogoutElsewhere(fn: () => void): () => void {
  const ch = syncChannel();
  if (!ch) return () => {};
  const onMessage = (e: MessageEvent) => {
    if ((e.data as { type?: string } | null)?.type === 'logout') fn();
  };
  ch.addEventListener('message', onMessage);
  return () => ch.removeEventListener('message', onMessage);
}

/** Reagiert auf notifyOtherWindows() aus anderen Fenstern (kurz gebündelt). */
export function installCrossWindowSync(qc: QueryClient) {
  const ch = syncChannel();
  if (!ch) return () => {};
  const pending = new Map<string, unknown[]>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onMessage = (e: MessageEvent) => {
    const d = e.data as { type?: string; queryKey?: unknown[] } | null;
    if (d?.type !== 'invalidate' || !Array.isArray(d.queryKey)) return;
    pending.set(JSON.stringify(d.queryKey), d.queryKey);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const keys = [...pending.values()];
      pending.clear();
      for (const queryKey of keys) void qc.invalidateQueries({ queryKey });
    }, 150);
  };
  ch.addEventListener('message', onMessage);
  return () => {
    clearTimeout(timer);
    ch.removeEventListener('message', onMessage);
  };
}
