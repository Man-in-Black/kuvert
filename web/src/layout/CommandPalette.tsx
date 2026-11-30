/**
 * Befehlspalette und zentrale Suche (Strg/⌘ + K): schnell zu Bereichen, Einstellungs- und
 * Admin-Seiten springen, Aktionen ausführen (neue E-Mail, neuer Termin, Theme …) und
 * über alle Module hinweg suchen – jede Quelle steuert ihr Modul bei (WebModule.search).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { keepPreviousData, useQueries, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, CalendarPlus, CornerDownLeft, Loader2, LogOut, PenSquare, Search } from 'lucide-react';
import { ApiError } from '@/lib/api';
import { useAppInfo } from '@/lib/queries';
import { cn } from '@/lib/utils';
import { Highlighted } from '@/features/mail/Highlight';
import { useExtensions, useModules } from '@/modules/context';
import type { SearchGroup } from '@/modules/types';
import { openCompose } from '@/features/mail/compose-api';
import { Kbd } from '@/components/ui';
import { THEME_OPTIONS, useLogout, useShellActions, useThemeSwitch } from './shell-helpers';

const OPEN_EVENT = 'kuvert:command-palette';
const FAILED_PAUSE_MS = 5 * 60_000;

export function openCommandPalette() {
  window.dispatchEvent(new Event(OPEN_EVENT));
}

interface Command {
  id: string;
  group: string;
  label: string;
  /** Hervorgehobener Label-Text (Suchtreffer) */
  highlight?: string;
  hint?: string;
  icon?: ReactNode;
  keywords?: string;
  run: () => void;
}

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const mods = useModules();
  const { data: app } = useAppInfo();
  const { setTheme } = useThemeSwitch();
  const logout = useLogout();
  const shellActions = useShellActions();
  const searchProviders = useExtensions('search');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Im Editor ist Strg+K für Links reserviert
      if ((e.target as HTMLElement | null)?.closest?.('.ProseMirror')) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener('keydown', onKey);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener(OPEN_EVENT, onOpen);
    };
  }, []);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActive(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  const commands = useMemo<Command[]>(() => {
    const go = (path: string) => () => navigate(path);
    const list: Command[] = [
      { id: 'compose', group: 'Aktionen', label: 'Neue E-Mail verfassen', icon: <PenSquare />, keywords: 'mail schreiben compose', run: () => openCompose() },
      { id: 'event', group: 'Aktionen', label: 'Neuer Termin', icon: <CalendarPlus />, keywords: 'kalender event', run: go('/calendar?new=1') },
    ];
    for (const a of shellActions) {
      list.push({ id: `act-${a.id}`, group: 'Aktionen', label: a.label, icon: <a.icon />, keywords: a.keywords, run: a.run });
    }
    for (const n of mods.flatMap((m) => m.nav ?? []).sort((a, b) => a.order - b.order)) {
      list.push({ id: `nav-${n.path}`, group: 'Gehe zu', label: n.label, icon: <n.icon />, run: () => navigate(n.lastPath?.() ?? `/${n.path}`) });
    }
    for (const s of mods.flatMap((m) => m.settings ?? []).sort((a, b) => a.order - b.order)) {
      list.push({
        id: `set-${s.id}`,
        group: 'Einstellungen',
        label: s.label,
        hint: 'Einstellungen',
        icon: s.icon ? <s.icon /> : undefined,
        keywords: 'einstellungen settings',
        run: go(`/settings/${s.id}`),
      });
    }
    if (app?.user?.isAdmin) {
      const adminSections = mods.flatMap((m) => m.admin ?? []).sort((a, b) => a.order - b.order);
      for (const s of adminSections) {
        list.push({
          id: `adm-${s.id}`,
          group: 'Admin',
          label: s.label,
          hint: 'Admin',
          icon: s.icon ? <s.icon /> : undefined,
          keywords: 'admin verwaltung',
          run: go(`/admin/${s.id}`),
        });
      }
    }
    for (const t of THEME_OPTIONS) {
      list.push({ id: `theme-${t.value}`, group: 'Darstellung', label: `Design: ${t.label}`, icon: <t.icon />, keywords: 'theme dark light modus', run: () => setTheme(t.value) });
    }
    list.push({ id: 'logout', group: 'Konto', label: 'Abmelden', icon: <LogOut />, keywords: 'logout', run: () => void logout() });
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mods, shellActions, app?.user?.isAdmin]);

  // Zentrale Suche: alle aktiven Quellen (E-Mails, Kontakte, Termine, Chat, Wiki …) parallel abfragen
  const qc = useQueryClient();
  const providers = useMemo(() => [...searchProviders].sort((a, b) => a.order - b.order), [searchProviders]);
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 150);
    return () => clearTimeout(t);
  }, [query]);
  /** Quellen, die mit einem Client-Fehler antworten (z. B. kein Token hinterlegt), 5 Minuten lang nicht mehr fragen */
  const [failed, setFailed] = useState<ReadonlyMap<string, number>>(new Map());
  const failedRecently = (id: string) => (failed.get(id) ?? 0) > Date.now() - FAILED_PAUSE_MS;
  const features = app?.features;
  const userId = app?.user?.id;
  const results = useQueries({
    queries: providers.map((p) => ({
      queryKey: ['palette', p.id, debounced],
      queryFn: async ({ signal }: { signal: AbortSignal }): Promise<SearchGroup> => {
        try {
          const r = await p.search(debounced, { signal, qc, features: features ?? {}, userId });
          return Array.isArray(r) ? { hits: r } : r;
        } catch (err) {
          if (err instanceof ApiError && err.status >= 400 && err.status < 500) setFailed((f) => new Map(f).set(p.id, Date.now()));
          throw err;
        }
      },
      enabled: open && debounced.length >= (p.minLength ?? 2) && !failedRecently(p.id),
      staleTime: 15_000,
      retry: false,
      placeholderData: keepPreviousData,
    })),
  });
  const searching = results.some((r) => r.isFetching);

  // Bei jedem Render neu (wenige Dutzend Einträge) – die Ergebnisse von useQueries sind kein stabiler Wert
  const filtered = ((): Command[] => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    const terms = q.split(/\s+/);
    const matching = commands.filter((c) => {
      const hay = `${c.label} ${c.group} ${c.keywords ?? ''}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
    const found: Command[] = [];
    /** Gruppen ohne Treffer, nur mit Weiter-Link (z. B. Live-Suche in E-Mails ohne Index) – ans Ende */
    const linksOnly: Command[] = [];
    providers.forEach((p, i) => {
      const r = results[i];
      if (!r?.data || r.isError || Math.min(debounced.length, q.length) < (p.minLength ?? 2)) return;
      const group = r.data.title ?? p.label;
      for (const h of r.data.hits) {
        found.push({
          id: `${p.id}:${h.id}`,
          group,
          label: h.label,
          highlight: h.highlight,
          hint: h.hint,
          icon: h.icon,
          run: h.run ?? (() => h.to && navigate(h.to)),
        });
      }
      const more = r.data.more;
      if (more) {
        const to = more.to;
        (r.data.hits.length ? found : linksOnly).push({ id: `${p.id}:more`, group, label: more.label ?? `Alle Treffer für „${query.trim()}“ anzeigen`, icon: <Search />, run: () => navigate(to) });
      }
    });
    return [...matching, ...found, ...linksOnly];
  })();

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  if (!open) return null;

  const run = (c?: Command) => {
    if (!c) return;
    setOpen(false);
    c.run();
  };

  let lastGroup = '';
  return createPortal(
    <div className="fixed inset-0 z-[60] flex animate-fade-in items-start justify-center bg-slate-950/40 p-4 pt-[12vh] backdrop-blur-sm" onMouseDown={() => setOpen(false)}>
      <div
        className="w-full max-w-xl animate-scale-in overflow-hidden rounded-2xl border border-border bg-surface shadow-pop"
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Befehlspalette"
      >
        <div className="flex items-center gap-3 border-b border-border px-4">
          <Search className="h-4 w-4 shrink-0 text-subtle" />
          <input
            ref={inputRef}
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActive((a) => Math.min(a + 1, filtered.length - 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActive((a) => Math.max(a - 1, 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                run(filtered[active]);
              } else if (e.key === 'Escape') setOpen(false);
            }}
            placeholder="Alles durchsuchen: E-Mails, Kontakte, Termine, Befehle …"
            className="h-12 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-subtle"
          />
          {searching && <Loader2 className="h-4 w-4 shrink-0 animate-spin text-subtle" />}
          <Kbd>Esc</Kbd>
        </div>
        <div ref={listRef} className="max-h-[50vh] overflow-y-auto p-1.5">
          {filtered.length === 0 && <div className="px-3 py-8 text-center text-sm text-muted">{searching ? 'Suche läuft …' : `Keine Treffer für „${query}“`}</div>}
          {filtered.map((c, i) => {
            const header = c.group !== lastGroup ? c.group : null;
            lastGroup = c.group;
            return (
              <div key={c.id}>
                {header && <div className="px-2.5 pb-1 pt-2.5 text-[11px] font-semibold uppercase tracking-wider text-subtle">{header}</div>}
                <button
                  type="button"
                  data-idx={i}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => run(c)}
                  className={cn(
                    'flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left text-sm transition-colors',
                    i === active ? 'bg-primary-soft text-primary' : 'text-fg',
                  )}
                >
                  <span className={cn('flex h-7 w-7 items-center justify-center rounded-md [&_svg]:h-4 [&_svg]:w-4', i === active ? 'bg-surface text-primary' : 'bg-surface-2 text-muted')}>
                    {c.icon ?? <ArrowRight />}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{c.highlight ? <Highlighted text={c.highlight} /> : c.label}</span>
                  {c.hint && <span className="text-xs text-subtle">{c.hint}</span>}
                  {i === active && <CornerDownLeft className="h-3.5 w-3.5 text-primary" />}
                </button>
              </div>
            );
          })}
        </div>
        <div className="flex items-center gap-4 border-t border-border bg-surface-2/60 px-4 py-2 text-[11px] text-muted">
          <span className="flex items-center gap-1">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd> auswählen
          </span>
          <span className="flex items-center gap-1">
            <Kbd>↵</Kbd> ausführen
          </span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
