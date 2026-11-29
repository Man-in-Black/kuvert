/** Konfiguration: Admin-Standard (URL, aktiv) und persönliche API-Tokens der Benutzer. */
import type { BookStackAdminConfig, BookStackUserConfig } from '@kuvert/shared';
import { getDb, kv } from '../../core/db.js';
import { decrypt, encrypt } from '../../core/crypto.js';
import { AppError } from '../../core/errors.js';
import { sameOrigin } from '../../core/http.js';
import { BookStackClient } from './client.js';

export const migrations = [
  {
    id: 'bookstack-001',
    sql: `
      CREATE TABLE bookstack_credentials (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        base_url TEXT,
        token_id TEXT NOT NULL,
        secret_enc TEXT NOT NULL,
        token_url TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
    `,
  },
];

interface CredRow {
  user_id: string;
  /** Eigene Adresse (überschreibt die Admin-URL) */
  base_url: string | null;
  token_id: string;
  secret_enc: string;
  /** Adresse, unter der die Zugangsdaten gespeichert wurden (nur dorthin werden sie gesendet) */
  token_url: string;
}

export const adminConfig = {
  get(): BookStackAdminConfig {
    const stored = kv.get<Partial<BookStackAdminConfig>>('bookstack', 'admin');
    const envUrl = process.env.BOOKSTACK_URL ?? '';
    return {
      enabled: stored?.enabled ?? !!envUrl,
      baseUrl: stored?.baseUrl ?? envUrl,
    };
  },
  set(cfg: BookStackAdminConfig) {
    kv.set('bookstack', 'admin', cfg);
  },
};

const disabled = () => new AppError(403, 'bookstack_disabled', 'Die BookStack-Anbindung ist vom Administrator deaktiviert');

export const credentials = {
  row(userId: string): CredRow | undefined {
    return getDb().prepare('SELECT * FROM bookstack_credentials WHERE user_id = ?').get(userId) as CredRow | undefined;
  },

  /** Adresse, an die die Anfragen des Benutzers gehen (eigene oder Admin-URL) */
  effectiveUrl(r: CredRow | undefined): string {
    return r?.base_url || adminConfig.get().baseUrl;
  },

  /** Darf der gespeicherte Token an diese Adresse? Nur an die Origin, unter der er gespeichert wurde. */
  usableAt(r: CredRow | undefined, url: string): boolean {
    return !!r && sameOrigin(r.token_url, url);
  },

  /** Eingerichtet und nutzbar (z. B. für den KI-Chat) – wirft nicht */
  ready(userId: string): boolean {
    if (!adminConfig.get().enabled) return false;
    const r = this.row(userId);
    return !!r && this.usableAt(r, this.effectiveUrl(r));
  },

  info(userId: string): BookStackUserConfig {
    const admin = adminConfig.get();
    const r = this.row(userId);
    return {
      enabled: admin.enabled,
      // Nach einer Adressänderung (z. B. durch den Admin) gilt der Token als nicht eingerichtet → neu eingeben
      configured: !!r && this.usableAt(r, this.effectiveUrl(r)),
      baseUrl: r?.base_url || admin.baseUrl || null,
      overrideUrl: r?.base_url || null,
      defaultBaseUrl: admin.baseUrl || null,
      tokenId: r?.token_id ?? null,
    };
  },

  /** tokenUrl: Adresse, gegen die der Token geprüft wurde (an sie ist er ab jetzt gebunden) */
  save(userId: string, tokenId: string, secret: string, baseUrl: string | null, tokenUrl: string) {
    getDb()
      .prepare(
        `INSERT INTO bookstack_credentials (user_id, base_url, token_id, secret_enc, token_url) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET base_url = excluded.base_url, token_id = excluded.token_id,
           secret_enc = excluded.secret_enc, token_url = excluded.token_url, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
      )
      .run(userId, baseUrl, tokenId, encrypt(secret), tokenUrl);
  },

  secret(userId: string): string | undefined {
    const r = this.row(userId);
    return r ? decrypt(r.secret_enc) : undefined;
  },

  delete(userId: string) {
    getDb().prepare('DELETE FROM bookstack_credentials WHERE user_id = ?').run(userId);
  },

  /** API-Client des Benutzers (wirft verständliche Fehler, wenn nicht eingerichtet) */
  client(userId: string): BookStackClient {
    const admin = adminConfig.get();
    if (!admin.enabled) throw disabled();
    const r = this.row(userId);
    if (!r) throw new AppError(409, 'bookstack_not_configured', 'Bitte zuerst einen BookStack-API-Token hinterlegen (Einstellungen → BookStack)');
    const url = r.base_url || admin.baseUrl;
    if (!url) throw new AppError(409, 'bookstack_not_configured', 'Keine URL von BookStack konfiguriert');
    // Token nie an eine andere Adresse senden als die, unter der er gespeichert wurde (z. B. nach Änderung der Admin-URL)
    if (!this.usableAt(r, url)) {
      throw new AppError(409, 'bookstack_not_configured', 'Die Adresse von BookStack hat sich geändert – bitte den API-Token unter „Einstellungen → BookStack“ erneut eingeben');
    }
    // Eigene Adresse des Benutzers → eingeschränkt (SSRF-Schutz); Admin-URL darf intern liegen
    return new BookStackClient(url, `${r.token_id}:${decrypt(r.secret_enc)}`, !!r.base_url);
  },

  disabled,
};
