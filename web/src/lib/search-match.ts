/**
 * Kleine Helfer für die zentrale Suche: Listen, die schon im Browser liegen (Tickets, Chats,
 * Termine …), nach allen Suchwörtern filtern, sinnvoll sortieren und Treffer markieren.
 */
import { HIGHLIGHT_END, HIGHLIGHT_START } from '@kuvert/shared';

type Field = string | null | undefined;

export function searchTerms(q: string): string[] {
  return q
    .toLocaleLowerCase('de')
    .split(/\s+/)
    .map((t) => t.replace(/^#/, ''))
    .filter(Boolean);
}

/** Alle Suchwörter kommen in mindestens einem der Felder vor */
export function matchesAll(terms: string[], fields: Field[]): boolean {
  if (!terms.length) return false;
  const hay = fields.filter(Boolean).join(' \n ').toLocaleLowerCase('de');
  return terms.every((t) => hay.includes(t));
}

/** Markiert die Suchwörter im Text (für <Highlighted>) */
export function markTerms(text: string, terms: string[]): string {
  if (!text || !terms.length) return text;
  const lower = text.toLocaleLowerCase('de');
  // Bei abweichender Länge (seltene Sonderzeichen) lieber gar nicht markieren als verschoben
  if (lower.length !== text.length) return text;
  const marks = new Array<boolean>(text.length).fill(false);
  for (const t of terms) {
    let i = lower.indexOf(t);
    while (i >= 0) {
      for (let k = i; k < i + t.length; k++) marks[k] = true;
      i = lower.indexOf(t, i + t.length);
    }
  }
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (marks[i] && !marks[i - 1]) out += HIGHLIGHT_START;
    out += text[i];
    if (marks[i] && !marks[i + 1]) out += HIGHLIGHT_END;
  }
  return out;
}

/**
 * Filtert eine Liste nach allen Suchwörtern und sortiert: Titel beginnt mit dem Begriff,
 * dann Titel enthält ihn, dann Treffer nur in Nebenfeldern. Die ursprüngliche Reihenfolge bleibt sonst erhalten.
 */
export function rankLocal<T>(items: readonly T[], q: string, fields: (item: T) => [title: Field, ...rest: Field[]], limit: number): T[] {
  const terms = searchTerms(q);
  const needle = terms.join(' ');
  const scored: { item: T; score: number; idx: number }[] = [];
  items.forEach((item, idx) => {
    const [title, ...rest] = fields(item);
    if (!matchesAll(terms, [title, ...rest])) return;
    const t = (title ?? '').toLocaleLowerCase('de');
    const score = t === needle ? 0 : t.startsWith(needle) ? 1 : terms.every((w) => t.includes(w)) ? 2 : 3;
    scored.push({ item, score, idx });
  });
  return scored
    .sort((a, b) => a.score - b.score || a.idx - b.idx)
    .slice(0, limit)
    .map((s) => s.item);
}
