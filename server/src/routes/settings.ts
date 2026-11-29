import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Signature, Template, UserSettings } from '@kuvert/shared';
import { config } from '../config.js';
import { getDb } from '../core/db.js';
import { parseRawMessage } from '../core/mime.js';
import { uuid } from '../core/crypto.js';
import { BadRequestError, NotFoundError } from '../core/errors.js';
import type { ModuleContext } from '../core/module.js';
import { uploads } from '../core/uploads.js';
import { SETTINGS_MAX_BYTES, users } from '../core/users.js';
import { parse, sendFile } from './util.js';

export const signatureSchema = z.object({
  name: z.string().min(1).max(200),
  mode: z.enum(['html', 'raw']),
  content: z.string().max(500_000),
  accountId: z.string().max(200).nullable().optional(),
  identityAddress: z.string().max(254).nullable().optional(),
  defaultNew: z.boolean().default(false),
  defaultReply: z.boolean().default(false),
});

export const templateSchema = z.object({ name: z.string().min(1).max(200), subject: z.string().max(1000).optional(), html: z.string().max(500_000) });

/** Höchstzahl gespeicherter Signaturen bzw. Vorlagen je Benutzer (je bis zu 500 KB – sonst ließe sich die Datenbank füllen) */
export const MAX_PER_USER = 200;

/** Vor dem Anlegen: Anzahl vorhandener Einträge prüfen (Tabellenname fest im Code, nie aus der Anfrage) */
function assertBelowLimit(table: 'signatures' | 'templates', userId: string, label: string) {
  const { n } = getDb().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(userId) as { n: number };
  if (n >= MAX_PER_USER) throw new BadRequestError(`Höchstens ${MAX_PER_USER} ${label} je Benutzer`);
}

interface SignatureRow {
  id: string;
  name: string;
  mode: 'html' | 'raw';
  content: string;
  account_id: string | null;
  identity_address: string | null;
  default_new: number;
  default_reply: number;
}

const toSignature = (r: SignatureRow): Signature => ({
  id: r.id,
  name: r.name,
  mode: r.mode,
  content: r.content,
  accountId: r.account_id,
  identityAddress: r.identity_address,
  defaultNew: !!r.default_new,
  defaultReply: !!r.default_reply,
});

export async function settingsRoutes(app: FastifyInstance, _ctx: ModuleContext) {
  /* ───────────── Benutzereinstellungen ───────────── */

  app.get('/api/settings', async (req) => users.getSettings(req.user.id));

  app.put('/api/settings', { bodyLimit: SETTINGS_MAX_BYTES }, async (req) => {
    const patch = parse(z.record(z.string(), z.unknown()), req.body) as Partial<UserSettings>;
    // Größenprüfung (413) in saveSettings auf dem tief zusammengeführten, wirklich gespeicherten Objekt
    return users.saveSettings(req.user.id, patch);
  });

  /* ───────────── Signaturen ───────────── */

  app.get('/api/signatures', async (req) =>
    (getDb().prepare('SELECT * FROM signatures WHERE user_id = ? ORDER BY name').all(req.user.id) as SignatureRow[]).map(toSignature),
  );

  const clearDefaults = (userId: string, s: z.infer<typeof signatureSchema>, exceptId: string) => {
    // Pro Konto (bzw. global) darf es nur eine Standard-Signatur je Art geben
    const scope = s.accountId ?? null;
    if (s.defaultNew)
      getDb().prepare('UPDATE signatures SET default_new = 0 WHERE user_id = ? AND account_id IS ? AND id != ?').run(userId, scope, exceptId);
    if (s.defaultReply)
      getDb().prepare('UPDATE signatures SET default_reply = 0 WHERE user_id = ? AND account_id IS ? AND id != ?').run(userId, scope, exceptId);
  };

  app.post('/api/signatures', async (req) => {
    const s = parse(signatureSchema, req.body);
    assertBelowLimit('signatures', req.user.id, 'Signaturen');
    const id = uuid();
    getDb()
      .prepare(
        `INSERT INTO signatures (id, user_id, name, mode, content, account_id, identity_address, default_new, default_reply)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, req.user.id, s.name, s.mode, s.content, s.accountId ?? null, s.identityAddress ?? null, s.defaultNew ? 1 : 0, s.defaultReply ? 1 : 0);
    clearDefaults(req.user.id, s, id);
    return toSignature(getDb().prepare('SELECT * FROM signatures WHERE id = ? AND user_id = ?').get(id, req.user.id) as SignatureRow);
  });

  app.put<{ Params: { id: string } }>('/api/signatures/:id', async (req) => {
    const s = parse(signatureSchema, req.body);
    const r = getDb()
      .prepare(
        `UPDATE signatures SET name = ?, mode = ?, content = ?, account_id = ?, identity_address = ?, default_new = ?, default_reply = ?
         WHERE id = ? AND user_id = ?`,
      )
      .run(s.name, s.mode, s.content, s.accountId ?? null, s.identityAddress ?? null, s.defaultNew ? 1 : 0, s.defaultReply ? 1 : 0, req.params.id, req.user.id);
    if (r.changes === 0) throw new NotFoundError('Signatur');
    clearDefaults(req.user.id, s, req.params.id);
    // Antwort nur aus eigenen Signaturen (IDs anderer Benutzer liefern 404, nie deren Inhalt)
    const row = getDb().prepare('SELECT * FROM signatures WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id) as SignatureRow | undefined;
    if (!row) throw new NotFoundError('Signatur');
    return toSignature(row);
  });

  app.delete<{ Params: { id: string } }>('/api/signatures/:id', async (req) => {
    getDb().prepare('DELETE FROM signatures WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
    return { ok: true };
  });

  /* ───────────── Vorlagen / Textbausteine ───────────── */

  app.get('/api/templates', async (req) =>
    (getDb().prepare('SELECT id, name, subject, html FROM templates WHERE user_id = ? ORDER BY name').all(req.user.id) as Template[]),
  );

  app.post('/api/templates', async (req) => {
    const t = parse(templateSchema, req.body);
    assertBelowLimit('templates', req.user.id, 'Vorlagen');
    const id = uuid();
    getDb().prepare('INSERT INTO templates (id, user_id, name, subject, html) VALUES (?, ?, ?, ?, ?)').run(id, req.user.id, t.name, t.subject ?? null, t.html);
    return { id, ...t } satisfies Template;
  });

  app.put<{ Params: { id: string } }>('/api/templates/:id', async (req) => {
    const t = parse(templateSchema, req.body);
    const r = getDb()
      .prepare('UPDATE templates SET name = ?, subject = ?, html = ? WHERE id = ? AND user_id = ?')
      .run(t.name, t.subject ?? null, t.html, req.params.id, req.user.id);
    if (!r.changes) throw new NotFoundError('Vorlage');
    return { id: req.params.id, ...t } satisfies Template;
  });

  app.delete<{ Params: { id: string } }>('/api/templates/:id', async (req) => {
    getDb().prepare('DELETE FROM templates WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
    return { ok: true };
  });

  /* ───────────── Uploads (Anhänge, Bilder im Editor) ───────────── */

  // Limit je IP; zusätzlich begrenzt uploads.save die Summe offener Uploads je Benutzer (Kontingent, 413)
  app.post('/api/uploads', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req) => {
    // Schon vor dem Einlesen ablehnen, wenn das Kontingent erschöpft ist (spart das Puffern der Datei)
    uploads.assertQuota(req.user.id, 1);
    const file = await req.file({ limits: { fileSize: config.uploadMaxMb * 1024 * 1024 } });
    if (!file) throw new BadRequestError('Keine Datei übermittelt');
    const data = await file.toBuffer();
    if (file.file.truncated) throw new BadRequestError(`Datei größer als ${config.uploadMaxMb} MB`);
    return uploads.save(req.user.id, file.filename, file.mimetype, data);
  });

  app.get<{ Params: { id: string }; Querystring: { inline?: string } }>('/api/uploads/:id', async (req, reply) => {
    const u = uploads.get(req.user.id, req.params.id);
    return sendFile(reply, u, req.query.inline === '1');
  });

  /** Hochgeladene .eml-Datei als Nachricht lesen (Vorschau im Verfassen-Fenster) */
  app.get<{ Params: { id: string } }>('/api/uploads/:id/message', async (req) => {
    const u = uploads.get(req.user.id, req.params.id);
    if (!isRfc822(u)) throw new BadRequestError('Die Datei ist keine E-Mail-Nachricht');
    return (await parseRawMessage(u.data)).detail;
  });

  app.get<{ Params: { id: string; attId: string }; Querystring: { inline?: string } }>('/api/uploads/:id/message/attachments/:attId', async (req, reply) => {
    const u = uploads.get(req.user.id, req.params.id);
    if (!isRfc822(u)) throw new BadRequestError('Die Datei ist keine E-Mail-Nachricht');
    const att = (await parseRawMessage(u.data)).attachments.find((a) => a.info.id === req.params.attId);
    if (!att) throw new NotFoundError('Anhang');
    return sendFile(reply, { filename: att.info.filename, contentType: att.info.contentType, data: att.content }, req.query.inline === '1');
  });

  app.delete<{ Params: { id: string } }>('/api/uploads/:id', async (req) => {
    uploads.delete(req.user.id, req.params.id);
    return { ok: true };
  });
}

const isRfc822 = (u: { filename: string; contentType: string }) =>
  u.contentType.toLowerCase() === 'message/rfc822' || u.filename.toLowerCase().endsWith('.eml');
