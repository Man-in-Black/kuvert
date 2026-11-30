/** Zentrale Suche: Termine aller Kalender (ein halbes Jahr zurück bis gut ein Jahr voraus) */
import { format } from 'date-fns';
import { de } from 'date-fns/locale';
import { CalendarDays } from 'lucide-react';
import type { CalendarEvent } from '@kuvert/shared';
import { markTerms, rankLocal, searchTerms } from '@/lib/search-match';
import type { SearchProvider } from '@/modules/types';
import { fetchSearchPool } from './api';

export function eventUrl(e: Pick<CalendarEvent, 'id' | 'accountId' | 'calendarId' | 'start'>): string {
  const p = new URLSearchParams({ event: e.id, acc: e.accountId, cal: e.calendarId, date: e.start });
  return `/calendar?${p.toString()}`;
}

export const calendarSearch: SearchProvider = {
  id: 'calendar',
  label: 'Termine',
  order: 30,
  async search(q, { qc }) {
    const events = await fetchSearchPool(qc);
    const now = Date.now();
    // Kommende Termine zuerst (nächster oben), dann vergangene (jüngster oben); von Serien nur das nächste Vorkommen
    const upcoming = events.filter((e) => new Date(e.end).getTime() >= now).sort((a, b) => a.start.localeCompare(b.start));
    const past = events.filter((e) => new Date(e.end).getTime() < now).sort((a, b) => b.start.localeCompare(a.start));
    const seen = new Set<string>();
    const ordered = [...upcoming, ...past].filter((e) => {
      if (e.status === 'cancelled') return false;
      const key = `${e.accountId}|${e.calendarId}|${e.recurringEventId ?? e.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const terms = searchTerms(q);
    const hits = rankLocal(
      ordered,
      q,
      (e) => [e.title, e.location, e.description, e.organizer?.name, e.organizer?.address, ...(e.attendees ?? []).flatMap((a) => [a.name, a.address])],
      6,
    );
    return hits.map((e) => ({
      id: `${e.accountId}|${e.calendarId}|${e.id}|${e.start}`,
      label: e.title || '(ohne Titel)',
      highlight: markTerms(e.title, terms),
      hint: format(new Date(e.start), e.allDay ? 'EEE, d. MMM yyyy' : 'EEE, d. MMM yyyy · HH:mm', { locale: de }),
      icon: <CalendarDays />,
      to: eventUrl(e),
    }));
  },
};
