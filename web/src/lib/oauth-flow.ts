/**
 * Merker für selbst gestartete OAuth-/Verbindungsvorgänge.
 *
 * Nach der Rückleitung zeigt Kuvert Fehlertexte aus der URL (?error=…) nur an, wenn dieser Tab
 * den Vorgang vorher selbst gestartet hat. Sonst könnte ein präparierter Link beliebigen Text
 * (z. B. eine gefälschte Aufforderung) als Kuvert-Meldung erscheinen lassen.
 */

const KEY = 'kuvert.oauthStart';
/** Länger dauert keine Anmeldung beim Anbieter */
const MAX_AGE_MS = 30 * 60_000;

/** Vor der Weiterleitung zum Anbieter aufrufen */
export function markOAuthStart(): void {
  try {
    sessionStorage.setItem(KEY, String(Date.now()));
  } catch {
    /* ohne Speicher erscheint nach der Rückkehr nur die neutrale Meldung */
  }
}

/** Wurde in diesem Tab kürzlich ein Vorgang gestartet? Der Merker gilt nur einmal. */
export function consumeOAuthStart(): boolean {
  try {
    const raw = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    const at = Number(raw);
    return !!raw && Number.isFinite(at) && Date.now() - at >= 0 && Date.now() - at < MAX_AGE_MS;
  } catch {
    return false;
  }
}

/** Zur OAuth-Anmeldung bzw. Zustimmung weiterleiten (nur Pfade dieses Servers) und den Start merken */
export function startOAuthRedirect(path: string): void {
  if (!path.startsWith('/api/')) return;
  markOAuthStart();
  window.location.href = path;
}
