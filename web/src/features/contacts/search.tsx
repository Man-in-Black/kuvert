/** Zentrale Suche: Kontakte aus allen Adressbüchern (Konten und Kontaktquellen) */
import { UserRound } from 'lucide-react';
import type { Contact } from '@kuvert/shared';
import { api } from '@/lib/api';
import { markTerms, rankLocal, searchTerms } from '@/lib/search-match';
import type { SearchProvider } from '@/modules/types';
import { contactKey } from './api';

export const contactsSearch: SearchProvider = {
  id: 'contacts',
  label: 'Kontakte',
  order: 20,
  async search(q, { signal }) {
    const r = await api<{ items: Contact[] }>('/contacts', { query: { search: q, limit: 10 }, signal });
    const terms = searchTerms(q);
    const best = rankLocal(r.items, q, (c) => [c.displayName, c.company, c.jobTitle, ...c.emails.map((e) => e.address), ...c.phones.map((p) => p.number)], 6);
    // Anbieter suchen teils unscharf (z. B. nur im Namen) – was lokal nicht passt, trotzdem zeigen
    const hits = best.length ? best : r.items.slice(0, 6);
    return {
      hits: hits.map((c) => ({
        id: contactKey(c),
        label: c.displayName || c.emails[0]?.address || '(ohne Namen)',
        highlight: markTerms(c.displayName, terms),
        hint: [c.company, c.emails[0]?.address ?? c.phones[0]?.number].filter(Boolean).join(' · ') || undefined,
        icon: <UserRound />,
        to: `/contacts?q=${encodeURIComponent(c.displayName || q)}&id=${encodeURIComponent(contactKey(c))}`,
      })),
      more: r.items.length > hits.length ? { label: `Alle Kontakte zu „${q}“`, to: `/contacts?q=${encodeURIComponent(q)}` } : undefined,
    };
  },
};
