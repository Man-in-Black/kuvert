/** Zentrale Suche: offene Aufgaben aller Listen */
import { format } from 'date-fns';
import { de } from 'date-fns/locale';
import { CheckSquare } from 'lucide-react';
import type { Task, TaskList } from '@kuvert/shared';
import { api } from '@/lib/api';
import { markTerms, rankLocal, searchTerms } from '@/lib/search-match';
import type { SearchProvider } from '@/modules/types';
import { dueDate, itemsKey } from './api';

/** Mehr Listen nicht durchsuchen – jede Liste ist eine eigene Abfrage beim Anbieter */
const MAX_LISTS = 30;

export const tasksSearch: SearchProvider = {
  id: 'tasks',
  label: 'Aufgaben',
  order: 35,
  async search(q, { qc }) {
    const { lists } = await qc.fetchQuery({
      queryKey: ['tasks', 'lists'],
      queryFn: () => api<{ lists: TaskList[] }>('/tasks/lists'),
      staleTime: 5 * 60_000,
    });
    const chunks = await Promise.all(
      lists.slice(0, MAX_LISTS).map((l) =>
        qc
          .fetchQuery({
            queryKey: itemsKey(l.accountId, l.id, false),
            queryFn: () => api<Task[]>('/tasks', { query: { accountId: l.accountId, listId: l.id, showCompleted: false } }),
            staleTime: 60_000,
          })
          .then((items) => items.map((t) => ({ task: { ...t, accountId: t.accountId || l.accountId, listId: t.listId || l.id }, list: l })))
          .catch(() => []),
      ),
    );
    const terms = searchTerms(q);
    const open = chunks.flat().filter((x) => !x.task.completed);
    return rankLocal(open, q, ({ task, list }) => [task.title, task.notes, list.name], 5).map(({ task, list }) => {
      const due = dueDate(task);
      return {
        id: `${task.accountId}|${task.listId}|${task.id}`,
        label: task.title || '(ohne Titel)',
        highlight: markTerms(task.title, terms),
        hint: [list.name, due ? `fällig ${format(new Date(`${due}T12:00:00`), 'd. MMM', { locale: de })}` : null].filter(Boolean).join(' · '),
        icon: <CheckSquare />,
        to: `/tasks?${new URLSearchParams({ acc: task.accountId, list: task.listId, task: task.id }).toString()}`,
      };
    });
  },
};
