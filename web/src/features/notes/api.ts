/** Datenzugriff für Notizen. Alle Query-Keys beginnen mit 'notes'. */
import { keepPreviousData, useQuery, type QueryClient } from '@tanstack/react-query';
import type { Note, NoteColor, NoteInput, NoteSummary } from '@kuvert/shared';
import { api } from '@/lib/api';

/** Kennung dieses Browser-Tabs: eigene Änderungen kommen per Server-Ereignis zurück und werden dann ignoriert */
export const CLIENT_ID = Math.random().toString(36).slice(2, 12);

export const notesKey = (q = '') => ['notes', 'list', q.trim()] as const;
export const noteKey = (id: string) => ['notes', 'item', id] as const;

export function useNotes(q = '') {
  const query = q.trim();
  return useQuery({
    queryKey: notesKey(query),
    queryFn: () => api<NoteSummary[]>('/notes', { query: query ? { q: query } : undefined }),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
}

export function useNote(id: string | null) {
  return useQuery({
    queryKey: noteKey(id ?? ''),
    queryFn: () => api<Note>(`/notes/${encodeURIComponent(id!)}`),
    enabled: !!id,
    staleTime: Infinity,
  });
}

export function createNote(input: NoteInput) {
  return api<Note>('/notes', { method: 'POST', body: { ...input, clientId: CLIENT_ID } });
}

export function updateNote(id: string, input: NoteInput) {
  return api<Note>(`/notes/${encodeURIComponent(id)}`, { method: 'PATCH', body: { ...input, clientId: CLIENT_ID } });
}

export function deleteNote(id: string) {
  return api(`/notes/${encodeURIComponent(id)}`, { method: 'DELETE', query: { clientId: CLIENT_ID } });
}

/** Gespeicherte Notiz in alle Caches übernehmen (Liste ohne Neuladen aktuell halten) */
export function applyNote(qc: QueryClient, note: Note) {
  qc.setQueryData(noteKey(note.id), note);
  const { content: _content, ...summary } = note;
  qc.setQueriesData<NoteSummary[]>({ queryKey: ['notes', 'list'] }, (old) => {
    if (!old) return old;
    const rest = old.filter((n) => n.id !== note.id);
    return sortNotes([summary, ...rest]);
  });
  // Suchtreffer können sich durch die Änderung verschieben
  void qc.invalidateQueries({ queryKey: ['notes', 'list'], predicate: (q) => q.queryKey[2] !== '', refetchType: 'none' });
}

export function removeNoteFromCache(qc: QueryClient, id: string) {
  qc.removeQueries({ queryKey: noteKey(id) });
  qc.setQueriesData<NoteSummary[]>({ queryKey: ['notes', 'list'] }, (old) => old?.filter((n) => n.id !== id));
}

export function sortNotes(notes: NoteSummary[]): NoteSummary[] {
  return [...notes].sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.updatedAt.localeCompare(a.updatedAt)));
}

export function noteTitle(n: Pick<NoteSummary, 'title' | 'excerpt'>): string {
  return n.title.trim() || n.excerpt.split('\n')[0]?.slice(0, 80).trim() || 'Neue Notiz';
}

/* ───────────── Farben ───────────── */

export const NOTE_COLOR_INFO: Record<NoteColor, { label: string; hex: string }> = {
  yellow: { label: 'Gelb', hex: '#eab308' },
  green: { label: 'Grün', hex: '#22c55e' },
  blue: { label: 'Blau', hex: '#3b82f6' },
  purple: { label: 'Lila', hex: '#a855f7' },
  pink: { label: 'Rosa', hex: '#ec4899' },
  gray: { label: 'Grau', hex: '#6b7280' },
};

export const noteColorHex = (c: NoteColor | null | undefined) => (c ? NOTE_COLOR_INFO[c]?.hex : undefined);
