/**
 * Notizen: links die Liste (angeheftete zuerst, dann zuletzt bearbeitet) mit Suche,
 * rechts der Editor. Mobil wechselt die Ansicht zwischen Liste und Notiz.
 * Direktlink: /notes?id=<id>
 */
import { useEffect, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { format, isThisYear, isToday } from 'date-fns';
import { de } from 'date-fns/locale';
import { ArrowLeft, Copy, Mail, NotebookPen, Pin, PinOff, Plus, Search, StickyNote, Trash2, X } from 'lucide-react';
import type { NoteSummary } from '@kuvert/shared';
import { Button, EmptyState, IconButton, Spinner, copyText, useConfirm, useContextMenu, type MenuItem } from '@/components/ui';
import { errorMessage } from '@/lib/api';
import { cn } from '@/lib/utils';
import { useIsMobile } from '@/lib/useIsMobile';
import { messageUrl } from '@/features/mail/links';
import { NoteEditor } from './NoteEditor';
import { applyNote, createNote, deleteNote, noteColorHex, noteTitle, removeNoteFromCache, updateNote, useNotes } from './api';

export function noteDate(iso: string): string {
  const d = new Date(iso);
  if (isToday(d)) return format(d, 'HH:mm');
  return format(d, isThisYear(d) ? 'd. MMM' : 'd. MMM yyyy', { locale: de });
}

export default function NotesPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const [params, setParams] = useSearchParams();
  const selected = params.get('id');
  const [query, setQuery] = useState('');
  const { data: notes = [], isLoading, isFetching } = useNotes(query);
  const [newId, setNewId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const { confirm, dialog } = useConfirm();
  const ctx = useContextMenu();

  const select = (id: string | null) => setParams(id ? { id } : {}, { replace: !isMobile });

  // Desktop: ohne Auswahl die oberste Notiz öffnen
  useEffect(() => {
    if (!isMobile && !selected && !query && notes.length) select(notes[0]!.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMobile, selected, notes.length]);

  const create = async () => {
    setCreating(true);
    try {
      const n = await createNote({});
      applyNote(qc, n);
      setQuery('');
      setNewId(n.id);
      setParams({ id: n.id });
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setCreating(false);
    }
  };

  const togglePin = async (n: NoteSummary) => {
    try {
      const saved = await updateNote(n.id, { pinned: !n.pinned });
      applyNote(qc, saved);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const remove = async (n: NoteSummary) => {
    if (!(await confirm(`Notiz „${noteTitle(n)}“ löschen?`, { danger: true }))) return;
    try {
      await deleteNote(n.id);
      removeNoteFromCache(qc, n.id);
      toast.success('Notiz gelöscht');
      if (selected === n.id) select(null);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const menu = (n: NoteSummary): MenuItem[] => {
    const r = n.mailRef;
    return [
      { label: n.pinned ? 'Lösen' : 'Anheften', icon: n.pinned ? <PinOff /> : <Pin />, onClick: () => void togglePin(n) },
      ...(r ? [{ label: 'Zugehörige E-Mail öffnen', icon: <Mail />, onClick: () => navigate(messageUrl({ accountId: r.accountId, folderId: r.folderId, id: r.messageId })) }] : []),
      { label: 'Titel kopieren', icon: <Copy />, onClick: () => void copyText(noteTitle(n), 'Titel kopiert') },
      { divider: true, label: '' },
      { label: 'Löschen', icon: <Trash2 />, danger: true, onClick: () => void remove(n) },
    ];
  };

  const pinned = notes.filter((n) => n.pinned);
  const others = notes.filter((n) => !n.pinned);
  const showList = !isMobile || !selected;
  const showEditor = !isMobile || !!selected;

  const renderGroup = (label: string | null, items: NoteSummary[]) =>
    items.length > 0 && (
      <div className="py-1">
        {label && <div className="px-4 pb-1 pt-2 text-xs font-semibold uppercase tracking-wide text-muted">{label}</div>}
        <ul>
          {items.map((n) => (
            <NoteRow key={n.id} note={n} active={n.id === selected} onOpen={() => setParams({ id: n.id })} onContextMenu={(e) => ctx.open(e, () => menu(n))} />
          ))}
        </ul>
      </div>
    );

  return (
    <div className="relative flex h-full overflow-hidden">
      {showList && (
        <aside className={cn('flex min-h-0 flex-col border-border bg-surface', isMobile ? 'flex-1' : 'w-80 shrink-0 border-r')}>
          <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-3">
            <h1 className="min-w-0 flex-1 truncate text-base font-semibold md:text-lg">Notizen</h1>
            {isFetching && !isLoading && <Spinner className="h-4 w-4 shrink-0" />}
            <Button size="sm" variant="primary" icon={<Plus className="h-4 w-4" />} loading={creating} onClick={() => void create()}>
              Neu
            </Button>
          </header>
          <div className="shrink-0 border-b border-border px-3 py-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Notizen durchsuchen"
                className="h-8 w-full rounded-lg border border-border bg-bg pl-8 pr-7 text-sm outline-none placeholder:text-subtle focus:border-primary focus:shadow-glow"
              />
              {query && (
                <button type="button" aria-label="Suche leeren" className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted hover:text-fg" onClick={() => setQuery('')}>
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            {isLoading ? (
              <div className="flex justify-center p-6">
                <Spinner />
              </div>
            ) : notes.length === 0 ? (
              <EmptyState icon={<StickyNote />} title={query ? 'Keine Treffer' : 'Noch keine Notizen'}>
                {query ? 'Versuche einen anderen Suchbegriff.' : 'Lege mit „Neu“ deine erste Notiz an.'}
              </EmptyState>
            ) : (
              <>
                {renderGroup(pinned.length ? 'Angeheftet' : null, pinned)}
                {renderGroup(pinned.length && others.length ? 'Weitere' : null, others)}
              </>
            )}
          </div>
        </aside>
      )}

      {showEditor && (
        <section className="flex min-w-0 flex-1 flex-col bg-bg">
          {selected ? (
            <NoteEditor
              key={selected}
              id={selected}
              isNew={selected === newId}
              onDeleted={() => select(null)}
              headerStart={
                isMobile && (
                  <IconButton label="Zurück" size="icon-sm" onClick={() => navigate(-1)}>
                    <ArrowLeft className="h-4 w-4" />
                  </IconButton>
                )
              }
            />
          ) : (
            <EmptyState icon={<NotebookPen />} title="Keine Notiz ausgewählt">
              Wähle links eine Notiz oder lege eine neue an.
            </EmptyState>
          )}
        </section>
      )}
      {dialog}
      {ctx.menu}
    </div>
  );
}

export function NoteRow({
  note: n,
  active,
  onOpen,
  onContextMenu,
  dense,
}: {
  note: NoteSummary;
  active?: boolean;
  onOpen: () => void;
  onContextMenu?: (e: ReactMouseEvent) => void;
  dense?: boolean;
}) {
  const accent = noteColorHex(n.color);
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        onContextMenu={onContextMenu}
        className={cn(
          'relative flex w-full flex-col gap-0.5 border-b border-border/60 text-left transition-colors hover:bg-hover',
          dense ? 'px-3 py-2' : 'px-4 py-2.5',
          active && 'bg-primary-soft hover:bg-primary-soft',
        )}
      >
        {accent && <span className="absolute inset-y-1.5 left-0 w-[3px] rounded-r-full" style={{ background: accent }} />}
        <span className="flex min-w-0 items-center gap-1.5">
          {n.pinned && <Pin className="h-3 w-3 shrink-0 text-primary" />}
          <span className={cn('min-w-0 flex-1 truncate text-sm font-medium', !n.title.trim() && 'text-muted')}>{noteTitle(n)}</span>
          <span className="shrink-0 text-xs text-subtle">{noteDate(n.updatedAt)}</span>
        </span>
        {n.excerpt && <span className="line-clamp-2 text-xs text-muted">{n.excerpt}</span>}
        {n.mailRef && (
          <span className="flex min-w-0 items-center gap-1 text-xs text-subtle">
            <Mail className="h-3 w-3 shrink-0" />
            <span className="truncate">{n.mailRef.from ?? n.mailRef.subject ?? 'E-Mail'}</span>
          </span>
        )}
      </button>
    </li>
  );
}
