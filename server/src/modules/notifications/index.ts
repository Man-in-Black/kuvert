/**
 * Benachrichtigungen:
 *  - neue Mails per Polling (Graph/Gmail-History/IMAP-STATUS) und IMAP IDLE (Push)
 *  - Echtzeit an offene Browser-Tabs (SSE) und Web Push an jedes abonnierte Gerät;
 *    der Service Worker zeigt nichts an, wenn auf dem Gerät ein Kuvert-Fenster sichtbar ist
 *  - Terminerinnerungen aus allen Kalendern
 */
import { z } from 'zod';
import type { CalendarEvent, MessageSummary } from '@kuvert/shared';
import { config } from '../../config.js';
import { runInBackground } from '../../core/background.js';
import { AppError } from '../../core/errors.js';
import { defineModule, type AccountRecord, type ModuleContext } from '../../core/module.js';
import { users } from '../../core/users.js';
import { parse } from '../../routes/util.js';
import { initVapid, migrations, pushStore } from './push.js';
import { fetchOwner } from '../../core/safe-fetch.js';

let ctxRef: ModuleContext | null = null;

/** Link in den Web-Client (gleiches Format wie web/src/features/mail/links.ts) */
function messageUrl(accountId: string, folderId: string, id: string): string {
  const b = (v: string) => Buffer.from(v, 'utf8').toString('base64url');
  return `/mail/f/${accountId}/${b(folderId)}?m=${[accountId, folderId, id].map(b).join('.')}`;
}
let pollTimer: NodeJS.Timeout | null = null;
let reminderTimer: NodeJS.Timeout | null = null;
const polling = new Set<string>();
const watchers = new Map<string, () => void>();
/** Überwachungen, die beendet wurden, weil der Benutzer gesperrt wurde – nach dem Entsperren wieder starten */
const suspended = new Set<string>();

/** Benutzer gesperrt bzw. gelöscht? Dann weder pollen noch überwachen noch benachrichtigen */
// Gesperrte und zum Gast herabgestufte Benutzer: Postfächer nicht abfragen/überwachen (Gäste haben keine Mail)
const userInactive = (userId: string) => {
  const r = users.row(userId);
  return !r || !!r.disabled || !!r.is_guest;
};
const debounce = new Map<string, NodeJS.Timeout>();
/** Zuletzt gemeldete Nachrichten-IDs je Konto (neueste zuerst) */
const announced = new Map<string, string[]>();

/* ═════════════════════════════ Neue Mails ═════════════════════════════ */

async function pollAccount(acc: AccountRecord) {
  const ctx = ctxRef!;
  if (polling.has(acc.id) || userInactive(acc.userId)) return;
  polling.add(acc.id);
  try {
    const mail = ctx.accounts.providersFor(acc).mail;
    if (!mail?.pollInbox) return;
    const prev = ctx.kv.get<string>('poll', acc.id);
    const { state, newMessages } = await mail.pollInbox(prev);
    ctx.kv.set('poll', acc.id, state);
    if (!prev || !newMessages.length) return;
    // Jede Mail nur einmal melden – auch falls ein Provider sie erneut als neu liefert
    const already = announced.get(acc.id) ?? [];
    const fresh = newMessages.filter((m) => !already.includes(m.id));
    if (!fresh.length) return;
    announced.set(acc.id, [...fresh.map((m) => m.id), ...already].slice(0, 500));
    const folderId = (await mail.getSpecialFolderId('inbox')) ?? '';
    const messages = fresh.slice(0, 20).map((m) => ({ ...m, accountId: acc.id }));
    await notifyNewMail(acc, folderId, messages);
  } catch (err) {
    ctx.log.debug({ err, accountId: acc.id }, 'Polling fehlgeschlagen');
  } finally {
    polling.delete(acc.id);
  }
}

async function notifyNewMail(acc: AccountRecord, folderId: string, messages: MessageSummary[]) {
  const ctx = ctxRef!;
  for (const h of ctx.hooks.newMail) {
    try {
      await h({ userId: acc.userId, accountId: acc.id, folderId, messages });
    } catch (err) {
      ctx.log.warn({ err }, 'newMail-Hook fehlgeschlagen');
    }
  }
  if (acc.settings.notify === false) {
    ctx.bus.publish(acc.userId, { type: 'mail.changed', accountId: acc.id, folderId });
    return;
  }
  ctx.bus.publish(acc.userId, { type: 'mail.new', accountId: acc.id, folderId, messages });
  // Web Push an alle Geräte – unabhängig davon, ob irgendwo ein Tab offen ist. Ob angezeigt wird,
  // entscheidet der Service Worker je Gerät (nicht, wenn dort ein Kuvert-Fenster sichtbar ist).
  if (pushStore.hasSubscriptions(acc.userId)) {
    const first = messages[0]!;
    await pushStore.send(acc.userId, {
      title: messages.length > 1 ? `${messages.length} neue Nachrichten – ${acc.name}` : (first.from?.name || first.from?.address || 'Neue Nachricht'),
      body: messages.length > 1 ? messages.slice(0, 3).map((m) => `• ${m.subject}`).join('\n') : first.subject,
      url: messageUrl(acc.id, folderId, first.id),
      tag: `mail-${acc.id}`,
    });
  }
}

function mailAccounts(): AccountRecord[] {
  const ctx = ctxRef!;
  return ctx.accounts.listAllEnabled().filter((a) => ctx.accounts.capabilities(a).includes('mail'));
}

/** Automatisches Polling läuft als Hintergrundarbeit (nachrangig gegenüber der Oberfläche) */
function pollInBackground(acc: AccountRecord) {
  return runInBackground(() => pollAccount(acc));
}

async function pollAll() {
  const accounts = mailAccounts();
  reconcileWatchers(accounts);
  await Promise.all(accounts.map((a) => pollInBackground(a)));
}

/**
 * Überwachungen mit der Kontoliste abgleichen: Konten gesperrter Benutzer fallen aus mailAccounts() heraus – deren
 * Überwachung beenden (Verbindungen schließt beim Sperren bereits accounts.invalidate); nach dem Entsperren neu starten.
 */
function reconcileWatchers(accounts: AccountRecord[]) {
  const ids = new Set(accounts.map((a) => a.id));
  for (const id of [...watchers.keys()]) {
    if (ids.has(id)) continue;
    stopWatcher(id);
    suspended.add(id);
  }
  for (const acc of accounts) {
    if (!suspended.has(acc.id)) continue;
    suspended.delete(acc.id);
    void startWatcher(acc);
  }
}

/** IMAP IDLE & Co.: bei Änderungen sofort (entprellt) pollen */
async function startWatcher(acc: AccountRecord) {
  const ctx = ctxRef!;
  stopWatcher(acc.id);
  if (!acc.enabled || !ctx.accounts.capabilities(acc).includes('mail')) return;
  if (userInactive(acc.userId)) {
    suspended.add(acc.id);
    return;
  }
  try {
    const mail = ctx.accounts.providersFor(acc).mail;
    if (!mail?.watchInbox) return;
    const stop = await mail.watchInbox(() => {
      clearTimeout(debounce.get(acc.id));
      debounce.set(
        acc.id,
        setTimeout(() => {
          const fresh = ctx.accounts.findById(acc.id);
          if (fresh?.enabled) void pollInBackground(fresh);
        }, 1500),
      );
    });
    watchers.set(acc.id, stop);
  } catch (err) {
    ctx.log.debug({ err, accountId: acc.id }, 'Push-Überwachung nicht möglich – nutze Polling');
  }
}

function stopWatcher(accountId: string) {
  const stop = watchers.get(accountId);
  watchers.delete(accountId);
  clearTimeout(debounce.get(accountId));
  try {
    stop?.();
  } catch {
    /* egal */
  }
}

/* ═════════════════════════════ Terminerinnerungen ═════════════════════════════ */

/** Neu laden nach … (Kalenderänderungen über Kuvert leeren den Cache sofort) */
const EVENT_CACHE_MS = 10 * 60_000;
/** Zeitlimit je Kalenderkonto und je Benutzer – ein hängender (eigener) Server hält den Durchlauf nicht auf */
const ACCOUNT_TIMEOUT_MS = 20_000;
const USER_TIMEOUT_MS = 45_000;
/** Nach Fehler bzw. Zeitüberschreitung das Konto erst nach dieser Pause erneut abfragen */
const FAIL_BACKOFF_MS = 5 * 60_000;
/** So viele Benutzer werden gleichzeitig geprüft */
const REMINDER_CONCURRENCY = 4;

/**
 * Termine je Kalenderkonto. `retryAt`: frühester nächster Abruf (nach Erfolg EVENT_CACHE_MS, nach Fehler/Timeout
 * FAIL_BACKOFF_MS – dann gelten bis dahin die zuletzt erfolgreich geladenen Termine weiter).
 */
const eventCache = new Map<string, { userId: string; retryAt: number; failed: boolean; events: CalendarEvent[] }>();
/** Konten, deren Abruf noch läuft (auch nach Zeitüberschreitung) – nie parallel ein zweiter */
const loadingAccounts = new Set<string>();
const notified = new Map<string, number>();
let remindersRunning = false;

class ReminderTimeout extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ReminderTimeout(`Zeitüberschreitung nach ${ms / 1000} s`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

async function loadAccountEvents(acc: AccountRecord, start: string, end: string): Promise<CalendarEvent[]> {
  const ctx = ctxRef!;
  const cached = eventCache.get(acc.id);
  if (cached && Date.now() < cached.retryAt) return cached.events;
  // Vorheriger Abruf (nach Zeitüberschreitung) läuft noch → nicht noch einen starten
  if (loadingAccounts.has(acc.id)) return cached?.events ?? [];
  loadingAccounts.add(acc.id);
  // Kalenderabrufe zählen auf den Besitzer des Kontos (Grenze je Benutzer im SSRF-Schutz)
  const work = fetchOwner.run(acc.userId, async () => {
    const cal = ctx.accounts.providersFor(acc).calendar!;
    const events: CalendarEvent[] = [];
    for (const c of await cal.listCalendars()) {
      const list = await cal.listEvents(c.id, { start, end });
      events.push(...list.map((e) => ({ ...e, accountId: acc.id })));
    }
    // Auch ein verspätet (nach dem Zeitlimit) fertiger Abruf aktualisiert den Cache
    eventCache.set(acc.id, { userId: acc.userId, retryAt: Date.now() + EVENT_CACHE_MS, failed: false, events });
    return events;
  });
  void work.finally(() => loadingAccounts.delete(acc.id)).catch(() => undefined);
  try {
    return await withTimeout(work, ACCOUNT_TIMEOUT_MS);
  } catch (err) {
    ctx.log.debug({ err, accountId: acc.id }, 'Kalender für Erinnerungen nicht lesbar');
    const events = cached?.events ?? [];
    eventCache.set(acc.id, { userId: acc.userId, retryAt: Date.now() + FAIL_BACKOFF_MS, failed: true, events });
    return events;
  }
}

async function loadUpcoming(userId: string): Promise<CalendarEvent[]> {
  const ctx = ctxRef!;
  const start = new Date(Date.now() - 5 * 60_000).toISOString();
  const end = new Date(Date.now() + 26 * 3600_000).toISOString();
  const began = Date.now();
  const events: CalendarEvent[] = [];
  for (const acc of ctx.accounts.withCapability(userId, 'calendar')) {
    // Zeitlimit je Benutzer: danach nur noch zwischengespeicherte Termine der übrigen Konten
    if (Date.now() - began > USER_TIMEOUT_MS) {
      events.push(...(eventCache.get(acc.id)?.events ?? []));
      continue;
    }
    events.push(...(await loadAccountEvents(acc, start, end)));
  }
  return events;
}

async function remindUser(userId: string, now: number) {
  const ctx = ctxRef!;
  const settings = users.getSettings(userId);
  if (!settings.notifications.calendarReminders) return;
  const online = ctx.bus.hasListeners(userId);
  if (!online && !pushStore.hasSubscriptions(userId)) return;
  const events = await loadUpcoming(userId);
  for (const ev of events) {
    if (ev.allDay || ev.status === 'cancelled' || ev.myResponse === 'declined') continue;
    if (ev.reminderMinutes === null) continue;
    const minutes = ev.reminderMinutes ?? 15;
    const startMs = new Date(ev.start).getTime();
    const remindAt = startMs - minutes * 60_000;
    const key = `${userId}|${ev.accountId}|${ev.id}|${ev.start}`;
    // Uhrzeit hier neu bestimmen: Das Laden kann bis zum Zeitlimit dauern
    const t = Math.max(now, Date.now());
    if (t < remindAt || t > startMs || notified.has(key)) continue;
    notified.set(key, startMs);
    ctx.bus.publish(userId, { type: 'calendar.reminder', event: ev, minutesBefore: minutes });
    if (pushStore.hasSubscriptions(userId)) {
      const time = new Date(ev.start).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
      await pushStore.send(userId, {
        title: ev.title || 'Termin',
        body: `${time}${ev.location ? ` · ${ev.location}` : ''}`,
        url: '/calendar',
        tag: `event-${ev.id}`,
        requireInteraction: true,
      });
    }
  }
}

async function checkReminders() {
  // Sperre gegen Wiedereintritt: Läuft der vorige Durchlauf noch (langsame Server), diesen überspringen
  if (remindersRunning) return;
  remindersRunning = true;
  try {
    const ctx = ctxRef!;
    const queue = [...new Set(ctx.accounts.listAllEnabled().map((a) => a.userId))];
    const now = Date.now();
    // Benutzer parallel (begrenzt) – ein langsamer Benutzer verzögert die Erinnerungen der anderen nicht
    const worker = async () => {
      for (let userId = queue.shift(); userId !== undefined; userId = queue.shift()) {
        try {
          await remindUser(userId, now);
        } catch (err) {
          ctx.log.debug({ err, userId }, 'Erinnerungen für Benutzer fehlgeschlagen');
        }
      }
    };
    await Promise.all(Array.from({ length: REMINDER_CONCURRENCY }, worker));
    const cutoff = Date.now() - 3600_000;
    for (const [k, startMs] of notified) if (startMs < cutoff) notified.delete(k);
  } finally {
    remindersRunning = false;
  }
}

/* ═════════════════════════════ Modul ═════════════════════════════ */

export default defineModule({
  id: 'notifications',
  name: 'Benachrichtigungen',
  description: 'Neue Mails (Polling/IDLE), Web Push und Terminerinnerungen',
  features: ['push'],
  migrations,

  init(ctx) {
    ctxRef = ctx;
    initVapid();

    // Erste Runde verzögert, danach im Intervall
    setTimeout(() => void pollAll(), 5_000).unref();
    pollTimer = setInterval(() => void pollAll(), Math.max(15, config.pollIntervalSec) * 1000);
    reminderTimer = setInterval(() => void checkReminders().catch((err) => ctx.log.warn({ err }, 'Erinnerungen fehlgeschlagen')), 30_000);

    setTimeout(() => {
      for (const acc of mailAccounts()) void startWatcher(acc);
    }, 3_000).unref();

    ctx.bus.internal.on('account.created', (acc) => {
      void pollInBackground(acc);
      void startWatcher(acc);
    });
    ctx.bus.internal.on('account.updated', (acc) => {
      // Provider wurde ggf. neu erzeugt → Überwachung neu starten; Termine (und Fehler-Pause) neu laden
      eventCache.delete(acc.id);
      setTimeout(() => void startWatcher(acc), 500);
    });
    ctx.bus.internal.on('account.deleted', (acc) => {
      stopWatcher(acc.id);
      suspended.delete(acc.id);
      announced.delete(acc.id);
      ctx.kv.delete('poll', acc.id);
      eventCache.delete(acc.id);
    });
    ctx.bus.internal.on('user.event', (userId, e) => {
      // Änderung über Kuvert → neu laden; Konten in der Fehler-Pause bleiben dort (kein Umgehen des Backoffs)
      if (e.type === 'calendar.changed') for (const [id, c] of eventCache) if (c.userId === userId && !c.failed) eventCache.delete(id);
    });
  },

  shutdown() {
    if (pollTimer) clearInterval(pollTimer);
    if (reminderTimer) clearInterval(reminderTimer);
    for (const id of [...watchers.keys()]) stopWatcher(id);
  },

  routes(app, ctx) {
    app.get('/vapid', async () => ({ publicKey: pushStore.publicKey() }));

    app.post('/push/subscribe', async (req) => {
      const body = parse(
        z.object({
          subscription: z.object({
            endpoint: z.string().url().max(2000),
            keys: z.object({ p256dh: z.string().min(80).max(200), auth: z.string().min(16).max(100) }),
          }),
        }),
        req.body,
      );
      // Abo gehört zur Browser-Sitzung (endet mit ihr) – mit API-Token gibt es keine Sitzung, an die es sich binden ließe
      if (req.auth.type !== 'session') throw new AppError(403, 'session_required', 'Push-Abos nur mit Browser-Anmeldung möglich');
      pushStore.subscribe(req.user.id, req.auth.sessionId, body.subscription, req.headers['user-agent']?.slice(0, 500));
      return { ok: true };
    });

    app.post('/push/unsubscribe', async (req) => {
      const body = parse(z.object({ endpoint: z.string().max(2000) }), req.body);
      pushStore.unsubscribe(req.user.id, body.endpoint);
      return { ok: true };
    });

    /** Testbenachrichtigung (Web Push an alle Geräte des Benutzers) */
    app.post('/test', async (req) => {
      const sent = await pushStore.send(req.user.id, { title: 'Kuvert', body: 'Testbenachrichtigung – alles funktioniert 🎉', url: '/settings/notifications', tag: 'test' });
      return { ok: true, sent };
    });

    /** Manuell alle Konten abfragen (z. B. "Jetzt abrufen") */
    app.post('/poll', async (req) => {
      if (req.user.isGuest) throw new AppError(403, 'guest_forbidden', 'Für Gäste nicht verfügbar');
      await Promise.all(ctx.accounts.withCapability(req.user.id, 'mail').map((a) => pollAccount(a)));
      return { ok: true };
    });
  },
});
