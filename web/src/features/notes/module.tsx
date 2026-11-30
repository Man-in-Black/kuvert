/**
 * Notizen: eigener Bereich, Panel in der Seitenleiste rechts, zentrale Suche,
 * „Als Notiz speichern“ an E-Mails und Abgleich über Server-Ereignisse.
 */
import { lazy, Suspense } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { StickyNote } from 'lucide-react';
import type { WebModule } from '@/modules/types';
import { Spinner } from '@/components/ui';
import { useServerEvent } from '@/lib/events';
import { CLIENT_ID, noteKey } from './api';
import { MailNoteAction } from './MailNoteAction';
import { notesSearch } from './search';

const NotesPage = lazy(() => import('./NotesPage'));
const NotesPanel = lazy(() => import('./NotesPanel'));

const Fallback = () => (
  <div className="flex h-full items-center justify-center">
    <Spinner />
  </div>
);

function NotesRoute() {
  return (
    <Suspense fallback={<Fallback />}>
      <NotesPage />
    </Suspense>
  );
}

function NotesPanelLazy() {
  return (
    <Suspense fallback={<Fallback />}>
      <NotesPanel />
    </Suspense>
  );
}

/** Änderungen aus anderen Fenstern/Geräten übernehmen (eigene kennt der Cache schon) */
function NotesSync() {
  const qc = useQueryClient();
  useServerEvent('notes.changed', (e) => {
    if (e.clientId === CLIENT_ID) return;
    void qc.invalidateQueries({ queryKey: ['notes', 'list'] });
    if (e.removed) qc.removeQueries({ queryKey: noteKey(e.id) });
    else void qc.invalidateQueries({ queryKey: noteKey(e.id) });
  });
  return null;
}

const mod: WebModule = {
  id: 'notes',
  feature: 'notes',
  nav: [{ path: 'notes', label: 'Notizen', icon: StickyNote, order: 41 }],
  routes: [{ path: 'notes/*', element: <NotesRoute /> }],
  sidePanels: [
    {
      id: 'notes',
      label: 'Notizen',
      icon: StickyNote,
      order: 35,
      component: NotesPanelLazy,
      keywords: 'notizen notiz notizbuch mitschreiben',
    },
  ],
  search: [notesSearch],
  messageActions: [MailNoteAction],
  services: [NotesSync],
};

export default mod;
