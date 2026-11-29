/**
 * Ausgehende Webhooks: Ereignisse (neue Mail, Erinnerung, Versandstatus …) werden
 * als JSON per POST an eine URL geschickt – z. B. für n8n, Node-RED, Home Assistant.
 *
 * Signatur (Header):
 *  - X-Kuvert-Timestamp    = Unix-Zeit in Sekunden beim Versand
 *  - X-Kuvert-Signature-V2 = sha256=<HMAC-SHA256(secret, `${timestamp}.${body}`)>  ← empfohlen: Empfänger prüfen
 *    zusätzlich, dass der Zeitstempel höchstens ~5 Minuten alt ist (Schutz vor Wiedereinspielen)
 *  - X-Kuvert-Signature    = sha256=<HMAC-SHA256(secret, body)>  ← bisheriges Format, bleibt aus Kompatibilität
 *
 * Ziele sind vom Benutzer eingetragen → Zustellung nur an erlaubte Adressen (safe-fetch), ohne Weiterleitungen.
 */
import crypto from 'node:crypto';
import net from 'node:net';
import type { FastifyBaseLogger } from 'fastify';
import { WEBHOOK_EVENTS, type ServerEvent, type Webhook, type WebhookCreated, type WebhookEvent } from '@kuvert/shared';
import { getDb } from './db.js';
import { decrypt, encrypt, uuid } from './crypto.js';
import { AppError, NotFoundError } from './errors.js';
import type { EventBus } from './events.js';
import { assertAddressAllowed, safeFetch } from './safe-fetch.js';

/** Obergrenze je Benutzer (jedes Ereignis erzeugt je Webhook eine Zustellung) */
export const MAX_WEBHOOKS_PER_USER = 20;

interface WebhookRow {
  id: string;
  user_id: string;
  name: string;
  url: string;
  events_json: string;
  secret_enc: string;
  active: number;
  last_delivery_at: string | null;
  last_status: number | null;
  last_error: string | null;
  created_at: string;
}

const toWebhook = (r: WebhookRow): Webhook => ({
  id: r.id,
  name: r.name,
  url: r.url,
  events: JSON.parse(r.events_json) as WebhookEvent[],
  active: !!r.active,
  createdAt: r.created_at,
  lastDeliveryAt: r.last_delivery_at,
  lastStatus: r.last_status,
  lastError: r.last_error,
});

/** Offensichtlich interne Ziele (IP-Literal) schon beim Speichern ablehnen; Hostnamen prüft die Zustellung */
export function checkWebhookTarget(url: string) {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return;
  }
  if (net.isIP(host)) assertAddressAllowed(host, host);
}

/**
 * Darf an den Webhook (noch) zugestellt werden? Besitzer existiert und ist nicht gesperrt. Ein abgeschalteter Webhook
 * gilt nur für Ereignisse als gesperrt – den Test (webhooks.test) darf der Benutzer auch für abgeschaltete auslösen.
 */
function deliverable(id: string, requireActive = false): boolean {
  return !!getDb()
    .prepare(`SELECT 1 FROM webhooks w JOIN users u ON u.id = w.user_id WHERE w.id = ? AND u.disabled = 0${requireActive ? ' AND w.active = 1' : ''}`)
    .get(id);
}

/** Signatur-Header einer Zustellung (siehe Kopfkommentar) */
export function signatureHeaders(secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)): Record<string, string> {
  const hmac = (data: string) => crypto.createHmac('sha256', secret).update(data).digest('hex');
  return {
    'X-Kuvert-Timestamp': String(timestamp),
    'X-Kuvert-Signature-V2': `sha256=${hmac(`${timestamp}.${body}`)}`,
    'X-Kuvert-Signature': `sha256=${hmac(body)}`,
  };
}

export const webhooks = {
  list(userId: string): Webhook[] {
    return (getDb().prepare('SELECT * FROM webhooks WHERE user_id = ? ORDER BY created_at').all(userId) as WebhookRow[]).map(toWebhook);
  },

  create(userId: string, input: { name: string; url: string; events: WebhookEvent[]; active?: boolean }): WebhookCreated {
    checkWebhookTarget(input.url);
    const count = (getDb().prepare('SELECT COUNT(*) AS n FROM webhooks WHERE user_id = ?').get(userId) as { n: number }).n;
    if (count >= MAX_WEBHOOKS_PER_USER) throw new AppError(400, 'webhook_limit', `Höchstens ${MAX_WEBHOOKS_PER_USER} Webhooks je Benutzer`);
    const id = uuid();
    const secret = `whsec_${crypto.randomBytes(24).toString('base64url')}`;
    getDb()
      .prepare('INSERT INTO webhooks (id, user_id, name, url, events_json, secret_enc, active) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, userId, input.name, input.url, JSON.stringify(input.events), encrypt(secret), input.active === false ? 0 : 1);
    return { webhook: toWebhook(getDb().prepare('SELECT * FROM webhooks WHERE id = ?').get(id) as WebhookRow), secret };
  },

  update(userId: string, id: string, patch: { name?: string; url?: string; events?: WebhookEvent[]; active?: boolean }): Webhook {
    const r = getDb().prepare('SELECT * FROM webhooks WHERE id = ? AND user_id = ?').get(id, userId) as WebhookRow | undefined;
    if (!r) throw new NotFoundError('Webhook');
    if (patch.url) checkWebhookTarget(patch.url);
    getDb()
      .prepare('UPDATE webhooks SET name = ?, url = ?, events_json = ?, active = ? WHERE id = ?')
      .run(patch.name ?? r.name, patch.url ?? r.url, JSON.stringify(patch.events ?? JSON.parse(r.events_json)), patch.active === undefined ? r.active : patch.active ? 1 : 0, id);
    return toWebhook(getDb().prepare('SELECT * FROM webhooks WHERE id = ?').get(id) as WebhookRow);
  },

  delete(userId: string, id: string) {
    getDb().prepare('DELETE FROM webhooks WHERE id = ? AND user_id = ?').run(id, userId);
  },

  /**
   * Alle aktiven Webhooks eines Benutzers abschalten (nicht löschen) – zusammen mit dem Widerruf seiner API-Tokens
   * (Passwortwechsel, Zurücksetzen, „überall abmelden“, Sperren). Liefert die Anzahl abgeschalteter Webhooks.
   */
  deactivateAllForUser(userId: string): number {
    return getDb().prepare('UPDATE webhooks SET active = 0 WHERE user_id = ? AND active = 1').run(userId).changes;
  },

  /** Zustellung mit bis zu 3 Versuchen; Ergebnis wird am Webhook vermerkt */
  async deliver(row: WebhookRow, event: string, data: unknown, log?: FastifyBaseLogger): Promise<{ status: number | null; error: string | null }> {
    const body = JSON.stringify({ id: uuid(), event, createdAt: new Date().toISOString(), data });
    const secret = decrypt(row.secret_enc);
    let status: number | null = null;
    let error: string | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      // Benutzer inzwischen gesperrt bzw. gelöscht oder Webhook abgeschaltet (auch zwischen den Versuchen): nichts mehr senden
      if (!deliverable(row.id, event !== 'test')) {
        error = 'Zustellung abgebrochen (Webhook deaktiviert oder Benutzer gesperrt)';
        break;
      }
      try {
        // Zeitstempel je Versuch neu, damit Empfänger auch Wiederholungen annehmen
        const res = await safeFetch(row.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'Kuvert-Webhook/1.0', 'X-Kuvert-Event': event, ...signatureHeaders(secret, body) },
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        });
        await res.body?.cancel().catch(() => undefined);
        status = res.status;
        error = res.ok ? null : res.status >= 300 && res.status < 400 ? `HTTP ${res.status} (Weiterleitungen werden nicht verfolgt)` : `HTTP ${res.status}`;
        if (res.ok || (res.status >= 300 && res.status < 500 && res.status !== 429)) break;
      } catch (err) {
        error = (err as Error).message;
        // Gesperrtes Ziel: kein erneuter Versuch
        if ((err as { code?: string }).code === 'internal_target_blocked') break;
      }
      await new Promise((r) => setTimeout(r, 1000 * 3 ** attempt));
    }
    getDb()
      .prepare(`UPDATE webhooks SET last_delivery_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), last_status = ?, last_error = ? WHERE id = ?`)
      .run(status, error, row.id);
    if (error) log?.warn({ webhook: row.id, error }, 'Webhook-Zustellung fehlgeschlagen');
    return { status, error };
  },

  async test(userId: string, id: string) {
    const r = getDb().prepare('SELECT * FROM webhooks WHERE id = ? AND user_id = ?').get(id, userId) as WebhookRow | undefined;
    if (!r) throw new NotFoundError('Webhook');
    return this.deliver(r, 'test', { message: 'Testereignis von Kuvert' });
  },

  /** Hängt sich an den Ereignisbus und verteilt passende Ereignisse */
  install(bus: EventBus, log: FastifyBaseLogger) {
    bus.internal.on('user.event', (userId: string, e: ServerEvent) => {
      // Nur abonnierbare Ereignisse (spart DB-Abfragen bei Tipp-/Präsenz-Ereignissen des Chats)
      if (!(WEBHOOK_EVENTS as string[]).includes(e.type)) return;
      // Gesperrte Benutzer bekommen keine Zustellungen (ihre Tokens gelten auch nicht mehr)
      const rows = getDb()
        .prepare('SELECT w.* FROM webhooks w JOIN users u ON u.id = w.user_id WHERE w.user_id = ? AND w.active = 1 AND u.disabled = 0')
        .all(userId) as WebhookRow[];
      for (const r of rows) {
        const events = JSON.parse(r.events_json) as string[];
        if (!events.includes(e.type)) continue;
        const { type, ...data } = e;
        this.deliver(r, type, data, log).catch((err) => log?.warn({ err }, 'Webhook-Zustellung fehlgeschlagen'));
      }
    });
  },
};
