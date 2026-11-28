/**
 * Beim Abmelden Browser-Speicher mit Inhalten leeren – auf gemeinsam genutzten Rechnern sähe sonst die nächste
 * Person z. B. Betreffzeilen und Absender aus Übergaben an Nachrichtenfenster.
 *
 * Reine Oberflächen-Vorlieben (Theme, Fenstergrößen, eingeklappte Leisten, Ansichten) bleiben erhalten.
 *
 * Zustände im Arbeitsspeicher (offene Verfassen-Fenster, KI-Chat, wartende mailto-Übergaben …) liegen in Modulen
 * und überleben ein bloßes Leeren des Query-Caches. Deshalb lädt der Tab nach dem Abmelden hart neu
 * (leaveAfterLogout), andere Tabs/Popups erfahren es über den Sync-Kanal, und meldet sich im selben Tab ein
 * anderer Benutzer an (z. B. nach abgelaufener Sitzung), lädt AuthGate ebenfalls neu (userSwitched).
 */
import type { QueryClient } from '@tanstack/react-query';
import { api, ApiError } from './api';
import { announceLogout } from './events';
import { safeHttpUrl } from './utils';

/** localStorage-Schlüssel bzw. -Präfixe mit Inhalten oder personenbezogenen Daten */
const LOCAL_CONTENT_PREFIXES = [
  // Übergabe der Unterhaltung an das Nachrichtenfenster (Betreff, Absender, Vorschautext)
  'kuvert.messageWindow.conv.',
  // Eigenes Hintergrundbild für Anrufe (Foto als data:-URL)
  'kuvert.meet.customBackground',
  // Name beim Gast-Beitritt
  'kuvert.guestName',
  // Zuletzt geöffnete Aufgabenliste (Konto/Listenname)
  'kuvert.tasks.lastList',
  // Ausgeblendete Kalender bzw. eingeklappte Konten im Kalender (Kalender-/Konto-IDs der Person)
  'kuvert.calendar.hidden',
  'kuvert.calendar.collapsedAccounts',
];

export function clearUserStorage(): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && LOCAL_CONTENT_PREFIXES.some((p) => k.startsWith(p))) localStorage.removeItem(k);
    }
  } catch {
    /* Speicher nicht verfügbar */
  }
  // sessionStorage dieses Tabs: Übergaben (Verfassen-/Nachrichtenfenster, mailto-Links) und Vorgangs-Merker
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const k = sessionStorage.key(i);
      if (k?.startsWith('kuvert.')) sessionStorage.removeItem(k);
    }
  } catch {
    /* Speicher nicht verfügbar */
  }
}

/** Benutzer, dessen Daten dieser Tab (JS-Kontext) im Speicher hält – bleibt bis zum Neuladen gesetzt */
let pageUserId: string | null = null;

/**
 * Angemeldeten Benutzer merken. true = in diesem Tab war zuvor ein ANDERER Benutzer angemeldet → Seite neu laden,
 * damit nichts aus Modul-Zuständen der vorherigen Person sichtbar wird. Derselbe Benutzer (z. B. nach abgelaufener
 * Sitzung) behält seine offenen Entwürfe.
 */
export function userSwitched(userId: string): boolean {
  if (pageUserId && pageUserId !== userId) return true;
  pageUserId = userId;
  return false;
}

/** Wurde in diesem Tab schon einmal ein Benutzer angezeigt (Daten im Speicher)? */
export function hadUser(): boolean {
  return pageUserId !== null;
}

/** Benutzer, dessen Daten dieser Tab im Speicher hält (null = noch niemand angemeldet) */
export function pageUser(): string | null {
  return pageUserId;
}

/**
 * Beim Server abmelden. Liefert die Weiterleitung (SSO: Abmeldung beim Anbieter, nur http(s)) – oder wirft, wenn
 * der Server die Abmeldung nicht bestätigt hat (Netzwerk, Serverfehler). Dann gilt die Sitzung womöglich noch, und
 * ein stilles Neuladen ließe die Person angemeldet zurück: Aufrufer zeigen stattdessen einen Hinweis.
 * 401 heißt: Sitzung ohnehin beendet → gilt als abgemeldet.
 */
export async function logoutOnServer(): Promise<string | null> {
  try {
    const res = await api<{ redirect?: string | null }>('/auth/logout', { method: 'POST' });
    return safeHttpUrl(res?.redirect);
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return null;
    throw err;
  }
}

/** Hinweis, wenn das Abmelden beim Server gescheitert ist */
export const LOGOUT_FAILED_TEXT =
  'Abmelden fehlgeschlagen – die Sitzung ist möglicherweise noch aktiv. Bitte Verbindung prüfen und erneut versuchen oder den Browser schließen.';

/**
 * Nach erfolgreichem Abmelde-Aufruf (logoutOnServer): Speicher leeren, andere Tabs benachrichtigen und hart
 * neu laden bzw. zum Anbieter weiterleiten (SSO). location.replace: Die Seite mit Inhalten bleibt nicht als
 * Verlaufseintrag stehen.
 */
export function leaveAfterLogout(qc: QueryClient | null, redirect?: string | null): void {
  clearUserStorage();
  announceLogout();
  qc?.clear();
  window.location.replace(redirect || '/');
}

/** Abmeldung aus einem anderen Tab/Fenster empfangen */
export function logoutFromElsewhere(qc: QueryClient | null): void {
  clearUserStorage();
  // Tab ohne angemeldete Person (Anmeldeseite, Gast-Beitritt …): nichts im Speicher, kein Neuladen nötig
  if (!pageUserId) return;
  qc?.clear();
  window.location.replace('/');
}
