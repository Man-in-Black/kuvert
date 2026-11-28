/** Persistenz: mailcow-Instanzen (Admin) und Verknüpfungen Benutzer ↔ Postfach. */
import { registerTrustedHosts } from '../../core/safe-fetch.js';
import type { MailcowInstanceInfo, MailcowLink } from '@kuvert/shared';
import { getDb } from '../../core/db.js';
import { decrypt, encrypt, uuid } from '../../core/crypto.js';
import { BadRequestError, NotFoundError } from '../../core/errors.js';
import { MailcowClient } from './client.js';

export const migrations = [
  {
    id: 'mailcow-001',
    sql: `
      CREATE TABLE mailcow_instances (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        base_url TEXT NOT NULL,
        api_key_enc TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE TABLE mailcow_links (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        instance_id TEXT NOT NULL REFERENCES mailcow_instances(id) ON DELETE CASCADE,
        mailbox TEXT NOT NULL COLLATE NOCASE,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        PRIMARY KEY (user_id, instance_id, mailbox)
      );
    `,
  },
  {
    /*
     * Automatisch angelegte Verknüpfungen (aus einem Kuvert-Konto) kennzeichnen. Bestehende Verknüpfungen gelten
     * als automatisch, wenn das Audit-Log keine Verknüpfung bzw. Provisionierung durch einen Admin belegt.
     */
    id: 'mailcow-002',
    sql: `
      ALTER TABLE mailcow_links ADD COLUMN auto INTEGER NOT NULL DEFAULT 0;
      UPDATE mailcow_links SET auto = 1 WHERE NOT EXISTS (
        SELECT 1 FROM audit_log a
        WHERE a.action IN ('mailcow.link_added', 'mailcow.provisioned')
          AND a.user_id = mailcow_links.user_id
          AND lower(json_extract(a.details_json, '$.mailbox')) = lower(mailcow_links.mailbox)
      );
    `,
  },
];

interface InstanceRow {
  id: string;
  name: string;
  base_url: string;
  api_key_enc: string;
  created_at: string;
}

/** Normalisiert die Basis-URL (https ergänzen, /api und Schrägstriche entfernen) */
export function normalizeBaseUrl(v: string): string {
  let s = (v ?? '').trim();
  if (!s) throw new BadRequestError('URL der mailcow-Instanz fehlt');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/(api(\/v1)?\/?)?$/i, '').replace(/(?<!\/)\/+$/, '')}`;
  } catch {
    throw new BadRequestError('URL der mailcow-Instanz ist ungültig');
  }
}

export function hostnameOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return baseUrl;
  }
}

const toInfo = (r: InstanceRow): MailcowInstanceInfo => {
  const key = decrypt(r.api_key_enc);
  return {
    id: r.id,
    name: r.name,
    baseUrl: r.base_url,
    hostname: hostnameOf(r.base_url),
    keyHint: key.length > 4 ? `…${key.slice(-4)}` : '…',
    createdAt: r.created_at,
  };
};

export const instances = {
  list(): MailcowInstanceInfo[] {
    return (getDb().prepare('SELECT * FROM mailcow_instances ORDER BY created_at').all() as InstanceRow[]).map(toInfo);
  },

  get(id: string): MailcowInstanceInfo {
    const r = getDb().prepare('SELECT * FROM mailcow_instances WHERE id = ?').get(id) as InstanceRow | undefined;
    if (!r) throw new NotFoundError('mailcow-Instanz');
    return toInfo(r);
  },

  findByHost(host: string): MailcowInstanceInfo | undefined {
    const h = host.trim().toLowerCase();
    return this.list().find((i) => i.hostname.toLowerCase() === h);
  },

  client(id: string): MailcowClient {
    const r = getDb().prepare('SELECT * FROM mailcow_instances WHERE id = ?').get(id) as InstanceRow | undefined;
    if (!r) throw new NotFoundError('mailcow-Instanz');
    return new MailcowClient(r.base_url, decrypt(r.api_key_enc));
  },

  create(input: { name: string; baseUrl: string; apiKey: string }): MailcowInstanceInfo {
    const id = uuid();
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    getDb()
      .prepare('INSERT INTO mailcow_instances (id, name, base_url, api_key_enc) VALUES (?, ?, ?, ?)')
      .run(id, input.name.trim() || hostnameOf(baseUrl), baseUrl, encrypt(input.apiKey.trim()));
    return this.get(id);
  },

  update(id: string, patch: { name?: string; baseUrl?: string; apiKey?: string }): MailcowInstanceInfo {
    const r = getDb().prepare('SELECT * FROM mailcow_instances WHERE id = ?').get(id) as InstanceRow | undefined;
    if (!r) throw new NotFoundError('mailcow-Instanz');
    const baseUrl = patch.baseUrl ? normalizeBaseUrl(patch.baseUrl) : r.base_url;
    // Gespeicherten API-Schlüssel nie an eine neue Adresse senden (wie checkSecretTargets): Adresse nur mit neuem Schlüssel ändern
    if (baseUrl !== r.base_url && !patch.apiKey?.trim()) {
      throw new BadRequestError('Die Adresse wurde geändert – bitte den API-Schlüssel der mailcow-Instanz erneut eingeben');
    }
    getDb()
      .prepare('UPDATE mailcow_instances SET name = ?, base_url = ?, api_key_enc = ? WHERE id = ?')
      .run(
        patch.name?.trim() || r.name,
        baseUrl,
        patch.apiKey?.trim() ? encrypt(patch.apiKey.trim()) : r.api_key_enc,
        id,
      );
    return this.get(id);
  },

  delete(id: string) {
    getDb().prepare('DELETE FROM mailcow_instances WHERE id = ?').run(id);
  },
};

export const links = {
  forUser(userId: string): MailcowLink[] {
    return (
      getDb()
        .prepare(
          `SELECT l.user_id, l.instance_id, l.mailbox, l.created_at, i.name AS instance_name FROM mailcow_links l
           JOIN mailcow_instances i ON i.id = l.instance_id WHERE l.user_id = ? ORDER BY l.mailbox`,
        )
        .all(userId) as { user_id: string; instance_id: string; mailbox: string; created_at: string; instance_name: string }[]
    ).map((r) => ({ userId: r.user_id, instanceId: r.instance_id, instanceName: r.instance_name, mailbox: r.mailbox, createdAt: r.created_at }));
  },

  all(): MailcowLink[] {
    return (
      getDb()
        .prepare(
          `SELECT l.*, i.name AS instance_name, u.email AS user_email FROM mailcow_links l
           JOIN mailcow_instances i ON i.id = l.instance_id JOIN users u ON u.id = l.user_id ORDER BY u.email, l.mailbox`,
        )
        .all() as { user_id: string; instance_id: string; mailbox: string; created_at: string; instance_name: string; user_email: string }[]
    ).map((r) => ({
      userId: r.user_id,
      userEmail: r.user_email,
      instanceId: r.instance_id,
      instanceName: r.instance_name,
      mailbox: r.mailbox,
      createdAt: r.created_at,
    }));
  },

  /**
   * Verknüpfung anlegen. auto = aus einem Kuvert-Konto abgeleitet (nicht vom Admin); eine Admin-Verknüpfung
   * bleibt dauerhaft manuell, auch wenn später dasselbe Postfach automatisch erkannt wird.
   */
  add(userId: string, instanceId: string, mailbox: string, opts: { auto?: boolean } = {}) {
    getDb()
      .prepare(
        `INSERT INTO mailcow_links (user_id, instance_id, mailbox, auto) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, instance_id, mailbox) DO UPDATE SET auto = MIN(auto, excluded.auto)`,
      )
      .run(userId, instanceId, mailbox.trim().toLowerCase(), opts.auto ? 1 : 0);
  },

  remove(userId: string, instanceId: string, mailbox: string) {
    getDb().prepare('DELETE FROM mailcow_links WHERE user_id = ? AND instance_id = ? AND mailbox = ?').run(userId, instanceId, mailbox.trim().toLowerCase());
  },

  has(userId: string, instanceId: string, mailbox: string): boolean {
    return !!this.get(userId, instanceId, mailbox);
  },

  get(userId: string, instanceId: string, mailbox: string): { auto: boolean } | undefined {
    const r = getDb()
      .prepare('SELECT auto FROM mailcow_links WHERE user_id = ? AND instance_id = ? AND mailbox = ?')
      .get(userId, instanceId, mailbox.trim().toLowerCase()) as { auto: number } | undefined;
    return r ? { auto: !!r.auto } : undefined;
  },

  /** Automatische Verknüpfungen eines Benutzers */
  autoForUser(userId: string): { instanceId: string; mailbox: string }[] {
    return getDb()
      .prepare('SELECT instance_id AS instanceId, mailbox FROM mailcow_links WHERE user_id = ? AND auto = 1')
      .all(userId) as { instanceId: string; mailbox: string }[];
  },
};

// Vom Admin angelegte mailcow-Server dürfen intern liegen: Benutzer verbinden darüber ihr Postfach (IMAP/SMTP/SOGo),
// der SSRF-Schutz für selbst eingetragene Server soll diese Ziele nicht sperren.
// Nur die Mail- und SOGo-Ports – andere Dienste auf demselben Host bleiben für Benutzer gesperrt.
registerTrustedHosts(() => instances.list().map((i) => ({ host: i.hostname, ports: [143, 465, 587, 993, 443] })));
