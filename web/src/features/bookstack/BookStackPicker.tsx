/**
 * Auswahldialog „Aus BookStack …“ im Editor: Wiki-Seiten suchen oder im Buch auswählen
 * und als Link an der Cursorposition einfügen.
 */
import { useEffect, useState } from 'react';
import { BookOpen, FileText, Link2, Search } from 'lucide-react';
import type { BookStackItem } from '@kuvert/shared';
import { errorMessage } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Button, Checkbox, EmptyState, Input, Modal, Select, Skeleton } from '@/components/ui';
import type { LinkSourceDialogProps } from '@/modules/types';
import { useBookStackBook, useBookStackBooks, useBookStackConfig, useBookStackSearch } from './api';
import { BookStackSetup } from './BookStackSettings';
import { ItemRow } from './BookStackPage';

type Picked = { id: number; name: string; url: string };

/** Im Editor (AttachSourceDialogProps) und in der Chat-Eingabe nutzbar – gebraucht wird nur insertLink */
export function BookStackPicker({ open, onClose, insertLink }: LinkSourceDialogProps) {
  const { data: config } = useBookStackConfig();
  const ready = open && !!config?.configured;
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [bookId, setBookId] = useState<number | undefined>();
  const [selected, setSelected] = useState<Map<number, Picked>>(new Map());

  useEffect(() => {
    const t = setTimeout(() => setDebounced(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    if (open) setSelected(new Map());
  }, [open]);

  const books = useBookStackBooks(ready);
  const book = useBookStackBook(bookId, ready && !debounced);
  const result = useBookStackSearch(debounced, 'page', 1, 40, ready);

  if (!open) return null;

  const toggle = (p: Picked) =>
    setSelected((prev) => {
      const next = new Map(prev);
      if (next.has(p.id)) next.delete(p.id);
      else next.set(p.id, p);
      return next;
    });

  const insert = (pages: Picked[]) => {
    for (const p of pages) insertLink(p.name, p.url);
    onClose();
  };

  const row = (p: Picked, sub?: string) => (
    <div
      key={p.id}
      role="button"
      tabIndex={0}
      onClick={() => toggle(p)}
      onDoubleClick={() => insert([p])}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggle(p))}
      className={cn('flex cursor-pointer items-center gap-3 border-b border-border px-4 py-2.5', selected.has(p.id) ? 'bg-primary-soft' : 'hover:bg-hover')}
    >
      <span onClick={(e) => e.stopPropagation()}>
        <Checkbox checked={selected.has(p.id)} onChange={() => toggle(p)} />
      </span>
      <FileText className="h-4 w-4 shrink-0 text-primary" />
      <span className="min-w-0 flex-1 truncate text-sm">{p.name}</span>
      {sub && <span className="shrink-0 text-xs text-subtle">{sub}</span>}
    </div>
  );

  const count = selected.size;
  const pick = (i: BookStackItem): Picked => ({ id: i.id, name: i.name, url: i.url });

  return (
    <Modal
      open
      size="lg"
      onClose={onClose}
      title="Aus BookStack"
      className="h-[80vh]"
      footer={
        config?.configured ? (
          <>
            <span className="mr-auto text-xs text-muted">{count > 0 ? `${count} ausgewählt` : 'Doppelklick fügt eine Seite direkt ein'}</span>
            <Button onClick={onClose}>Abbrechen</Button>
            <Button variant="primary" icon={<Link2 className="h-4 w-4" />} disabled={count === 0} onClick={() => insert([...selected.values()])}>
              {count > 1 ? `${count} Links einfügen` : 'Link einfügen'}
            </Button>
          </>
        ) : (
          <Button onClick={onClose}>Schließen</Button>
        )
      }
    >
      {!config ? (
        <Skeleton className="h-40 w-full rounded-2xl" />
      ) : !config.configured ? (
        <BookStackSetup />
      ) : (
        <div className="-mx-5 -mb-5 -mt-1 flex h-[calc(100%+1.5rem)] flex-col">
          <div className="grid shrink-0 gap-2 border-b border-border px-4 py-2.5 sm:grid-cols-[1fr_14rem]">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
              <Input autoFocus className="pl-8" placeholder="Seiten suchen" value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
            <Select value={bookId ?? ''} disabled={!!debounced} onChange={(e) => setBookId(e.target.value ? Number(e.target.value) : undefined)}>
              <option value="">Buch wählen …</option>
              {books.data?.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </Select>
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            {debounced.length >= 2 ? (
              result.isLoading ? (
                <ListSkeleton />
              ) : result.error ? (
                <EmptyState icon={<BookOpen />} title="Suche fehlgeschlagen">
                  {errorMessage(result.error)}
                </EmptyState>
              ) : !result.data?.results.length ? (
                <EmptyState icon={<Search />} title="Keine Seiten gefunden" />
              ) : (
                result.data.results.map((i) => (
                  <ItemRow
                    key={i.id}
                    item={i}
                    active={selected.has(i.id)}
                    onClick={() => toggle(pick(i))}
                    right={
                      <span onClick={(e) => e.stopPropagation()}>
                        <Checkbox checked={selected.has(i.id)} onChange={() => toggle(pick(i))} />
                      </span>
                    }
                  />
                ))
              )
            ) : bookId ? (
              book.isLoading ? (
                <ListSkeleton />
              ) : book.error || !book.data ? (
                <EmptyState icon={<BookOpen />} title="Buch nicht verfügbar">
                  {book.error ? errorMessage(book.error) : null}
                </EmptyState>
              ) : (
                <>
                  {book.data.pages.map((p) => row(p))}
                  {book.data.chapters.flatMap((ch) => ch.pages.map((p) => row(p, ch.name)))}
                  {!book.data.pages.length && !book.data.chapters.some((c) => c.pages.length) && <EmptyState icon={<FileText />} title="Keine Seiten in diesem Buch" />}
                </>
              )
            ) : (
              <EmptyState icon={<BookOpen />} title="Wiki-Seite verlinken">
                Seite suchen oder ein Buch wählen.
              </EmptyState>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

function ListSkeleton() {
  return (
    <div className="space-y-2 p-4">
      {Array.from({ length: 6 }, (_, i) => (
        <Skeleton key={i} className="h-12 w-full" />
      ))}
    </div>
  );
}
