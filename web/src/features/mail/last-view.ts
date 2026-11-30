/**
 * Zuletzt offene Mail-Ansicht (Ordner bzw. gemeinsamer Posteingang samt Filter/Sortierung,
 * Suche und geöffneter Nachricht), damit ein Klick auf „Mail“ aus einem anderen Bereich genau
 * dorthin zurückführt statt immer auf „Alle Posteingänge“. Gilt für die Sitzung des Tabs
 * (sessionStorage), damit nach einem Benutzerwechsel im selben Browser keine fremden
 * Konto-IDs übrig bleiben.
 */
const KEY = 'kuvert.mail.lastView';

let last: string | null = null;

export function rememberMailView(pathname: string, search: string): void {
  if (!pathname.startsWith('/mail')) return;
  last = pathname + search;
  try {
    sessionStorage.setItem(KEY, last);
  } catch {
    /* egal */
  }
}

export function lastMailView(): string | null {
  if (last === null) {
    try {
      last = sessionStorage.getItem(KEY);
    } catch {
      /* egal */
    }
  }
  return last && last.startsWith('/mail') ? last : null;
}
