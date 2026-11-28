import * as webpush from 'web-push';
import { config } from '../../config.js';
import { getDb, kv } from '../../core/db.js';
import { uuid } from '../../core/crypto.js';
import { AppError, BadRequestError } from '../../core/errors.js';
import { safeHttpsAgent } from '../../core/safe-fetch.js';

export const migrations = [
  {
    id: 'notifications-001',
    sql: `
      CREATE TABLE push_subscriptions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL UNIQUE,
        keys_json TEXT NOT NULL,
        user_agent TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `,
  },
  {
    // Abos an die Browser-Sitzung binden (sessions.id = SHA-256 der Cookie-ID): Endet die Sitzung (Abmelden, Widerruf,
    // Passwortwechsel, Sperren, Ablauf), verschwindet das Abo mit ihr. Bisherige Abos ohne Sitzung werden verworfen –
    // der Client meldet ein noch vorhandenes Browser-Abo beim nächsten Öffnen erneut an (NotificationService).
    id: 'notifications-002-session',
    sql: `
      ALTER TABLE push_subscriptions ADD COLUMN session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE;
      DELETE FROM push_subscriptions WHERE session_id IS NULL;
      CREATE INDEX push_subscriptions_session ON push_subscriptions(session_id);
      CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);
    `,
  },
];

/** Höchstens so viele Abos je Benutzer – das älteste fliegt beim nächsten Abonnieren */
const MAX_SUBSCRIPTIONS_PER_USER = 20;

/**
 * Zustellbare Abos: Sitzung besteht noch (nicht abgelaufen), gehört demselben Benutzer, und der Benutzer ist nicht
 * gesperrt. Abos ohne Sitzung (session_id NULL) gelten nie.
 */
const ACTIVE_SUBS = `
  FROM push_subscriptions p
  JOIN sessions s ON s.id = p.session_id AND s.user_id = p.user_id
  JOIN users u ON u.id = p.user_id
  WHERE p.user_id = ? AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND u.disabled = 0`;

export interface PushPayload {
  title: string;
  body?: string;
  url?: string;
  tag?: string;
  /** Benachrichtigung bleibt stehen, bis sie angeklickt/weggewischt wird (z. B. Terminerinnerung) */
  requireInteraction?: boolean;
}

let vapidPublic = '';

/**
 * Bekannte Web-Push-Dienste der Browser. Endpunkte kommen vom Browser des Benutzers – damit Kuvert
 * keine beliebigen Adressen aufruft (SSRF), nur https zu diesen Hosts. So eng wie möglich: bei Google
 * nur die Push-Hosts (nicht jede *.googleapis.com-API), bei den übrigen nur die Push-Unterdomänen.
 */
const PUSH_HOSTS: RegExp[] = [
  /^fcm\.googleapis\.com$/, // Chrome, Edge (Android), Opera, Samsung Internet …
  /^android\.googleapis\.com$/, // ältere Chrome-Abos (GCM, /gcm/send/…)
  /^[a-z0-9-]+(\.[a-z0-9-]+)*\.push\.services\.mozilla\.com$/, // Firefox (updates.push.services.mozilla.com)
  /^[a-z0-9-]+(\.[a-z0-9-]+)*\.push\.apple\.com$/, // Safari (web.push.apple.com)
  /^[a-z0-9-]+(\.[a-z0-9-]+)*\.notify\.windows\.com$/, // Edge (Windows, z. B. wns2-par02p.notify.windows.com)
];

/** Prüft einen Push-Endpunkt; liefert eine Fehlermeldung oder null */
export function pushEndpointError(endpoint: string): string | null {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return 'Ungültiger Push-Endpunkt';
  }
  if (u.protocol !== 'https:') return 'Push-Endpunkt muss https verwenden';
  if (u.username || u.password || (u.port && u.port !== '443')) return 'Ungültiger Push-Endpunkt';
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!PUSH_HOSTS.some((re) => re.test(host))) return `Unbekannter Push-Dienst (${host})`;
  return null;
}

/** p256dh: unkomprimierter P-256-Schlüssel (65 Byte), auth: 16 Byte – jeweils base64url */
const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;
const b64Len = (v: string) => Buffer.from(v.replace(/=+$/, ''), 'base64url').length;

/** VAPID-Schlüssel aus Umgebung oder einmalig generiert im Datenbank-KV. */
export function initVapid(): string {
  let pub = config.vapid.publicKey;
  let priv = config.vapid.privateKey;
  if (!pub || !priv) {
    const stored = kv.get<{ publicKey: string; privateKey: string }>('push', 'vapid');
    if (stored) ({ publicKey: pub, privateKey: priv } = stored);
    else {
      const keys = webpush.generateVAPIDKeys();
      kv.set('push', 'vapid', keys);
      ({ publicKey: pub, privateKey: priv } = keys);
    }
  }
  webpush.setVapidDetails(config.vapid.subject, pub, priv);
  kv.set('push', 'vapidPublicKey', pub);
  vapidPublic = pub;
  return pub;
}

export const pushStore = {
  publicKey: () => vapidPublic,

  /**
   * Abo speichern. Ein Endpunkt gehört genau einem Browser. Die Endpunkt-URL allein beweist nichts (sie
   * kann z. B. in Protokollen auftauchen), und p256dh/auth wählt der Aufrufer frei. Ein Abo, das schon
   * einem ANDEREN Benutzer gehört, wird deshalb nur übernommen, wenn auch beide Schlüssel übereinstimmen –
   * also derselbe Browser nach einem Benutzerwechsel. Sonst 409: Niemand kann fremde Abos auf sich umbiegen
   * (und dem bisherigen Besitzer die Benachrichtigungen entziehen). Eigene Abos dürfen neue Schlüssel erhalten.
   */
  subscribe(userId: string, sessionId: string, sub: { endpoint: string; keys: { p256dh: string; auth: string } }, userAgent?: string) {
    const err = pushEndpointError(sub.endpoint);
    if (err) throw new BadRequestError(err);
    const { p256dh, auth } = sub.keys ?? {};
    if (!p256dh || !auth || !B64URL.test(p256dh) || !B64URL.test(auth) || b64Len(p256dh) !== 65 || b64Len(auth) < 16) {
      throw new BadRequestError('Push-Abo ohne gültige Schlüssel (p256dh/auth)');
    }
    const db = getDb();
    db.transaction(() => {
      const existing = db.prepare('SELECT user_id, keys_json FROM push_subscriptions WHERE endpoint = ?').get(sub.endpoint) as
        | { user_id: string; keys_json: string }
        | undefined;
      if (!existing) {
        db.prepare('INSERT INTO push_subscriptions (id, user_id, endpoint, keys_json, user_agent, session_id) VALUES (?, ?, ?, ?, ?, ?)').run(
          uuid(),
          userId,
          sub.endpoint,
          JSON.stringify({ p256dh, auth }),
          userAgent ?? null,
          sessionId,
        );
        // Obergrenze je Benutzer: älteste Abos verwerfen
        db.prepare(
          `DELETE FROM push_subscriptions WHERE user_id = ? AND rowid NOT IN
             (SELECT rowid FROM push_subscriptions WHERE user_id = ? ORDER BY rowid DESC LIMIT ?)`,
        ).run(userId, userId, MAX_SUBSCRIPTIONS_PER_USER);
        return;
      }
      if (existing.user_id !== userId) {
        let old: { p256dh?: unknown; auth?: unknown } = {};
        try {
          old = JSON.parse(existing.keys_json) as typeof old;
        } catch {
          /* kaputter Eintrag: nicht übernehmen */
        }
        if (old.p256dh !== p256dh || old.auth !== auth) {
          throw new AppError(409, 'push_subscription_taken', 'Dieses Push-Abo gehört zu einem anderen Konto');
        }
      }
      db.prepare('UPDATE push_subscriptions SET user_id = ?, keys_json = ?, user_agent = ?, session_id = ? WHERE endpoint = ?').run(
        userId,
        JSON.stringify({ p256dh, auth }),
        userAgent ?? null,
        sessionId,
        sub.endpoint,
      );
    })();
  },

  unsubscribe(userId: string, endpoint: string) {
    getDb().prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(userId, endpoint);
  },

  hasSubscriptions(userId: string): boolean {
    return !!getDb().prepare(`SELECT 1 ${ACTIVE_SUBS} LIMIT 1`).get(userId);
  },

  /** Nur an Abos mit noch bestehender Sitzung eines nicht gesperrten Benutzers (siehe ACTIVE_SUBS) */
  async send(userId: string, payload: PushPayload): Promise<number> {
    const subs = getDb().prepare(`SELECT p.endpoint, p.keys_json ${ACTIVE_SUBS}`).all(userId) as {
      endpoint: string;
      keys_json: string;
    }[];
    let sent = 0;
    await Promise.all(
      subs.map(async (s) => {
        // Alt-Abos an unbekannte Dienste nicht mehr beliefern
        if (pushEndpointError(s.endpoint)) return;
        try {
          await webpush.sendNotification({ endpoint: s.endpoint, keys: JSON.parse(s.keys_json) }, JSON.stringify(payload), {
            TTL: 3600,
            // „high“: Android stellt die Nachricht auch im Doze-Modus sofort zu (sonst erst im nächsten Wartungsfenster)
            urgency: 'high',
            // SSRF-Schutz: Verbindung nur zu öffentlichen Adressen (prüft die aufgelöste IP)
            agent: safeHttpsAgent,
          });
          sent++;
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode;
          // Abgelaufene/abgemeldete Abos entfernen
          if (status === 404 || status === 410) getDb().prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(s.endpoint);
        }
      }),
    );
    return sent;
  },
};
