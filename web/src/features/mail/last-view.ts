/**
 * Zuletzt offene Mail-Ansicht (Ordner bzw. gemeinsamer Posteingang samt Filter/Sortierung,
 * Suche und geöffneter Nachricht), damit ein Klick auf „Mail“ aus einem anderen Bereich genau
 * dorthin zurückführt statt immer auf „Alle Posteingänge“.
 */
import { lastViewStore } from '@/lib/last-view';

const store = lastViewStore('kuvert.mail.lastView', '/mail');

export const rememberMailView = (pathname: string, search: string): void => store.remember(pathname + search);
export const lastMailView = store.last;
