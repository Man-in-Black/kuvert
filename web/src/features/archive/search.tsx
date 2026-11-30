/** Zentrale Suche: Mail-Archiv (mailarchiver) */
import { Archive } from 'lucide-react';
import type { ArchiverSearchResult } from '@kuvert/shared';
import { api } from '@/lib/api';
import { formatListDate } from '@/lib/utils';
import { markTerms, searchTerms } from '@/lib/search-match';
import type { SearchProvider } from '@/modules/types';

export const archiveSearch: SearchProvider = {
  id: 'archive',
  label: 'Mail-Archiv',
  order: 55,
  minLength: 3,
  async search(q, { signal }) {
    const r = await api<ArchiverSearchResult>('/mailarchiver/emails', { query: { q, pageSize: 5 }, signal });
    const terms = searchTerms(q);
    return {
      title: `Mail-Archiv · ${r.totalItems.toLocaleString('de-DE')} Treffer`,
      hits: r.items.map((m) => ({
        id: String(m.id),
        label: m.subject || '(ohne Betreff)',
        highlight: markTerms(m.subject, terms),
        hint: `${(m.isOutgoing ? m.to : m.from).replace(/\s*<[^>]*>/, '')} · ${formatListDate(m.sentDate)}`,
        icon: <Archive />,
        to: `/archive?q=${encodeURIComponent(q)}&id=${m.id}`,
      })),
      more: r.totalItems > r.items.length ? { to: `/archive?q=${encodeURIComponent(q)}` } : undefined,
    };
  },
};
