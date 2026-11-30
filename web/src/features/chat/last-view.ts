/**
 * Zuletzt offene Chat-Unterhaltung, damit ein Klick auf „Chat“ aus einem anderen Bereich
 * wieder dort landet. Nur die Unterhaltung – einmalige Sprünge (?m=) und Suchen (?q=) nicht.
 */
import { lastViewStore } from '@/lib/last-view';

const store = lastViewStore('kuvert.chat.lastView', '/chat');

export const rememberChatView = store.remember;
export const lastChatView = store.last;
