/**
 * Notizen: formatierte Notizen direkt in der Kuvert-Datenbank (Titel, HTML aus dem Editor,
 * Anheften, Farbe, Verweis auf die Ursprungs-Mail). Volltextsuche über Titel und Klartext.
 *
 * Der Inhalt wird nur im TipTap-Editor dargestellt (festes Schema, keine Skripte/Handler) –
 * er wird deshalb hier nicht bereinigt, aber in der Größe begrenzt.
 *
 * Abschalten: KUVERT_DISABLED_MODULES=notes
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { NOTE_COLORS, type Note, type NoteColor, type NoteInput, type NoteSummary, type TaskMailRef } from '@kuvert/shared';
import type { DB } from '../../core/db.js';
import { BadRequestError, NotFoundError } from '../../core/errors.js';
import { defineModule } from '../../core/module.js';
import { parse } from '../../routes/util.js';

const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;
/** Höchstgröße des HTML-Inhalts (eingefügte Bilder liegen als data:-URL darin) */
const MAX_CONTENT = 8 * 1024 * 1024;
const MAX_NOTES = 5000;
const EXCERPT = 180;
/** Länge des gespeicherten Klartexts (nur für Suche und Vorschau) */
const MAX_TEXT = 200_000;

const migrations = [
  {
    id: 'notes-001',
    sql: `
      CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        pinned INTEGER NOT NULL DEFAULT 0,
        color TEXT,
        mail_ref_json TEXT,
        created_at TEXT NOT NULL DEFAULT (${NOW}),
        updated_at TEXT NOT NULL DEFAULT (${NOW})
      );
      CREATE INDEX notes_user ON notes(user_id, pinned, updated_at);
    `,
  },
];

interface NoteRow {
  id: string;
  title: string;
  content?: string;
  text: string;
  pinned: number;
  color: string | null;
  mail_ref_json: string | null;
  created_at: string;
  updated_at: string;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Grober Klartext aus Editor-HTML – reicht für Suche und Vorschau */
export function htmlToText(html: string): string {
  return html
    .replace(/<img\b[^>]*>/gi, ' ')
    .replace(/<(br|\/p|\/li|\/h[1-6]|\/blockquote|\/pre|\/tr|\/div)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === '#') {
        const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_TEXT);
}

function parseMailRef(json: string | null): TaskMailRef | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as TaskMailRef;
  } catch {
    return null;
  }
}

function toSummary(r: NoteRow): NoteSummary {
  const flat = r.text.replace(/\s+/g, ' ').trim();
  return {
    id: r.id,
    title: r.title,
    excerpt: flat.length > EXCERPT ? `${flat.slice(0, EXCERPT).trimEnd()} …` : flat,
    pinned: !!r.pinned,
    color: NOTE_COLORS.includes(r.color as NoteColor) ? (r.color as NoteColor) : null,
    mailRef: parseMailRef(r.mail_ref_json),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toNote(r: NoteRow): Note {
  return { ...toSummary(r), content: r.content ?? '' };
}

/** LIKE-Muster mit maskierten Platzhaltern */
const likeTerm = (t: string) => `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

class NotesStore {
  constructor(
    private db: DB,
    private userId: string,
  ) {}

  list(q?: string): NoteSummary[] {
    const terms = (q ?? '')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 10);
    const where = terms.map(() => `AND (lower(title) LIKE ? ESCAPE '\\' OR lower(text) LIKE ? ESCAPE '\\')`).join(' ');
    const rows = this.db
      .prepare(
        `SELECT id, title, text, pinned, color, mail_ref_json, created_at, updated_at FROM notes
         WHERE user_id = ? ${where} ORDER BY pinned DESC, updated_at DESC LIMIT ${terms.length ? 200 : MAX_NOTES}`,
      )
      .all(this.userId, ...terms.flatMap((t) => [likeTerm(t), likeTerm(t)])) as NoteRow[];
    return rows.map(toSummary);
  }

  get(id: string): Note {
    const row = this.db.prepare('SELECT * FROM notes WHERE id = ? AND user_id = ?').get(id, this.userId) as NoteRow | undefined;
    if (!row) throw new NotFoundError('Notiz');
    return toNote(row);
  }

  create(input: NoteInput): Note {
    const count = (this.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE user_id = ?').get(this.userId) as { n: number }).n;
    if (count >= MAX_NOTES) throw new BadRequestError(`Höchstens ${MAX_NOTES} Notizen möglich`);
    const id = randomUUID();
    const content = input.content ?? '';
    this.db
      .prepare('INSERT INTO notes (id, user_id, title, content, text, pinned, color, mail_ref_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        id,
        this.userId,
        (input.title ?? '').trim(),
        content,
        htmlToText(content),
        input.pinned ? 1 : 0,
        input.color ?? null,
        input.mailRef ? JSON.stringify(input.mailRef) : null,
      );
    return this.get(id);
  }

  update(id: string, input: NoteInput): Note {
    this.get(id);
    const sets: string[] = [];
    const vals: unknown[] = [];
    const set = (col: string, v: unknown) => {
      sets.push(`${col} = ?`);
      vals.push(v);
    };
    if (input.title !== undefined) set('title', input.title.trim());
    if (input.content !== undefined) {
      set('content', input.content);
      set('text', htmlToText(input.content));
    }
    if (input.pinned !== undefined) set('pinned', input.pinned ? 1 : 0);
    if (input.color !== undefined) set('color', input.color);
    if (input.mailRef !== undefined) set('mail_ref_json', input.mailRef ? JSON.stringify(input.mailRef) : null);
    if (sets.length) {
      // Anheften/Farbe ändern die Reihenfolge „zuletzt bearbeitet“ nicht
      if (input.title !== undefined || input.content !== undefined) sets.push(`updated_at = ${NOW}`);
      this.db.prepare(`UPDATE notes SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`).run(...vals, id, this.userId);
    }
    return this.get(id);
  }

  remove(id: string): void {
    this.get(id);
    this.db.prepare('DELETE FROM notes WHERE id = ? AND user_id = ?').run(id, this.userId);
  }
}

const mailRef = z
  .object({
    accountId: z.string().min(1).max(500),
    folderId: z.string().min(1).max(2000),
    messageId: z.string().min(1).max(2000),
    subject: z.string().max(1000).optional(),
    from: z.string().max(1000).optional(),
  })
  .nullable();

const noteInput = z.object({
  title: z.string().max(500).optional(),
  content: z.string().max(MAX_CONTENT, 'Notiz ist zu groß (Bilder verkleinern)').optional(),
  pinned: z.boolean().optional(),
  color: z.enum(NOTE_COLORS).nullable().optional(),
  mailRef: mailRef.optional(),
  /** Browser-Tab, der die Änderung auslöst – bekommt das Ereignis nicht als fremde Änderung */
  clientId: z.string().max(100).optional(),
});

/** Bodies mit eingebetteten Bildern sind größer als das Standard-Limit */
const BODY_LIMIT = MAX_CONTENT * 1.5 + 64 * 1024;

export default defineModule({
  id: 'notes',
  name: 'Notizen',
  description: 'Formatierte Notizen in Kuvert, anheften, farbig markieren, durchsuchen; Notizen aus E-Mails',
  features: ['notes'],
  migrations,

  routes(app, ctx) {
    const store = (userId: string) => new NotesStore(ctx.db, userId);
    const changed = (userId: string, id: string, clientId?: string, removed?: boolean) =>
      ctx.bus.publish(userId, { type: 'notes.changed', id, clientId, ...(removed ? { removed } : {}) });

    app.get<{ Querystring: { q?: string } }>('/', async (req) => store(req.user.id).list(typeof req.query.q === 'string' ? req.query.q.slice(0, 200) : undefined));

    app.get<{ Params: { id: string } }>('/:id', async (req) => store(req.user.id).get(req.params.id));

    app.post('/', { bodyLimit: BODY_LIMIT }, async (req) => {
      const { clientId, ...input } = parse(noteInput, req.body);
      const note = store(req.user.id).create(input);
      changed(req.user.id, note.id, clientId);
      return note;
    });

    app.patch<{ Params: { id: string } }>('/:id', { bodyLimit: BODY_LIMIT }, async (req) => {
      const { clientId, ...input } = parse(noteInput, req.body);
      const note = store(req.user.id).update(req.params.id, input);
      changed(req.user.id, note.id, clientId);
      return note;
    });

    app.delete<{ Params: { id: string }; Querystring: { clientId?: string } }>('/:id', async (req) => {
      store(req.user.id).remove(req.params.id);
      changed(req.user.id, req.params.id, typeof req.query.clientId === 'string' ? req.query.clientId.slice(0, 100) : undefined, true);
      return { ok: true };
    });
  },
});
