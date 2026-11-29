/**
 * BookStack-Integration (https://www.bookstackapp.com):
 *  - Wiki durchsuchen, Bücher/Kapitel/Seiten durchblättern und Seiten lesen
 *  - Seitenlinks im Editor einfügen
 *  - Mails als Wiki-Seite ablegen (inkl. eingebetteter Bilder und Anhänge)
 *  - Wissensquelle für den KI-Chat („Wiki durchsuchen“)
 *
 * Jeder Benutzer hinterlegt seinen persönlichen API-Token (ID + Secret), damit die Berechtigungen
 * aus BookStack gelten. Der Admin legt die Standard-URL fest. Vorbelegung per Umgebung: BOOKSTACK_URL
 */
import { z } from 'zod';
import type {
  BookStackAdminConfig,
  BookStackBook,
  BookStackBookContents,
  BookStackItem,
  BookStackItemType,
  BookStackPage,
  BookStackPageRef,
  BookStackSaveResult,
  BookStackSearchResult,
  BookStackUserConfig,
} from '@kuvert/shared';
import { audit } from '../../core/audit.js';
import { AppError, BadRequestError } from '../../core/errors.js';
import type { KnowledgeHit } from '../../core/hooks.js';
import { defineModule } from '../../core/module.js';
import { kvSection, userTableSection } from '../../core/config-transfer.js';
import { requireAdmin } from '../../routes/admin.js';
import { parse } from '../../routes/util.js';
import { BookStackClient, MAX_ATTACHMENT_BYTES, normalizeBookStackUrl } from './client.js';
import { adminConfig, credentials, migrations } from './store.js';

type IdParams = { Params: { id: string } };

/* ───────────────────────────── Rohdaten der API ───────────────────────────── */

interface RawTag {
  name: string;
  value?: string | null;
}

interface RawSearchItem {
  id: number;
  name: string;
  type: BookStackItemType;
  url: string;
  book_id?: number | null;
  chapter_id?: number | null;
  updated_at?: string | null;
  preview_html?: { name?: string; content?: string } | null;
  tags?: RawTag[];
  book?: { id: number; name: string } | null;
}

interface RawBook {
  id: number;
  name: string;
  slug: string;
  description?: string | null;
  updated_at?: string | null;
}

interface RawChapter {
  id: number;
  book_id: number;
  name: string;
  slug: string;
  priority?: number;
  book_slug?: string;
}

interface RawPageListItem {
  id: number;
  book_id: number;
  chapter_id: number | null;
  name: string;
  slug: string;
  priority?: number;
  draft?: boolean;
  updated_at?: string | null;
  book_slug?: string;
}

interface RawPage extends RawPageListItem {
  html?: string | null;
  tags?: RawTag[];
  updated_by?: { name?: string } | number | null;
}

const decodeEntities = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');

const plain = (html: string | null | undefined) => (html ? decodeEntities(html.replace(/<[^<>]*>/g, '')).replace(/\s+/g, ' ').trim() || null : null);

const mapTags = (t: RawTag[] | undefined) => (t ?? []).map((x) => ({ name: x.name, value: x.value ?? '' }));

const byPriority = <T extends { priority?: number; name: string }>(a: T, b: T) => (a.priority ?? 0) - (b.priority ?? 0) || a.name.localeCompare(b.name, 'de');

/** Dauerhafte Adresse einer Seite (BookStack leitet /link/{id} auf die aktuelle Adresse um) */
const pageUrl = (base: string, p: { id: number; slug?: string; book_slug?: string }) =>
  p.book_slug && p.slug ? `${base}/books/${encodeURIComponent(p.book_slug)}/page/${encodeURIComponent(p.slug)}` : `${base}/link/${p.id}`;

const bookUrl = (base: string, b: { slug: string }) => `${base}/books/${encodeURIComponent(b.slug)}`;

function mapSearchItem(r: RawSearchItem): BookStackItem {
  return {
    id: r.id,
    type: r.type,
    name: r.name,
    url: r.url,
    snippet: plain(r.preview_html?.content),
    bookId: r.book_id ?? r.book?.id ?? null,
    bookName: r.book?.name ?? null,
    chapterId: r.chapter_id ?? null,
    tags: mapTags(r.tags),
    updatedAt: r.updated_at ?? null,
  };
}

function mapBook(base: string, b: RawBook): BookStackBook {
  return { id: b.id, name: b.name, slug: b.slug, description: b.description?.trim() || null, url: bookUrl(base, b), updatedAt: b.updated_at ?? null };
}

const mapPageRef = (base: string, p: RawPageListItem): BookStackPageRef => ({
  id: p.id,
  name: p.name,
  url: pageUrl(base, p),
  draft: p.draft || undefined,
  updatedAt: p.updated_at ?? null,
});

const numericId = (v: string) => {
  if (!/^\d{1,12}$/.test(v)) throw new BadRequestError('Ungültige ID');
  return Number(v);
};

const searchSchema = z.object({
  q: z.string().max(500).optional(),
  type: z.enum(['page', 'chapter', 'book', 'bookshelf']).optional(),
  page: z.coerce.number().int().min(1).max(500).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

/** Suchbegriff um Filter ergänzen; geschweifte Klammern im Freitext entfernen (sonst eigene Filter) */
function searchQuery(q: string, type?: BookStackItemType) {
  const text = q.replace(/[{}]/g, ' ').trim();
  return [text, type ? `{type:${type}}` : ''].filter(Boolean).join(' ');
}

/* ───────────────────────────── KI-Quelle ───────────────────────────── */

const KNOWLEDGE_FULLTEXT = 4;
const KNOWLEDGE_CHARS = 2_500;

async function knowledgeSearch(userId: string, query: string, limit: number): Promise<KnowledgeHit[]> {
  const c = credentials.client(userId);
  const r = await c.json<{ data: RawSearchItem[] }>('search', { query: searchQuery(query, 'page'), count: limit, page: 1 });
  const items = r.data.filter((i) => i.type === 'page').slice(0, limit);
  const texts = await Promise.all(
    items.slice(0, KNOWLEDGE_FULLTEXT).map((i) =>
      c
        .text(`pages/${i.id}/export/plaintext`)
        .then((t) => t.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim())
        .catch(() => null),
    ),
  );
  return items.map((i, idx) => {
    const full = texts[idx];
    const text = full ? (full.length > KNOWLEDGE_CHARS ? `${full.slice(0, KNOWLEDGE_CHARS)} …` : full) : (plain(i.preview_html?.content) ?? '');
    return { title: i.name, url: i.url, location: i.book?.name, text };
  });
}

/* ───────────────────────────── Mail als Seite ───────────────────────────── */

const MAX_INLINE_IMAGE = 5 * 1024 * 1024;
const MAX_INLINE_TOTAL = 15 * 1024 * 1024;

const saveMailSchema = z.object({
  mail: z.object({ accountId: z.string().max(500), folderId: z.string().max(2000), messageId: z.string().max(2000) }),
  bookId: z.number().int().positive(),
  chapterId: z.number().int().positive().nullable().optional(),
  name: z.string().trim().min(1).max(255),
  html: z.string().max(3 * 1024 * 1024),
  inline: z.array(z.object({ contentId: z.string().max(500), attachmentId: z.string().max(2000) })).max(50).optional(),
  attachmentIds: z.array(z.string().max(2000)).max(50).optional(),
  tags: z.array(z.object({ name: z.string().trim().min(1).max(255), value: z.string().max(255).optional() })).max(30).optional(),
});

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export default defineModule({
  id: 'bookstack',
  name: 'BookStack',
  description: 'Wiki durchsuchen, Seitenlinks einfügen, Mails als Wiki-Seite ablegen und das Wiki im KI-Chat nutzen',
  migrations,
  configSections: [
    kvSection({
      id: 'bookstack.admin',
      label: 'BookStack: Anbindung',
      order: 175,
      kvScope: 'bookstack',
      key: 'admin',
      schema: z.object({ enabled: z.boolean(), baseUrl: z.string().max(2000) }),
      apply: (v) => adminConfig.set({ enabled: v.enabled, baseUrl: v.baseUrl.trim() ? normalizeBookStackUrl(v.baseUrl) : '' }),
    }),
    userTableSection({
      id: 'bookstack.credentials',
      label: 'BookStack: persönlicher Zugang',
      order: 175,
      table: 'bookstack_credentials',
      conflict: ['user_id'],
      columns: ['base_url', 'token_id', 'token_url'],
      secretColumns: ['secret_enc'],
    }),
  ],
  /** Feature-Flag nur, wenn der Admin die Anbindung aktiviert hat */
  get features() {
    try {
      return adminConfig.get().enabled ? ['bookstack'] : [];
    } catch {
      return [];
    }
  },

  init(ctx) {
    ctx.hooks.knowledgeSources.push({
      id: 'bookstack',
      name: 'BookStack',
      available: (userId) => credentials.ready(userId),
      search: (userId, query, opts) => knowledgeSearch(userId, query, opts.limit),
    });
  },

  routes(app, ctx) {
    /* ═════════════════════════════ Admin ═════════════════════════════ */

    app.get('/admin/config', async (req): Promise<BookStackAdminConfig> => {
      requireAdmin(req);
      return adminConfig.get();
    });

    app.put('/admin/config', async (req): Promise<BookStackAdminConfig> => {
      requireAdmin(req);
      const b = parse(z.object({ enabled: z.boolean(), baseUrl: z.string().max(500).default('') }), req.body);
      const cfg = { enabled: b.enabled, baseUrl: b.baseUrl.trim() ? normalizeBookStackUrl(b.baseUrl) : '' };
      adminConfig.set(cfg);
      audit.log('bookstack.config_updated', { req, details: cfg });
      return cfg;
    });

    /** Erreichbarkeit prüfen; mit eigenem Token des Admins auch die Anmeldung */
    app.post('/admin/test', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
      requireAdmin(req);
      const b = parse(z.object({ baseUrl: z.string().max(500).optional() }), req.body ?? {});
      const url = normalizeBookStackUrl(b.baseUrl || adminConfig.get().baseUrl);
      // Eigenen Token nur an die Adresse senden, für die er hinterlegt ist
      const row = credentials.row(req.user.id);
      if (row && credentials.usableAt(row, url)) {
        const r = await new BookStackClient(url, `${row.token_id}:${credentials.secret(req.user.id)}`).json<{ total: number }>('books', { count: 1 });
        return { ok: true, authenticated: true, books: r.total, message: 'Verbindung und eigener API-Token funktionieren' };
      }
      // Ohne Token: 401 bedeutet "API erreichbar"
      let res: Response;
      try {
        res = await fetch(`${url}/api/books?count=1`, { headers: { Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      } catch (err) {
        throw new AppError(502, 'bookstack_unreachable', `BookStack nicht erreichbar: ${(err as Error).message}`);
      }
      if (res.status === 401 || res.status === 403) {
        return { ok: true, authenticated: false, message: 'API erreichbar – zum vollständigen Test einen eigenen Token unter „Einstellungen → BookStack“ hinterlegen' };
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location') ?? '';
        throw new AppError(400, 'bookstack_redirect', `Weiterleitung (${res.status}${loc ? ` nach ${loc}` : ''}) – vorgeschalteter Login (z. B. SSO-Proxy) oder falsche URL?`);
      }
      if (res.status === 404) throw new AppError(400, 'bookstack_not_found', 'Unter dieser Adresse wurde keine BookStack-API gefunden (404)');
      throw new AppError(400, 'bookstack_unexpected', `Unerwartete Antwort (${res.status}) – ist die URL korrekt?`);
    });

    /* ═════════════════════════════ Eigene Konfiguration ═════════════════════════════ */

    app.get('/me/config', async (req): Promise<BookStackUserConfig> => credentials.info(req.user.id));

    app.put('/me/config', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req): Promise<BookStackUserConfig> => {
      const b = parse(
        z.object({
          tokenId: z.string().max(200).optional(),
          secret: z.string().max(500).optional(),
          baseUrl: z.string().max(500).nullable().optional(),
        }),
        req.body,
      );
      const admin = adminConfig.get();
      if (!admin.enabled) throw credentials.disabled();
      const row = credentials.row(req.user.id);
      const override = b.baseUrl === undefined ? (row?.base_url ?? null) : b.baseUrl?.trim() ? normalizeBookStackUrl(b.baseUrl) : null;
      const url = override || admin.baseUrl;
      if (!url) throw new BadRequestError('Bitte die URL von BookStack angeben');
      const tokenId = b.tokenId?.trim() || row?.token_id;
      if (!tokenId) throw new BadRequestError('Token-ID fehlt');
      if (/[:\s]/.test(tokenId)) throw new BadRequestError('Die Token-ID darf keine Doppelpunkte oder Leerzeichen enthalten');
      // Gespeichertes Secret nur an die Adresse senden, unter der es gespeichert wurde – sonst neu eingeben
      const urlChanged = !!row && row.token_url !== url;
      const newSecret = b.secret?.trim();
      if (urlChanged && !newSecret) throw new BadRequestError('Die Adresse wurde geändert – bitte das Token-Secret erneut eingeben');
      if (row && tokenId !== row.token_id && !newSecret) throw new BadRequestError('Für eine neue Token-ID bitte auch das Secret eingeben');
      const secret = newSecret || credentials.secret(req.user.id);
      if (!secret) throw new BadRequestError('Token-Secret fehlt');
      // Token vor dem Speichern prüfen
      await new BookStackClient(url, `${tokenId}:${secret}`, !!override).json('books', { count: 1 });
      credentials.save(req.user.id, tokenId, secret, override, url);
      audit.log('bookstack.credentials_changed', { req, details: { overrideUrl: override, tokenId, secretChanged: !!newSecret, urlChanged } });
      return credentials.info(req.user.id);
    });

    app.delete('/me/config', async (req) => {
      credentials.delete(req.user.id);
      return { ok: true };
    });

    /* ═════════════════════════════ Lesen ═════════════════════════════ */

    app.get('/search', async (req): Promise<BookStackSearchResult> => {
      const q = parse(searchSchema, req.query);
      const text = q.q?.trim();
      if (!text) return { total: 0, page: q.page, pageSize: q.pageSize, results: [] };
      const r = await credentials
        .client(req.user.id)
        .json<{ data: RawSearchItem[]; total: number }>('search', { query: searchQuery(text, q.type), page: q.page, count: q.pageSize });
      return { total: r.total, page: q.page, pageSize: q.pageSize, results: r.data.map(mapSearchItem) };
    });

    app.get('/books', async (req): Promise<BookStackBook[]> => {
      const c = credentials.client(req.user.id);
      const books = await c.all<RawBook>('books', { sort: '+name' });
      return books.map((b) => mapBook(c.baseUrl, b)).sort((a, b) => a.name.localeCompare(b.name, 'de'));
    });

    app.get<IdParams>('/books/:id', async (req): Promise<BookStackBookContents> => {
      const id = numericId(req.params.id);
      const c = credentials.client(req.user.id);
      const [book, chapters, pages] = await Promise.all([
        c.json<RawBook>(`books/${id}`),
        c.all<RawChapter>('chapters', { 'filter[book_id]': id }),
        c.all<RawPageListItem>('pages', { 'filter[book_id]': id }),
      ]);
      // Die Listen enthalten book_slug nicht in jeder Version → aus dem Buch ergänzen
      const withSlug = (p: RawPageListItem) => ({ ...p, book_slug: p.book_slug ?? book.slug });
      const sortedPages = pages.filter((p) => !p.draft).sort(byPriority);
      return {
        book: mapBook(c.baseUrl, book),
        chapters: chapters.sort(byPriority).map((ch) => ({
          id: ch.id,
          name: ch.name,
          url: `${bookUrl(c.baseUrl, book)}/chapter/${encodeURIComponent(ch.slug)}`,
          pages: sortedPages.filter((p) => p.chapter_id === ch.id).map((p) => mapPageRef(c.baseUrl, withSlug(p))),
        })),
        pages: sortedPages.filter((p) => !p.chapter_id).map((p) => mapPageRef(c.baseUrl, withSlug(p))),
      };
    });

    app.get<IdParams>('/pages/:id', async (req): Promise<BookStackPage> => {
      const id = numericId(req.params.id);
      const c = credentials.client(req.user.id);
      const p = await c.json<RawPage>(`pages/${id}`);
      const [book, chapter] = await Promise.all([
        c.json<RawBook>(`books/${p.book_id}`).catch(() => null),
        p.chapter_id ? c.json<RawChapter>(`chapters/${p.chapter_id}`).catch(() => null) : null,
      ]);
      return {
        id: p.id,
        name: p.name,
        url: pageUrl(c.baseUrl, { ...p, book_slug: p.book_slug ?? book?.slug }),
        bookId: p.book_id,
        bookName: book?.name ?? null,
        chapterId: p.chapter_id ?? null,
        chapterName: chapter?.name ?? null,
        html: p.html ?? '',
        tags: mapTags(p.tags),
        updatedAt: p.updated_at ?? null,
        updatedBy: typeof p.updated_by === 'object' && p.updated_by ? (p.updated_by.name ?? null) : null,
      };
    });

    /* ═════════════════════════════ Mail als Seite ablegen ═════════════════════════════ */

    app.post('/pages/from-mail', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req): Promise<BookStackSaveResult> => {
      const b = parse(saveMailSchema, req.body);
      const c = credentials.client(req.user.id);
      const ref = b.mail;
      // Zugriff auf das Mailkonto vor dem Anlegen prüfen (sonst entstünde eine Seite ohne die gewünschten Anhänge)
      if (b.inline?.length || b.attachmentIds?.length) ctx.accounts.require(req.user.id, ref.accountId, 'mail');
      const load =(attachmentId: string) => ctx.mail.getAttachment(req.user.id, ref.accountId, ref.folderId, ref.messageId, attachmentId);

      // Eingebettete Bilder (cid:) als data:-URI – BookStack legt sie beim Speichern in der eigenen Bildergalerie ab
      let html = b.html;
      let inlineTotal = 0;
      for (const img of b.inline ?? []) {
        const file = await load(img.attachmentId).catch(() => null);
        const type = file?.contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
        const ok = file && /^image\/(png|jpe?g|gif|webp)$/.test(type) && file.data.length <= MAX_INLINE_IMAGE && inlineTotal + file.data.length <= MAX_INLINE_TOTAL;
        const re = new RegExp(`cid:(?:<|%3C)?${escapeRegExp(img.contentId)}(?:>|%3E)?`, 'gi');
        if (ok) {
          inlineTotal += file.data.length;
          html = html.replace(re, `data:${type};base64,${file.data.toString('base64')}`);
        } else {
          html = html.replace(re, '');
        }
      }

      const page = await c.post<RawPage>('pages', {
        ...(b.chapterId ? { chapter_id: b.chapterId } : { book_id: b.bookId }),
        name: b.name,
        html,
        tags: (b.tags ?? []).map((t) => ({ name: t.name, value: t.value ?? '' })),
      });

      // Anhänge nacheinander hochladen; einzelne Fehler brechen die Ablage nicht ab
      const failed: string[] = [];
      for (const attachmentId of b.attachmentIds ?? []) {
        let filename = 'Anhang';
        try {
          const file = await load(attachmentId);
          filename = file.filename || filename;
          if (file.data.length > MAX_ATTACHMENT_BYTES()) throw new BadRequestError('zu groß');
          const form = new FormData();
          form.append('name', filename);
          form.append('uploaded_to', String(page.id));
          form.append('file', new Blob([new Uint8Array(file.data)], { type: file.contentType || 'application/octet-stream' }), filename);
          await c.upload<unknown>('attachments', form);
        } catch (err) {
          req.log.warn({ err, attachmentId }, 'BookStack: Anhang nicht hochgeladen');
          failed.push(filename);
        }
      }

      audit.log('bookstack.page_from_mail', { req, details: { pageId: page.id, bookId: b.bookId, chapterId: b.chapterId ?? null, attachments: (b.attachmentIds ?? []).length } });
      return { id: page.id, name: page.name, url: pageUrl(c.baseUrl, page), failedAttachments: failed };
    });
  },
});
