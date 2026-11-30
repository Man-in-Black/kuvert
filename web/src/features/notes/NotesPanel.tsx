/**
 * Notizen in der Seitenleiste rechts: Liste mit Suche, Klick öffnet die Notiz im Panel –
 * so lässt sich neben einer Mail oder einem Termin mitschreiben.
 */
import { useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ArrowLeft, Maximize2, Plus, Search, StickyNote } from 'lucide-react';
import { EmptyState, Spinner } from '@/components/ui';
import { errorMessage } from '@/lib/api';
import { useIsMobile } from '@/lib/useIsMobile';
import { closeSidePanel, isSidebarPinned } from '@/layout/side-panel-store';
import { NoteEditor } from './NoteEditor';
import { NoteRow } from './NotesPage';
import { applyNote, createNote, useNotes } from './api';

const LAST_KEY = 'kuvert.notes.panel';

function HeaderButton({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      className="rounded-md p-1.5 text-muted transition-colors hover:bg-hover hover:text-fg disabled:pointer-events-none disabled:opacity-40"
    >
      {children}
    </button>
  );
}

export default function NotesPanel() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const mobile = useIsMobile();
  const [query, setQuery] = useState('');
  const { data: notes = [], isLoading, isFetching } = useNotes(query);
  const [openId, setOpenIdState] = useState<string | null>(() => {
    try {
      return sessionStorage.getItem(LAST_KEY);
    } catch {
      return null;
    }
  });
  const [newId, setNewId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const setOpenId = (id: string | null) => {
    setOpenIdState(id);
    try {
      if (id) sessionStorage.setItem(LAST_KEY, id);
      else sessionStorage.removeItem(LAST_KEY);
    } catch {
      /* egal */
    }
  };

  const openFull = () => {
    navigate(openId ? `/notes?id=${encodeURIComponent(openId)}` : '/notes');
    if (mobile || !isSidebarPinned()) closeSidePanel();
  };

  const create = async () => {
    setCreating(true);
    try {
      const n = await createNote({});
      applyNote(qc, n);
      setNewId(n.id);
      setOpenId(n.id);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setCreating(false);
    }
  };

  if (openId) {
    return (
      <NoteEditor
        key={openId}
        id={openId}
        isNew={openId === newId}
        compact
        onDeleted={() => setOpenId(null)}
        headerStart={
          <>
            <HeaderButton label="Zur Liste" onClick={() => setOpenId(null)}>
              <ArrowLeft className="h-4 w-4" />
            </HeaderButton>
            <HeaderButton label="In Notizen öffnen" onClick={openFull}>
              <Maximize2 className="h-4 w-4" />
            </HeaderButton>
          </>
        }
      />
    );
  }

  return (
    <>
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-3">
        <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary-soft text-primary">
          <StickyNote className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1 text-sm font-semibold">Notizen</div>
        {isFetching && !isLoading && <Spinner className="h-4 w-4 shrink-0" />}
        <HeaderButton label="Neue Notiz" onClick={() => void create()} disabled={creating}>
          <Plus className="h-4 w-4" />
        </HeaderButton>
        <HeaderButton label="In Notizen öffnen" onClick={openFull}>
          <Maximize2 className="h-4 w-4" />
        </HeaderButton>
      </header>
      <div className="shrink-0 border-b border-border px-3 py-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Notizen durchsuchen"
            className="h-8 w-full rounded-lg border border-border bg-bg pl-8 pr-2 text-sm outline-none placeholder:text-subtle focus:border-primary focus:shadow-glow"
          />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {isLoading ? (
          <div className="flex justify-center p-6">
            <Spinner />
          </div>
        ) : notes.length === 0 ? (
          <EmptyState icon={<StickyNote />} title={query ? 'Keine Treffer' : 'Noch keine Notizen'} />
        ) : (
          <ul>
            {notes.map((n) => (
              <NoteRow key={n.id} note={n} dense onOpen={() => setOpenId(n.id)} />
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
