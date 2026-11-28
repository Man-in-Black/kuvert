import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { UploadInfo } from '@kuvert/shared';
import { config } from '../config.js';
import { getDb, registerMigration } from './db.js';
import { uuid } from './crypto.js';
import { AppError, NotFoundError } from './errors.js';
import type { BinaryContent } from './providers.js';

const dir = path.join(config.dataDir, 'uploads');
fs.mkdirSync(dir, { recursive: true });

/**
 * Uploads aus verschlüsselter Herkunft (entschlüsselte S/MIME-Anhänge, z. B. beim Weiterleiten): `sensitive = 1`.
 * Sie liegen nur verschlüsselt auf dem Datenträger, leben höchstens SENSITIVE_TTL (statt 2 Tagen) und werden nach
 * dem Versand gelöscht. Als Migration hier registriert (läuft mit runMigrations nach den Kern-Migrationen) –
 * die ID nicht ändern, sonst liefe ALTER TABLE ein zweites Mal.
 */
registerMigration('core-uploads-001-sensitive', `ALTER TABLE uploads ADD COLUMN sensitive INTEGER NOT NULL DEFAULT 0;`);

/** Lebensdauer entschlüsselter Uploads, sofern nicht für einen geplanten Versand reserviert */
const SENSITIVE_TTL_SQL = '-2 hours';
const NOW_ISO_SQL = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
/** Bedingung „abgelaufener entschlüsselter Upload“ (Reservierung über keep_until hat Vorrang) */
const SENSITIVE_EXPIRED = `sensitive = 1 AND created_at < datetime('now', '${SENSITIVE_TTL_SQL}') AND (keep_until IS NULL OR keep_until < ${NOW_ISO_SQL})`;

/** Eigener Schlüssel (AES-256-GCM) für entschlüsselte Uploads – abgeleitet vom App-Secret, getrennt vom DB-Schlüssel */
const FILE_KEY = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(config.appSecret), Buffer.from('kuvert-salt'), Buffer.from('uploads-v1'), 32));
const FILE_MAGIC = Buffer.from('KVU1');

function sealFile(data: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', FILE_KEY, iv);
  const enc = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([FILE_MAGIC, iv, cipher.getAuthTag(), enc]);
}

function openFile(data: Buffer): Buffer {
  if (data.length < 32 || !data.subarray(0, 4).equals(FILE_MAGIC)) throw new Error('Ungültige verschlüsselte Upload-Datei');
  const decipher = crypto.createDecipheriv('aes-256-gcm', FILE_KEY, data.subarray(4, 16));
  decipher.setAuthTag(data.subarray(16, 32));
  return Buffer.concat([decipher.update(data.subarray(32)), decipher.final()]);
}

/**
 * Upload-IDs sind immer UUIDs. Der Router dekodiert %2F in Parametern – ohne diese Prüfung ergäbe
 * `..%2Fapp-secret.key` einen Pfad außerhalb des Upload-Ordners.
 */
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function fileOf(id: string): string | null {
  if (!UPLOAD_ID.test(id)) return null;
  const file = path.resolve(dir, id);
  return path.dirname(file) === path.resolve(dir) ? file : null;
}

/**
 * Kontingent je Benutzer: Summe aller offenen Uploads (inkl. für späteren Versand reservierter). Uploads leben bis zu
 * 2 Tage – ohne Obergrenze ließe sich der Datenträger mit vielen Einzel-Uploads füllen. Mindestens eine Datei der
 * zulässigen Höchstgröße (UPLOAD_MAX_MB) muss immer passen.
 */
const QUOTA_USER_BYTES = 500 * 1024 * 1024;
const QUOTA_GUEST_BYTES = 100 * 1024 * 1024;

function quotaFor(userId: string): number {
  const guest = (getDb().prepare('SELECT is_guest FROM users WHERE id = ?').get(userId) as { is_guest: number } | undefined)?.is_guest;
  return Math.max(guest ? QUOTA_GUEST_BYTES : QUOTA_USER_BYTES, config.uploadMaxMb * 1024 * 1024);
}

/** Temporärer Speicher für Anhänge (Composer-Uploads, aus Cloud importierte Dateien). */
export const uploads = {
  /** Belegter Speicher (Bytes) der offenen Uploads eines Benutzers */
  usage(userId: string): number {
    return (getDb().prepare('SELECT COALESCE(SUM(size), 0) AS n FROM uploads WHERE user_id = ?').get(userId) as { n: number }).n;
  },

  /** Wirft 413, wenn das Kontingent mit `bytes` zusätzlich überschritten wäre */
  assertQuota(userId: string, bytes: number) {
    const quota = quotaFor(userId);
    if (this.usage(userId) + bytes > quota) {
      throw new AppError(
        413,
        'upload_quota',
        `Zu viele offene Uploads (höchstens ${Math.round(quota / 1024 / 1024)} MB) – bitte nicht mehr benötigte Anhänge entfernen oder später erneut versuchen`,
      );
    }
  },

  /**
   * `sensitive`: Inhalt stammt aus einer verschlüsselten Nachricht → verschlüsselt ablegen, kurz befristen,
   * nach dem Versand löschen (siehe oben).
   */
  save(userId: string, filename: string, contentType: string, data: Buffer, opts: { sensitive?: boolean } = {}): UploadInfo {
    // Prüfen und Eintragen laufen synchron hintereinander – parallele Uploads können das Kontingent nicht überholen
    this.assertQuota(userId, data.length);
    const id = uuid();
    fs.writeFileSync(path.join(dir, id), opts.sensitive ? sealFile(data) : data, { mode: 0o600 });
    getDb()
      .prepare('INSERT INTO uploads (id, user_id, filename, content_type, size, sensitive) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, userId, filename, contentType || 'application/octet-stream', data.length, opts.sensitive ? 1 : 0);
    return { id, filename, contentType: contentType || 'application/octet-stream', size: data.length };
  },

  get(userId: string, id: string): BinaryContent & { size: number } {
    const row = getDb()
      .prepare(`SELECT filename, content_type, size, sensitive, (${SENSITIVE_EXPIRED}) AS expired FROM uploads WHERE id = ? AND user_id = ?`)
      .get(id, userId) as { filename: string; content_type: string; size: number; sensitive: number; expired: number } | undefined;
    const file = fileOf(id);
    if (!row || !file || !fs.existsSync(file)) throw new NotFoundError('Upload');
    // Abgelaufene entschlüsselte Uploads nicht mehr ausliefern – auch wenn das stündliche Aufräumen noch aussteht
    if (row.expired) {
      this.delete(userId, id);
      throw new NotFoundError('Upload');
    }
    const raw = fs.readFileSync(file);
    return { filename: row.filename, contentType: row.content_type, data: row.sensitive ? openFile(raw) : raw, size: row.size };
  },

  /** Upload bis zu einem Zeitpunkt aufbewahren (z. B. für "später senden") */
  keepUntil(userId: string, ids: string[], until: Date) {
    const stmt = getDb().prepare('UPDATE uploads SET keep_until = ? WHERE id = ? AND user_id = ?');
    for (const id of ids) stmt.run(until.toISOString(), id, userId);
  },

  delete(userId: string, id: string) {
    const file = fileOf(id);
    if (!file) return;
    // Datei nur entfernen, wenn der Upload wirklich diesem Benutzer gehörte
    const res = getDb().prepare('DELETE FROM uploads WHERE id = ? AND user_id = ?').run(id, userId);
    if (res.changes) fs.rmSync(file, { force: true });
  },

  /**
   * Nach dem Versand bzw. Verwerfen einer Nachricht: entschlüsselte Uploads sofort löschen, bei den übrigen nur die
   * Reservierung (keep_until) aufheben – sie verfallen dann regulär nach 2 Tagen.
   */
  finish(userId: string, ids: string[]) {
    const db = getDb();
    const sensitive = db.prepare('SELECT 1 FROM uploads WHERE id = ? AND user_id = ? AND sensitive = 1');
    const release = db.prepare('UPDATE uploads SET keep_until = NULL WHERE id = ? AND user_id = ?');
    for (const id of new Set(ids)) {
      if (sensitive.get(id, userId)) this.delete(userId, id);
      else release.run(id, userId);
    }
  },

  /** Entfernt abgelaufene entschlüsselte Uploads (läuft häufiger als cleanup, siehe MailService) */
  cleanupSensitive() {
    const rows = getDb().prepare(`SELECT id FROM uploads WHERE ${SENSITIVE_EXPIRED}`).all() as { id: string }[];
    for (const r of rows) {
      getDb().prepare('DELETE FROM uploads WHERE id = ?').run(r.id);
      const file = fileOf(r.id);
      if (file) fs.rmSync(file, { force: true });
    }
  },

  /** Entfernt Uploads älter als 2 Tage (sofern nicht für geplanten Versand reserviert) und abgelaufene entschlüsselte */
  cleanup() {
    this.cleanupSensitive();
    const rows = getDb()
      .prepare(
        `SELECT id FROM uploads WHERE created_at < datetime('now', '-2 days')
         AND (keep_until IS NULL OR keep_until < strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
      )
      .all() as { id: string }[];
    for (const r of rows) {
      getDb().prepare('DELETE FROM uploads WHERE id = ?').run(r.id);
      fs.rmSync(path.join(dir, r.id), { force: true });
    }
  },
};
