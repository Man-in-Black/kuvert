/** Zentrale Suche: Telefonbuch der 3CX-Anlage */
import { Phone } from 'lucide-react';
import type { ThreeCxContact } from '@kuvert/shared';
import { api } from '@/lib/api';
import { markTerms, searchTerms } from '@/lib/search-match';
import type { SearchProvider } from '@/modules/types';

export const phonebookSearch: SearchProvider = {
  id: 'phonebook',
  label: 'Telefonbuch',
  order: 25,
  async search(q, { signal }) {
    const items = await api<ThreeCxContact[]>('/threecx/contacts', { query: { q }, signal });
    const terms = searchTerms(q);
    return items.slice(0, 4).map((c) => ({
      id: String(c.id),
      label: c.name,
      highlight: markTerms(c.name, terms),
      hint: [c.company, c.phones[0]?.number].filter(Boolean).join(' · ') || undefined,
      icon: <Phone />,
      to: `/phone?tab=contacts&q=${encodeURIComponent(c.name)}`,
    }));
  },
};
