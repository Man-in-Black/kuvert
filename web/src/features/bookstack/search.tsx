/** Zentrale Suche: Wiki-Seiten in BookStack (nur mit hinterlegtem Token – sonst blendet die Palette die Gruppe aus) */
import { BookOpen } from 'lucide-react';
import type { BookStackSearchResult } from '@kuvert/shared';
import { api } from '@/lib/api';
import { markTerms, searchTerms } from '@/lib/search-match';
import type { SearchProvider } from '@/modules/types';

export const wikiSearch: SearchProvider = {
  id: 'wiki',
  label: 'Wiki',
  order: 60,
  async search(q, { signal }) {
    const r = await api<BookStackSearchResult>('/bookstack/search', { query: { q, type: 'page', pageSize: 5 }, signal });
    const terms = searchTerms(q);
    return {
      hits: r.results.map((p) => ({
        id: String(p.id),
        label: p.name,
        highlight: markTerms(p.name, terms),
        hint: p.bookName ?? undefined,
        icon: <BookOpen />,
        to: `/wiki?page=${p.id}${p.bookId ? `&book=${p.bookId}` : ''}`,
      })),
      more: r.results.length ? { label: `Im Wiki nach „${q}“ suchen`, to: `/wiki?q=${encodeURIComponent(q)}` } : undefined,
    };
  },
};
