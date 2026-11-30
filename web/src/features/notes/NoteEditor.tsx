/**
 * Bearbeiten einer Notiz: Titel + formatierter Text, speichert automatisch kurz nach der letzten
 * Eingabe (und beim Verlassen). Änderungen aus anderen Fenstern werden übernommen, solange hier
 * nichts Ungespeichertes ansteht.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Copy, Mail, MoreHorizontal, Palette, Pin, PinOff, Trash2 } from 'lucide-react';
import type { Note, NoteColor, NoteInput } from '@kuvert/shared';
import { NOTE_COLORS } from '@kuvert/shared';
import { Dropdown, EmptyState, IconButton, Spinner, copyText, useConfirm, type MenuItem } from '@/components/ui';
import { RichEditor } from '@/components/editor/RichEditor';
import { errorMessage } from '@/lib/api';
import { cn } from '@/lib/utils';
import { messageUrl } from '@/features/mail/links';
import { NOTE_COLOR_INFO, applyNote, deleteNote, noteColorHex, removeNoteFromCache, updateNote, useNote } from './api';

const SAVE_DELAY = 800;

/** Leer = kein Titel und kein sichtbarer Text/Bild */
function isBlank(title: string, html: string): boolean {
  return !title.trim() && !/<img\b/i.test(html) && !html.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, '').trim();
}

export function NoteEditor({
  id,
  isNew,
  onDeleted,
  headerStart,
  compact,
}: {
  id: string;
  /** Gerade angelegt: bleibt sie leer, wird sie beim Verlassen wieder gelöscht */
  isNew?: boolean;
  onDeleted?: () => void;
  /** Zusätzliche Elemente links im Kopf (z. B. Zurück-Knopf) */
  headerStart?: ReactNode;
  /** Schmale Darstellung (Seitenleiste) */
  compact?: boolean;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { data: note, isLoading, error } = useNote(id);
  const { confirm, dialog } = useConfirm();

  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const loaded = useRef(false);
  /** Zuletzt gespeicherter Stand – Abweichung = ungespeichert */
  const saved = useRef({ title: '', content: '' });
  const latest = useRef({ title: '', content: '' });
  latest.current = { title, content };
  const timer = useRef<number | undefined>(undefined);
  const deleted = useRef(false);
  const editorBox = useRef<HTMLDivElement>(null);

  const dirty = () => latest.current.title !== saved.current.title || latest.current.content !== saved.current.content;

  // Inhalt übernehmen: beim ersten Laden und bei fremden Änderungen, solange lokal nichts offen ist
  useEffect(() => {
    if (!note) return;
    if (loaded.current && dirty()) return;
    if (loaded.current && note.title === saved.current.title && note.content === saved.current.content) return;
    loaded.current = true;
    saved.current = { title: note.title, content: note.content };
    setTitle(note.title);
    setContent(note.content);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note]);

  const save = useCallback(async () => {
    window.clearTimeout(timer.current);
    if (deleted.current || !loaded.current || !dirty()) return;
    const snap = { ...latest.current };
    const patch: NoteInput = {};
    if (snap.title !== saved.current.title) patch.title = snap.title;
    if (snap.content !== saved.current.content) patch.content = snap.content;
    setStatus('saving');
    try {
      const n = await updateNote(id, patch);
      // Lokalen Stand (Titel ungetrimmt) als gespeichert merken, sonst springt der Cursor beim Tippen von Leerzeichen
      saved.current = snap;
      applyNote(qc, { ...n, title: snap.title, content: snap.content });
      setStatus(dirty() ? 'idle' : 'saved');
    } catch (err) {
      setStatus('error');
      toast.error(`Notiz nicht gespeichert: ${errorMessage(err)}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, qc]);

  const schedule = () => {
    window.clearTimeout(timer.current);
    setStatus('idle');
    timer.current = window.setTimeout(() => void save(), SAVE_DELAY);
  };

  // Beim Verlassen: Offenes speichern bzw. leere neue Notiz wieder entfernen
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
      if (deleted.current || !loaded.current) return;
      if (isNew && isBlank(latest.current.title, latest.current.content)) {
        removeNoteFromCache(qc, id);
        void deleteNote(id).catch(() => undefined);
        return;
      }
      void save();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Fenster schließen/neu laden: letzte Änderung noch absenden
  useEffect(() => {
    const flush = () => {
      if (dirty()) void save();
    };
    window.addEventListener('beforeunload', flush);
    document.addEventListener('visibilitychange', flush);
    return () => {
      window.removeEventListener('beforeunload', flush);
      document.removeEventListener('visibilitychange', flush);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [save]);

  const patchMeta = async (input: NoteInput, what: string) => {
    try {
      const n = await updateNote(id, input);
      applyNote(qc, { ...n, title: latest.current.title, content: latest.current.content });
      toast.success(what, { duration: 1500 });
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const remove = async () => {
    if (!(await confirm('Notiz löschen?', { danger: true }))) return;
    try {
      deleted.current = true;
      window.clearTimeout(timer.current);
      await deleteNote(id);
      removeNoteFromCache(qc, id);
      toast.success('Notiz gelöscht');
      onDeleted?.();
    } catch (err) {
      deleted.current = false;
      toast.error(errorMessage(err));
    }
  };

  if (isLoading) {
    return (
      <div className="flex flex-1 justify-center p-8">
        <Spinner />
      </div>
    );
  }
  if (error || !note) {
    return <EmptyState title="Notiz nicht gefunden">{error ? errorMessage(error) : null}</EmptyState>;
  }

  const n: Note = note;
  const colorItems: MenuItem[] = [
    { label: 'Keine Farbe', checked: !n.color, onClick: () => void patchMeta({ color: null }, 'Farbe entfernt') },
    ...NOTE_COLORS.map((c: NoteColor) => ({
      label: NOTE_COLOR_INFO[c].label,
      icon: <span className="block h-3 w-3 rounded-full" style={{ background: NOTE_COLOR_INFO[c].hex }} />,
      checked: n.color === c,
      onClick: () => void patchMeta({ color: c }, 'Farbe gesetzt'),
    })),
  ];
  const r = n.mailRef;
  const moreItems: MenuItem[] = [
    ...(compact ? [{ label: 'Farbe …', icon: <Palette />, disabled: true }, ...colorItems, { divider: true, label: '' }] : []),
    ...(r ? [{ label: 'Zugehörige E-Mail öffnen', icon: <Mail />, onClick: () => navigate(messageUrl({ accountId: r.accountId, folderId: r.folderId, id: r.messageId })) }] : []),
    { label: 'Titel kopieren', icon: <Copy />, onClick: () => void copyText(latest.current.title || 'Notiz', 'Titel kopiert') },
    { divider: true, label: '' },
    { label: 'Löschen', icon: <Trash2 />, danger: true, onClick: () => void remove() },
  ];
  const accent = noteColorHex(n.color);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className={cn('flex h-14 shrink-0 items-center gap-1.5 border-b border-border bg-surface', compact ? 'px-2' : 'px-3 md:px-5')}>
        {headerStart}
        {accent && <span className="h-3 w-3 shrink-0 rounded-full" style={{ background: accent }} />}
        <span className="min-w-0 flex-1 truncate text-xs text-muted">
          {status === 'saving' ? 'Speichert …' : status === 'saved' ? 'Gespeichert' : status === 'error' ? 'Nicht gespeichert' : `Geändert ${new Date(n.updatedAt).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })}`}
        </span>
        <IconButton label={n.pinned ? 'Lösen' : 'Anheften'} size="icon-sm" onClick={() => void patchMeta({ pinned: !n.pinned }, n.pinned ? 'Gelöst' : 'Angeheftet')}>
          {n.pinned ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />}
        </IconButton>
        {!compact && (
          <Dropdown
            align="right"
            trigger={
              <IconButton label="Farbe" size="icon-sm">
                <Palette className="h-4 w-4" />
              </IconButton>
            }
            items={colorItems}
          />
        )}
        <Dropdown
          align="right"
          trigger={
            <IconButton label="Weitere Aktionen" size="icon-sm">
              <MoreHorizontal className="h-4 w-4" />
            </IconButton>
          }
          items={moreItems}
        />
      </header>
      <div className={cn('flex min-h-0 flex-1 flex-col', !compact && 'mx-auto w-full max-w-4xl')}>
        <input
          value={title}
          onChange={(e) => {
            setTitle(e.target.value);
            schedule();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              editorBox.current?.querySelector<HTMLElement>('.ProseMirror')?.focus();
            }
          }}
          autoFocus={isNew}
          placeholder="Titel"
          maxLength={500}
          className={cn('shrink-0 bg-transparent font-semibold outline-none placeholder:text-subtle', compact ? 'px-3 pt-3 text-base' : 'px-4 pt-5 text-xl md:px-6')}
        />
        {r && (
          <button
            type="button"
            onClick={() => navigate(messageUrl({ accountId: r.accountId, folderId: r.folderId, id: r.messageId }))}
            className={cn('mt-1 flex min-w-0 items-center gap-1.5 self-start text-xs text-muted hover:text-primary', compact ? 'mx-3' : 'mx-4 md:mx-6')}
            title="E-Mail öffnen"
          >
            <Mail className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {r.subject || 'E-Mail'}
              {r.from ? ` · ${r.from}` : ''}
            </span>
          </button>
        )}
        <div ref={editorBox} className="flex min-h-0 flex-1 flex-col pt-2">
          <RichEditor
            value={content}
            onChange={(html) => {
              setContent(html);
              schedule();
            }}
            placeholder="Notiz schreiben …"
            imageMode="dataurl"
            minimal={compact}
            minHeight={compact ? 160 : 300}
            className={cn('min-h-0 flex-1', compact ? '[&_.ProseMirror]:px-3' : '[&_.ProseMirror]:px-4 md:[&_.ProseMirror]:px-6')}
          />
        </div>
      </div>
      {dialog}
    </div>
  );
}
