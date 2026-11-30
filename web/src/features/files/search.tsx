/** Zentrale Suche: Dateien und Ordner in allen Cloud-Speichern (OneDrive, Google Drive, Nextcloud …) */
import { createElement } from 'react';
import { format } from 'date-fns';
import { de } from 'date-fns/locale';
import type { AccountInfo, StorageItem } from '@kuvert/shared';
import { api } from '@/lib/api';
import { qk } from '@/lib/queries';
import { formatSize } from '@/lib/utils';
import { markTerms, searchTerms } from '@/lib/search-match';
import type { SearchProvider } from '@/modules/types';
import { fileIcon } from './browser';

export const filesSearch: SearchProvider = {
  id: 'files',
  label: 'Dateien',
  order: 70,
  minLength: 3,
  async search(q, { qc, signal }) {
    const accounts = (await qc.fetchQuery({ queryKey: qk.accounts, queryFn: () => api<AccountInfo[]>('/accounts'), staleTime: 30_000 })).filter(
      (a) => a.enabled && a.capabilities.includes('storage'),
    );
    const lists = await Promise.all(
      accounts.map((a) =>
        api<StorageItem[]>(`/storage/accounts/${encodeURIComponent(a.id)}/items`, { query: { search: q }, signal })
          .then((items) => items.map((i) => ({ ...i, accountId: a.id, accountName: a.name })))
          .catch(() => []),
      ),
    );
    const terms = searchTerms(q);
    const multi = accounts.length > 1;
    return lists
      .flat()
      .slice(0, 6)
      .map((i) => ({
        id: `${i.accountId}|${i.id}`,
        label: i.name,
        highlight: markTerms(i.name, terms),
        hint: [multi ? i.accountName : null, i.isFolder ? 'Ordner' : formatSize(i.size), i.modified ? format(new Date(i.modified), 'd. MMM yyyy', { locale: de }) : null]
          .filter(Boolean)
          .join(' · '),
        icon: createElement(fileIcon(i).icon),
        to: `/files?${new URLSearchParams({ acc: i.accountId, q: i.name }).toString()}`,
      }));
  },
};
