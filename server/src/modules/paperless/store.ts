/** Konfiguration: Admin-Standard (URL, aktiv) und persönliche API-Tokens der Benutzer. */
import type { PaperlessAdminConfig, PaperlessUserConfig } from '@kuvert/shared';
import { getDb, kv } from '../../core/db.js';
import { decrypt, encrypt } from '../../core/crypto.js';
import { AppError } from '../../core/errors.js';
import { sameOrigin } from '../../core/http.js';
import { PaperlessClient } from './client.js';

export const migrations = [
  {
    id: 'paperless-001',
    sql: `
      CREATE TABLE paperless_credentials (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        base_url TEXT,
        token_enc TEXT NOT NULL,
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
    id: 'paperless-002-token-url',
    sql: `
      ALTER TABLE paperless_credentials ADD COLUMN token_url TEXT;
      UPDATE paperless_credentials SET token_url = base_url WHERE base_url IS NOT NULL AND base_url != '';
      UPDATE paperless_credentials SET token_url = (
        SELECT NULLIF(json_extract(value_json, '$.baseUrl'), '') FROM kv WHERE scope = 'paperless' AND key = 'admin'
      ) WHERE token_url IS NULL;
    `,
  },
];

interface CredRow {
  user_id: string;
  base_url: string | null;
  /** Adresse, unter der die Zugangsdaten gespeichert wurden (nur dorthin werden sie gesendet) */
  token_url: string | null;
  token_enc: string;
}

export const adminConfig = {
  get(): PaperlessAdminConfig {
    const stored = kv.get<Partial<PaperlessAdminConfig>>('paperless', 'admin');
    const envUrl = process.env.PAPERLESS_URL ?? '';
    return {
      enabled: stored?.enabled ?? !!envUrl,
      baseUrl: stored?.baseUrl ?? envUrl,
    };
  },
  set(cfg: PaperlessAdminConfig) {
    kv.set('paperless', 'admin', cfg);
  },
};

const disabled = () => new AppError(403, 'paperless_disabled', 'Die Paperless-Anbindung ist vom Administrator deaktiviert');

export const credentials = {
  row(userId: string): CredRow | undefined {
    return getDb().prepare('SELECT * FROM paperless_credentials WHERE user_id = ?').get(userId) as CredRow | undefined;
  },

  /** Adresse, an die die Anfragen des Benutzers gehen (eigene oder Admin-URL) */
  effectiveUrl(r: CredRow | undefined): string {
    return r?.base_url || adminConfig.get().baseUrl;
  },

  /** Darf der gespeicherte Token an diese Adresse? Nur an die Origin, unter der er gespeichert wurde. */
  usableAt(r: CredRow | undefined, url: string): boolean {
    return !!r && sameOrigin(r.token_url, url);
  },

  info(userId: string): PaperlessUserConfig {
    const admin = adminConfig.get();
    const r = this.row(userId);
    const token = r ? decrypt(r.token_enc) : null;
    return {
      enabled: admin.enabled,
      // Nach einer Adressänderung (z. B. durch den Admin) gilt der Token als nicht eingerichtet → neu eingeben
      configured: !!r && this.usableAt(r, this.effectiveUrl(r)),
      baseUrl: r?.base_url || admin.baseUrl || null,
      overrideUrl: r?.base_url || null,
      defaultBaseUrl: admin.baseUrl || null,
      tokenHint: token ? `${token.slice(0, 4)}…${token.slice(-4)}` : null,
    };
  },

  /** tokenUrl: Adresse, gegen die der Token geprüft wurde (an sie ist er ab jetzt gebunden) */
  save(userId: string, token: string, baseUrl: string | null, tokenUrl: string) {
    getDb()
      .prepare(
        `INSERT INTO paperless_credentials (user_id, base_url, token_enc, token_url) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET base_url = excluded.base_url, token_enc = excluded.token_enc,
           token_url = excluded.token_url, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      )
      .run(userId, baseUrl, encrypt(token), tokenUrl);
  },

  /** Einmalig: Bestand ohne Bindung (Admin-URL nur aus der Umgebung) an die aktuelle Admin-URL binden */
  bindLegacy() {
    if (kv.get<boolean>('paperless', 'token_url_bound')) return;
    const url = adminConfig.get().baseUrl;
    if (url) getDb().prepare('UPDATE paperless_credentials SET token_url = ? WHERE token_url IS NULL AND base_url IS NULL').run(url);
    kv.set('paperless', 'token_url_bound', true);
  },

  token(userId: string): string | undefined {
    const r = this.row(userId);
    return r ? decrypt(r.token_enc) : undefined;
  },

  delete(userId: string) {
    getDb().prepare('DELETE FROM paperless_credentials WHERE user_id = ?').run(userId);
  },

  /** API-Client des Benutzers (wirft verständliche Fehler, wenn nicht eingerichtet) */
  client(userId: string): PaperlessClient {
    const admin = adminConfig.get();
    if (!admin.enabled) throw disabled();
    const r = this.row(userId);
    if (!r) throw new AppError(409, 'paperless_not_configured', 'Bitte zuerst einen Paperless-API-Token hinterlegen (Einstellungen → Paperless)');
    const url = r.base_url || admin.baseUrl;
    if (!url) throw new AppError(409, 'paperless_not_configured', 'Keine URL von Paperless konfiguriert');
    // Token nie an eine andere Adresse senden als die, unter der er gespeichert wurde (z. B. nach Änderung der Admin-URL)
    if (!this.usableAt(r, url)) {
      throw new AppError(409, 'paperless_not_configured', 'Die Adresse von Paperless hat sich geändert – bitte den API-Token unter „Einstellungen → Paperless“ erneut eingeben');
    }
    // Eigene Adresse des Benutzers → eingeschränkt (SSRF-Schutz); Admin-URL darf intern liegen
    return new PaperlessClient(url, decrypt(r.token_enc), !!r.base_url);
  },

  disabled,
};
