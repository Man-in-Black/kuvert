/**
 * Bereich „Wiki“ (BookStack): Bücher durchblättern, im Wiki suchen und Seiten lesen,
 * Seiten per Mail weitergeben (Link oder Inhalt).
 * Zustand steckt in der URL: /wiki?book=3&page=42 bzw. /wiki?q=VPN&type=page&p=2
 */
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { ArrowLeft, BookOpen, ChevronDown, ChevronLeft, ChevronRight, Copy, ExternalLink, FileText, FolderOpen, Library, Link2, Mail, MessagesSquare, Search, X } from 'lucide-react';
import type { BookStackItem, BookStackItemType, BookStackPage as Page } from '@kuvert/shared';
import { errorMessage } from '@/lib/api';
import { useFeature } from '@/lib/queries';
import { cn, escapeHtml } from '@/lib/utils';
import { Badge, Button, Card, Dropdown, EmptyState, IconButton, Input, Select, Skeleton } from '@/components/ui';
import { openCompose } from '@/features/mail/compose-api';
import { sanitizeFragment } from '@/features/mail/sanitize';
import { TYPE_LABEL, useBookStackBook, useBookStackBooks, useBookStackConfig, useBookStackPage, useBookStackSearch } from './api';
import { BookStackSetup } from './BookStackSettings';
import './bookstack.css';

// Chat-Dialog erst beim Öffnen nachladen (Chat-Modul kann abgeschaltet sein)
const SendToChatLazy = lazy(() => import('@/features/chat/SendToChatDialog').then((m) => ({ default: m.SendToChatDialog })));

const PAGE_SIZE = 25;

export function formatDate(iso: string | null | undefined) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

export function BookStackPage() {
  const { data: config, isLoading } = useBookStackConfig();
  if (isLoading) {
    return (
      <div className="p-8">
        <Skeleton className="h-40 w-full rounded-2xl" />
      </div>
    );
  }
  if (!config?.enabled) {
    return <EmptyState icon={<BookOpen />} title="BookStack nicht aktiviert">Die Anbindung an BookStack wurde vom Administrator deaktiviert.</EmptyState>;
  }
  if (!config.configured) {
    return (
      <div className="flex h-full items-center justify-center overflow-auto p-6">
        <Card className="w-full max-w-lg animate-scale-in" bodyClassName="p-7">
          <BookStackSetup />
        </Card>
      </div>
    );
  }
  return <WikiBrowser />;
}

/* ───────────────────────────── Browser ───────────────────────────── */

function WikiBrowser() {
  const [params, setParams] = useSearchParams();
  const num = (k: string) => (params.get(k) && /^\d+$/.test(params.get(k)!) ? Number(params.get(k)) : undefined);
  const q = params.get('q') ?? '';
  const type = (['page', 'chapter', 'book'] as const).find((t) => t === params.get('type'));
  const resultPage = Math.max(1, num('p') ?? 1);
  const bookId = num('book');
  const pageId = num('page');

  const set = (patch: Record<string, string | number | undefined | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === null || v === '') next.delete(k);
      else next.set(k, String(v));
    }
    setParams(next, { replace: false });
  };

  const [input, setInput] = useState(q);
  useEffect(() => setInput(q), [q]);
  useEffect(() => {
    if (input.trim() === q) return;
    const t = setTimeout(() => {
      const next = new URLSearchParams(params);
      if (input.trim()) next.set('q', input.trim());
      else next.delete('q');
      next.delete('p');
      setParams(next, { replace: true });
    }, 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [input]);

  const books = useBookStackBooks(true);
  const [showBooks, setShowBooks] = useState(false);

  /** Treffer öffnen: Seite → Leseansicht, Buch → Inhalt, Kapitel → Buch */
  const openItem = (item: BookStackItem) => {
    if (item.type === 'page') set({ page: item.id, book: item.bookId ?? undefined });
    else if (item.type === 'book') set({ book: item.id, page: undefined, q: undefined, p: undefined });
    else if (item.type === 'chapter' && item.bookId) set({ book: item.bookId, page: undefined, q: undefined, p: undefined });
    else window.open(item.url, '_blank', 'noopener');
  };

  return (
    <div className="flex h-full min-h-0">
      {/* ── Bücher ── */}
      <aside
        className={cn(
          'w-72 shrink-0 flex-col overflow-y-auto border-r border-border bg-sidebar',
          showBooks ? 'fixed inset-y-0 left-0 z-40 flex shadow-pop lg:static lg:shadow-none' : pageId ? 'hidden 2xl:flex' : 'hidden lg:flex',
        )}
      >
        <div className="flex items-center gap-3 px-5 pb-3 pt-5">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <BookOpen className="h-[18px] w-[18px]" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-semibold tracking-tight">Wiki</div>
            <div className="text-xs text-muted">{books.data ? `${books.data.length} ${books.data.length === 1 ? 'Buch' : 'Bücher'}` : 'BookStack'}</div>
          </div>
          {showBooks && (
            <IconButton label="Schließen" size="icon-sm" onClick={() => setShowBooks(false)}>
              <X className="h-4 w-4" />
            </IconButton>
          )}
        </div>
        <nav className="space-y-0.5 px-3 pb-6">
          {books.isLoading && Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-8 w-full" />)}
          {books.error && <p className="px-2.5 text-xs text-danger">{errorMessage(books.error)}</p>}
          {books.data?.map((b) => (
            <button
              key={b.id}
              type="button"
              onClick={() => {
                set({ book: b.id, page: undefined, q: undefined, p: undefined });
                setShowBooks(false);
              }}
              className={cn(
                'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors',
                bookId === b.id && !q ? 'bg-primary-soft font-medium text-primary' : 'text-fg hover:bg-hover',
              )}
            >
              <Library className="h-4 w-4 shrink-0 opacity-70" />
              <span className="truncate">{b.name}</span>
            </button>
          ))}
        </nav>
      </aside>
      {showBooks && <div className="fixed inset-0 z-30 bg-slate-950/30 lg:hidden" onClick={() => setShowBooks(false)} />}

      {/* ── Liste: Suchergebnis oder Buchinhalt ── */}
      <section className={cn('min-w-0 flex-1 flex-col border-r border-border', pageId ? 'hidden xl:flex xl:max-w-md' : 'flex')}>
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-2.5">
          <IconButton label="Bücher" size="icon-sm" className="lg:hidden" onClick={() => setShowBooks(true)}>
            <Library className="h-4 w-4" />
          </IconButton>
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
            <Input className="pl-8" placeholder="Im Wiki suchen" value={input} onChange={(e) => setInput(e.target.value)} />
          </div>
          {q && (
            <span className="w-28 shrink-0">
              <Select value={type ?? ''} onChange={(e) => set({ type: e.target.value || undefined, p: undefined })}>
                <option value="">Alles</option>
                <option value="page">Seiten</option>
                <option value="chapter">Kapitel</option>
                <option value="book">Bücher</option>
              </Select>
            </span>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {q ? (
            <SearchResults q={q} type={type} page={resultPage} onPage={(p) => set({ p })} onOpen={openItem} activePage={pageId} />
          ) : bookId ? (
            <BookContents id={bookId} activePage={pageId} onOpen={(id) => set({ page: id })} />
          ) : (
            <BookGrid onOpen={(id) => set({ book: id })} />
          )}
        </div>
      </section>

      {/* ── Seite ── */}
      {pageId && (
        <section className="flex min-w-0 flex-[1.4] flex-col">
          <PageView id={pageId} onClose={() => set({ page: undefined })} onBook={(id) => set({ book: id, page: undefined, q: undefined, p: undefined })} />
        </section>
      )}
    </div>
  );
}

/* ───────────────────────────── Bücher (Startseite) ───────────────────────────── */

function BookGrid({ onOpen }: { onOpen: (id: number) => void }) {
  const books = useBookStackBooks(true);
  if (books.isLoading) {
    return (
      <div className="grid gap-3 p-4 sm:grid-cols-2">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-24 w-full" />
        ))}
      </div>
    );
  }
  if (books.error) {
    return (
      <EmptyState icon={<BookOpen />} title="BookStack nicht erreichbar">
        {errorMessage(books.error)}
      </EmptyState>
    );
  }
  if (!books.data?.length) {
    return (
      <EmptyState icon={<Library />} title="Keine Bücher">
        In BookStack sind (noch) keine Bücher für dich sichtbar.
      </EmptyState>
    );
  }
  return (
    <div className="grid gap-3 p-4 sm:grid-cols-2">
      {books.data.map((b) => (
        <button
          key={b.id}
          type="button"
          onClick={() => onOpen(b.id)}
          className="flex flex-col items-start gap-1.5 rounded-xl border border-border bg-surface p-4 text-left transition-colors hover:border-primary/40 hover:bg-hover"
        >
          <span className="flex items-center gap-2 text-sm font-semibold">
            <Library className="h-4 w-4 text-primary" />
            {b.name}
          </span>
          {b.description && <span className="line-clamp-2 text-xs text-muted">{b.description}</span>}
          {b.updatedAt && <span className="mt-auto text-[11px] text-subtle">Geändert {formatDate(b.updatedAt)}</span>}
        </button>
      ))}
    </div>
  );
}

/* ───────────────────────────── Buchinhalt ───────────────────────────── */

function BookContents({ id, activePage, onOpen }: { id: number; activePage?: number; onOpen: (id: number) => void }) {
  const book = useBookStackBook(id);
  if (book.isLoading) {
    return (
      <div className="space-y-2 p-4">
        {Array.from({ length: 8 }, (_, i) => (
          <Skeleton key={i} className="h-8 w-full" />
        ))}
      </div>
    );
  }
  if (book.error || !book.data) {
    return (
      <EmptyState icon={<BookOpen />} title="Buch nicht verfügbar">
        {book.error ? errorMessage(book.error) : null}
      </EmptyState>
    );
  }
  const { book: b, chapters, pages } = book.data;
  const pageRow = (p: { id: number; name: string; updatedAt: string | null }, indent = false) => (
    <button
      key={p.id}
      type="button"
      onClick={() => onOpen(p.id)}
      className={cn(
        'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors',
        indent && 'pl-8',
        activePage === p.id ? 'bg-primary-soft font-medium text-primary' : 'hover:bg-hover',
      )}
    >
      <FileText className="h-4 w-4 shrink-0 opacity-60" />
      <span className="min-w-0 flex-1 truncate">{p.name}</span>
      {p.updatedAt && <span className="shrink-0 text-[11px] text-subtle">{formatDate(p.updatedAt)}</span>}
    </button>
  );
  return (
    <div className="p-3">
      <div className="mb-3 flex items-start gap-2 px-2.5 pt-1">
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold tracking-tight">{b.name}</h2>
          {b.description && <p className="mt-0.5 text-xs text-muted">{b.description}</p>}
        </div>
        <a href={b.url} target="_blank" rel="noopener noreferrer" title="In BookStack öffnen" className="rounded-md p-1.5 text-muted hover:bg-hover hover:text-fg">
          <ExternalLink className="h-4 w-4" />
        </a>
      </div>
      {!chapters.length && !pages.length && <p className="px-2.5 text-sm text-muted">Dieses Buch ist leer.</p>}
      <div className="space-y-0.5">
        {pages.map((p) => pageRow(p))}
        {chapters.map((ch) => (
          <div key={ch.id} className="pt-1">
            <div className="flex items-center gap-2.5 px-2.5 py-1.5 text-sm font-medium text-muted">
              <FolderOpen className="h-4 w-4 shrink-0" />
              <span className="truncate">{ch.name}</span>
            </div>
            {ch.pages.map((p) => pageRow(p, true))}
            {!ch.pages.length && <p className="pl-8 text-xs text-subtle">Keine Seiten</p>}
          </div>
        ))}
      </div>
    </div>
  );
}

/* ───────────────────────────── Suche ───────────────────────────── */

const TYPE_ICON: Record<BookStackItemType, typeof FileText> = { page: FileText, chapter: FolderOpen, book: Library, bookshelf: Library };

export function ItemRow({ item, active, onClick, right }: { item: BookStackItem; active?: boolean; onClick: () => void; right?: React.ReactNode }) {
  const Icon = TYPE_ICON[item.type];
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onClick())}
      className={cn('flex cursor-pointer gap-3 border-b border-border px-4 py-3 transition-colors', active ? 'bg-primary-soft' : 'hover:bg-hover')}
    >
      <Icon className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium">{item.name}</span>
          {item.type !== 'page' && <Badge tone="neutral">{TYPE_LABEL[item.type]}</Badge>}
        </div>
        {(item.bookName || item.updatedAt) && (
          <div className="mt-0.5 truncate text-xs text-subtle">{[item.bookName, item.updatedAt ? `geändert ${formatDate(item.updatedAt)}` : ''].filter(Boolean).join(' · ')}</div>
        )}
        {item.snippet && <p className="mt-1 line-clamp-2 text-xs text-muted">{item.snippet}</p>}
      </div>
      {right}
    </div>
  );
}

function SearchResults({
  q,
  type,
  page,
  onPage,
  onOpen,
  activePage,
}: {
  q: string;
  type?: BookStackItemType;
  page: number;
  onPage: (p: number) => void;
  onOpen: (item: BookStackItem) => void;
  activePage?: number;
}) {
  const search = useBookStackSearch(q, type, page, PAGE_SIZE, true);
  const total = search.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (q.length < 2) return <p className="p-4 text-sm text-muted">Mindestens zwei Zeichen eingeben.</p>;
  if (search.isLoading) {
    return (
      <div className="space-y-2 p-4">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-16 w-full" />
        ))}
      </div>
    );
  }
  if (search.error) {
    return (
      <EmptyState icon={<BookOpen />} title="Suche fehlgeschlagen">
        {errorMessage(search.error)}
      </EmptyState>
    );
  }
  if (!search.data?.results.length) {
    return (
      <EmptyState icon={<Search />} title="Nichts gefunden">
        Anderen Suchbegriff versuchen.
      </EmptyState>
    );
  }
  return (
    <div className={cn(search.isPlaceholderData && 'opacity-60')}>
      {search.data.results.map((item) => (
        <ItemRow key={`${item.type}-${item.id}`} item={item} active={item.type === 'page' && item.id === activePage} onClick={() => onOpen(item)} />
      ))}
      <div className="flex h-10 items-center gap-2 px-4 text-xs text-muted">
        <span className="mr-auto">
          {total.toLocaleString('de-DE')} Treffer
        </span>
        {pages > 1 && (
          <>
            <IconButton label="Vorherige Seite" size="icon-sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>
              <ChevronLeft className="h-4 w-4" />
            </IconButton>
            <span>
              Seite {page} von {pages}
            </span>
            <IconButton label="Nächste Seite" size="icon-sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>
              <ChevronRight className="h-4 w-4" />
            </IconButton>
          </>
        )}
      </div>
    </div>
  );
}

/* ───────────────────────────── Seite lesen ───────────────────────────── */

function PageView({ id, onClose, onBook }: { id: number; onClose: () => void; onBook: (id: number) => void }) {
  const page = useBookStackPage(id);
  const html = useMemo(() => (page.data ? sanitizeFragment(page.data.html) : ''), [page.data]);

  if (page.isLoading) {
    return (
      <div className="space-y-3 p-6">
        <Skeleton className="h-7 w-2/3" />
        <Skeleton className="h-4 w-1/3" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  if (page.error || !page.data) {
    return (
      <EmptyState icon={<FileText />} title="Seite nicht verfügbar">
        {page.error ? errorMessage(page.error) : null}
      </EmptyState>
    );
  }
  const p = page.data;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-start gap-3 border-b border-border px-5 py-4">
        <IconButton label="Schließen" size="icon-sm" className="mt-0.5" onClick={onClose}>
          <ArrowLeft className="h-4 w-4" />
        </IconButton>
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold leading-snug tracking-tight">{p.name}</h2>
          <div className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-muted">
            {p.bookName && (
              <button type="button" className="hover:text-fg hover:underline" onClick={() => onBook(p.bookId)}>
                {p.bookName}
              </button>
            )}
            {p.chapterName && <span>› {p.chapterName}</span>}
            {p.updatedAt && (
              <span className="text-subtle">
                · geändert {formatDate(p.updatedAt)}
                {p.updatedBy ? ` von ${p.updatedBy}` : ''}
              </span>
            )}
          </div>
          {p.tags.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1">
              {p.tags.map((t, i) => (
                <Badge key={i} tone="neutral">
                  {t.value ? `${t.name}: ${t.value}` : t.name}
                </Badge>
              ))}
            </div>
          )}
        </div>
      </div>
      <PageActions page={p} />
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        {html.trim() ? <div className="wiki-content max-w-3xl" dangerouslySetInnerHTML={{ __html: html }} /> : <p className="text-sm text-muted">Diese Seite ist leer.</p>}
      </div>
    </div>
  );
}

/** Link-HTML für Mails */
export const pageLinkHtml = (p: { name: string; url: string }) => `<a href="${escapeHtml(p.url)}">${escapeHtml(p.name)}</a>`;

/** Seitenlink als Chat-Markdown – eckige Klammern im Titel würden den Link zerbrechen (der Parser kennt darin keine Escapes) */
const pageLinkMarkdown = (p: { name: string; url: string }) => `📘 [${p.name.replace(/\[/g, '(').replace(/\]/g, ')')}](${p.url})`;

function PageActions({ page: p }: { page: Page }) {
  const chatEnabled = useFeature('chat');
  const [toChat, setToChat] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(p.url);
      toast.success('Link kopiert');
    } catch {
      toast.error('Kopieren nicht möglich');
    }
  };
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-5 py-2.5">
      <Dropdown
        trigger={
          <Button variant="primary" size="sm" icon={<Mail className="h-4 w-4" />}>
            Per Mail senden <ChevronDown className="h-3.5 w-3.5" />
          </Button>
        }
        items={[
          { label: 'Link senden', icon: <Link2 />, onClick: () => openCompose({ subject: p.name, html: `<p></p><p>📘 ${pageLinkHtml(p)}</p>` }) },
          {
            label: 'Inhalt als Mail',
            icon: <FileText />,
            onClick: () => openCompose({ subject: p.name, html: `${sanitizeFragment(p.html)}<p></p><p>Quelle: ${pageLinkHtml(p)}</p>` }),
          },
        ]}
      />
      {chatEnabled && (
        <Button size="sm" icon={<MessagesSquare className="h-4 w-4" />} onClick={() => setToChat(true)}>
          In Chat senden
        </Button>
      )}
      <Button size="sm" icon={<Copy className="h-4 w-4" />} onClick={() => void copy()}>
        Link kopieren
      </Button>
      {toChat && (
        <Suspense fallback={null}>
          <SendToChatLazy
            open
            onClose={() => setToChat(false)}
            title="Wiki-Seite in Chat senden"
            message={pageLinkMarkdown(p)}
            preview={
              <span className="inline-flex items-center gap-2">
                <FileText className="h-4 w-4 shrink-0 text-primary" /> {p.name}
              </span>
            }
          />
        </Suspense>
      )}
      <a
        href={p.url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-sm text-muted hover:bg-hover hover:text-fg"
      >
        <ExternalLink className="h-4 w-4" /> In BookStack öffnen
      </a>
    </div>
  );
}
