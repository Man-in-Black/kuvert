/** Konfiguration: Admin-Standard (URL, aktiv) und persönliche API-Schlüssel der Benutzer. */
import type { ArchiverAdminConfig, ArchiverUserConfig } from '@kuvert/shared';
import { getDb, kv } from '../../core/db.js';
import { decrypt, encrypt } from '../../core/crypto.js';
import { AppError } from '../../core/errors.js';
import { sameOrigin } from '../../core/http.js';
import { ArchiverClient } from './client.js';

export const migrations = [
  {
    id: 'mailarchiver-001',
    sql: `
      CREATE TABLE mailarchiver_credentials (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        base_url TEXT,
        api_key_enc TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
    `,
  },
  {
    /*
     * Gespeicherte Zugangsdaten an die Adresse binden, für die sie eingegeben wurden (token_url). Ohne Bindung
     * würde ein gespeicherter Schlüssel nach einer Änderung der Admin-URL an den neuen Server geschickt.
     * Bestand: eigene Adresse übernehmen, sonst trägt init() einmalig die aktuelle Admin-URL ein.
     */
    id: 'mailarchiver-002-token-url',
    sql: `
      ALTER TABLE mailarchiver_credentials ADD COLUMN token_url TEXT;
      UPDATE mailarchiver_credentials SET token_url = base_url WHERE base_url IS NOT NULL AND base_url != '';
      UPDATE mailarchiver_credentials SET token_url = (
        SELECT NULLIF(json_extract(value_json, '$.baseUrl'), '') FROM kv WHERE scope = 'mailarchiver' AND key = 'admin'
      ) WHERE token_url IS NULL;
    `,
  },
];

interface CredRow {
  user_id: string;
  base_url: string | null;
  /** Adresse, unter der die Zugangsdaten gespeichert wurden (nur dorthin werden sie gesendet) */
  token_url: string | null;
  api_key_enc: string;
}

export const adminConfig = {
  get(): ArchiverAdminConfig {
    const stored = kv.get<Partial<ArchiverAdminConfig>>('mailarchiver', 'admin');
    const envUrl = process.env.MAILARCHIVER_URL ?? '';
    return {
      enabled: stored?.enabled ?? !!envUrl,
      baseUrl: stored?.baseUrl ?? envUrl,
    };
  },
  set(cfg: ArchiverAdminConfig) {
    kv.set('mailarchiver', 'admin', cfg);
  },
};

export const credentials = {
  row(userId: string): CredRow | undefined {
    return getDb().prepare('SELECT * FROM mailarchiver_credentials WHERE user_id = ?').get(userId) as CredRow | undefined;
  },

  /** Adresse, an die die Anfragen des Benutzers gehen (eigene oder Admin-URL) */
  effectiveUrl(r: CredRow | undefined): string {
    return r?.base_url || adminConfig.get().baseUrl;
  },

  /** Darf der gespeicherte Schlüssel an diese Adresse? Nur an die Origin, unter der er gespeichert wurde. */
  usableAt(r: CredRow | undefined, url: string): boolean {
    return !!r && sameOrigin(r.token_url, url);
  },

  info(userId: string): ArchiverUserConfig {
    const admin = adminConfig.get();
    const r = this.row(userId);
    const key = r ? decrypt(r.api_key_enc) : null;
    return {
      enabled: admin.enabled,
      // Nach einer Adressänderung (z. B. durch den Admin) gilt der Schlüssel als nicht eingerichtet → neu eingeben
      configured: !!r && this.usableAt(r, this.effectiveUrl(r)),
      baseUrl: r?.base_url || admin.baseUrl || null,
      overrideUrl: r?.base_url || null,
      defaultBaseUrl: admin.baseUrl || null,
      keyHint: key ? `${key.slice(0, 6)}…${key.slice(-4)}` : null,
    };
  },

  /** tokenUrl: Adresse, gegen die der Schlüssel geprüft wurde (an sie ist er ab jetzt gebunden) */
  save(userId: string, apiKey: string, baseUrl: string | null, tokenUrl: string) {
    getDb()
      .prepare(
        `INSERT INTO mailarchiver_credentials (user_id, base_url, api_key_enc, token_url) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET base_url = excluded.base_url, api_key_enc = excluded.api_key_enc,
           token_url = excluded.token_url, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      )
      .run(userId, baseUrl, encrypt(apiKey), tokenUrl);
  },

  /** Einmalig: Bestand ohne Bindung (Admin-URL nur aus der Umgebung) an die aktuelle Admin-URL binden */
  bindLegacy() {
    if (kv.get<boolean>('mailarchiver', 'token_url_bound')) return;
    const url = adminConfig.get().baseUrl;
    if (url) getDb().prepare('UPDATE mailarchiver_credentials SET token_url = ? WHERE token_url IS NULL AND base_url IS NULL').run(url);
    kv.set('mailarchiver', 'token_url_bound', true);
  },

  apiKey(userId: string): string | undefined {
    const r = this.row(userId);
    return r ? decrypt(r.api_key_enc) : undefined;
  },

  delete(userId: string) {
    getDb().prepare('DELETE FROM mailarchiver_credentials WHERE user_id = ?').run(userId);
  },

  /** API-Client des Benutzers (wirft verständliche Fehler, wenn nicht eingerichtet) */
  client(userId: string): ArchiverClient {
    const admin = adminConfig.get();
    if (!admin.enabled) throw new AppError(403, 'archiver_disabled', 'Die Mail-Archiver-Anbindung ist vom Administrator deaktiviert');
    const r = this.row(userId);
    if (!r) throw new AppError(409, 'archiver_not_configured', 'Bitte zuerst einen Mail-Archiver-API-Schlüssel hinterlegen');
    const url = r.base_url || admin.baseUrl;
    if (!url) throw new AppError(409, 'archiver_not_configured', 'Keine URL des Mail-Archivers konfiguriert');
    // Schlüssel nie an eine andere Adresse senden als die, unter der er gespeichert wurde (z. B. nach Änderung der Admin-URL)
    if (!this.usableAt(r, url)) {
      throw new AppError(409, 'archiver_not_configured', 'Die Adresse des Mail-Archivers hat sich geändert – bitte den API-Schlüssel erneut eingeben');
    }
    // Eigene Adresse des Benutzers → eingeschränkt (SSRF-Schutz); Admin-URL darf intern liegen
    return new ArchiverClient(url, decrypt(r.api_key_enc), !!r.base_url);
  },
};
