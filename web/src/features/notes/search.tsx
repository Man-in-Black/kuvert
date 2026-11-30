/** Zentrale Suche: Notizen (Titel und Text, Suche auf dem Server) */
import { StickyNote } from 'lucide-react';
import type { NoteSummary } from '@kuvert/shared';
import { api } from '@/lib/api';
import { markTerms, searchTerms } from '@/lib/search-match';
import type { SearchProvider } from '@/modules/types';
import { noteTitle } from './api';

export const notesSearch: SearchProvider = {
  id: 'notes',
  label: 'Notizen',
  order: 37,
  async search(q, { signal }) {
    const notes = await api<NoteSummary[]>('/notes', { query: { q }, signal });
    const terms = searchTerms(q);
    const hits = notes.slice(0, 5).map((n) => {
      const label = noteTitle(n);
      return {
        id: n.id,
        label,
        highlight: markTerms(label, terms),
        hint: n.excerpt && n.title.trim() ? n.excerpt.slice(0, 60) : undefined,
        icon: <StickyNote />,
        to: `/notes?id=${encodeURIComponent(n.id)}`,
      };
    });
    return notes.length > 5 ? { hits, title: `Notizen (${notes.length}${notes.length >= 200 ? '+' : ''})`, more: { label: 'Alle Notizen anzeigen', to: '/notes' } } : hits;
  },
};
