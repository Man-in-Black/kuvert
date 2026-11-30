/** Zentrale Suche: Dokumente in Paperless-ngx (Volltext inkl. OCR) */
import { format } from 'date-fns';
import { de } from 'date-fns/locale';
import { FileText } from 'lucide-react';
import type { PaperlessSearchResult } from '@kuvert/shared';
import { api } from '@/lib/api';
import { markTerms, searchTerms } from '@/lib/search-match';
import type { SearchProvider } from '@/modules/types';

export const paperlessSearch: SearchProvider = {
  id: 'paperless',
  label: 'Paperless',
  order: 50,
  minLength: 3,
  async search(q, { signal }) {
    const r = await api<PaperlessSearchResult>('/paperless/documents', { query: { q, pageSize: 5 }, signal });
    const terms = searchTerms(q);
    return {
      title: `Paperless · ${r.count.toLocaleString('de-DE')} ${r.count === 1 ? 'Dokument' : 'Dokumente'}`,
      hits: r.results.map((d) => ({
        id: String(d.id),
        label: d.title || d.originalFileName || `Dokument ${d.id}`,
        highlight: markTerms(d.title, terms),
        hint: d.created ? format(new Date(d.created), 'd. MMM yyyy', { locale: de }) : undefined,
        icon: <FileText />,
        to: `/paperless?q=${encodeURIComponent(q)}&id=${d.id}`,
      })),
      more: r.count > r.results.length ? { to: `/paperless?q=${encodeURIComponent(q)}` } : undefined,
    };
  },
};
