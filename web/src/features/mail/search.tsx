/**
 * Zentrale Suche: E-Mails. Mit Suchindex direkt die besten Treffer (Millisekunden),
 * ohne Index nur der Sprung in die Live-Suche beim Anbieter.
 */
import { Mail } from 'lucide-react';
import type { SearchResult } from '@kuvert/shared';
import { api } from '@/lib/api';
import { displayAddress, formatListDate } from '@/lib/utils';
import type { SearchProvider } from '@/modules/types';
import { messageUrl } from './links';

export const mailSearch: SearchProvider = {
  id: 'mail',
  label: 'E-Mails',
  order: 10,
  async search(q, { signal, features }) {
    const all = `/mail/search?q=${encodeURIComponent(q)}`;
    if (!features.search) return { hits: [], more: { label: `In E-Mails nach „${q}“ suchen`, to: all } };
    const r = await api<SearchResult>('/search/query', { query: { q, limit: 6 }, signal });
    return {
      title: `E-Mails · ${r.total.toLocaleString('de-DE')} Treffer in ${r.processingTimeMs} ms`,
      hits: r.items.map((m) => ({
        id: `${m.accountId}-${m.folderId}-${m.id}`,
        label: m.subject || '(ohne Betreff)',
        highlight: m.highlight?.subject,
        hint: `${displayAddress(m.from)} · ${formatListDate(m.date)}`,
        icon: <Mail />,
        to: messageUrl({ accountId: m.accountId, folderId: m.folderId, id: m.id }),
      })),
      more: r.items.length ? { to: all } : undefined,
    };
  },
};
