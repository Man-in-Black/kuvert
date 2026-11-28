/**
 * Schlanke LiveKit-Anbindung ohne SDK:
 *  - Zugangs-Tokens (JWT, HS256 mit dem API-Geheimnis),
 *  - Server-API (Twirp/JSON) zum Anlegen, Auflisten und Schließen von Räumen und Abfragen der Teilnehmer,
 *  - WebSocket-Weiterleitung unter /api/meet/lk, damit Browser LiveKit über die Kuvert-Adresse
 *    erreichen (keine eigene Domain/kein eigenes Zertifikat für LiveKit nötig).
 *    Die Medien selbst laufen weiter direkt per UDP/TCP zum LiveKit-Server.
 *  - Prüfung der Webhooks, die LiveKit an Kuvert schickt (participant_joined → sofort hinauswerfen,
 *    room_started/participant_joined in verwaisten Kuvert-Räumen → Raum schließen).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { FastifyBaseLogger } from 'fastify';
import { config } from '../../config.js';
import { AppError } from '../../core/errors.js';
import { meetConfig } from './config.js';

export const PROXY_PREFIX = '/api/meet/lk';

type Credentials = { url: string; apiKey: string; apiSecret: string };

/**
 * Namen der LiveKit-Räume von Kuvert-Anrufen. Räume mit diesem Präfix ohne laufenden Anruf (nach einem Neustart –
 * Anrufe liegen nur im Speicher – oder von LiveKit nach dem Ende neu angelegt) schließt Kuvert wieder.
 * Ein LiveKit-Server gehört daher genau einer Kuvert-Instanz.
 */
export const ROOM_PREFIX = 'kuvert-';

/** Quellen, die ein Teilnehmer senden darf (LiveKit TrackSource) */
export type PublishSource = 'camera' | 'microphone' | 'screen_share' | 'screen_share_audio';

export interface VideoGrant {
  room?: string;
  roomJoin?: boolean;
  roomAdmin?: boolean;
  roomList?: boolean;
  /** Räume anlegen und löschen (DeleteRoom) */
  roomCreate?: boolean;
  canPublish?: boolean;
  canSubscribe?: boolean;
  canPublishData?: boolean;
  canPublishSources?: PublishSource[];
}

/** Zugangs-Token für LiveKit */
export function createToken(
  creds: Credentials,
  opts: { identity?: string; name?: string; metadata?: string; ttlSec: number; video: VideoGrant },
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload: Record<string, unknown> = {
    iss: creds.apiKey,
    nbf: now - 10,
    exp: now + opts.ttlSec,
    video: opts.video,
  };
  if (opts.identity) {
    payload.sub = opts.identity;
    payload.jti = `${opts.identity}-${now}`;
  }
  if (opts.name) payload.name = opts.name;
  if (opts.metadata) payload.metadata = opts.metadata;
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const data = `${enc(header)}.${enc(payload)}`;
  const sig = createHmac('sha256', creds.apiSecret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

/** Content-Type der LiveKit-Webhooks (livekit/protocol webhook/url_notifier.go) */
export const WEBHOOK_CONTENT_TYPE = 'application/webhook+json';

/** Erlaubte Abweichung der Uhren bei nbf/exp (wie LiveKit beim Prüfen der Zugangs-Tokens) */
const CLOCK_SKEW_SEC = 60;

/**
 * JWT (HS256) mit dem API-Secret prüfen: Signatur, Aussteller (iss = API-Key), Ablauf und Beginn mit
 * CLOCK_SKEW_SEC Toleranz. Liefert die Nutzdaten oder null.
 */
function verifyJwt(creds: Pick<Credentials, 'apiKey' | 'apiSecret'>, jwt: string): Record<string, unknown> | null {
  if (!creds.apiSecret || jwt.length > 8192) return null;
  const parts = jwt.split('.');
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts as [string, string, string];
  let header: { alg?: unknown };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8')) as typeof header;
    payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as typeof payload;
  } catch {
    return null;
  }
  if (!header || header.alg !== 'HS256' || !payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const expected = createHmac('sha256', creds.apiSecret).update(`${h}.${p}`).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  if (payload.iss !== creds.apiKey) return null;
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp + CLOCK_SKEW_SEC < now) return null;
  if (typeof payload.nbf === 'number' && payload.nbf - CLOCK_SKEW_SEC > now) return null;
  return payload;
}

/**
 * Webhook von LiveKit prüfen und auswerten: Der Authorization-Header enthält ein JWT (HS256 mit dem
 * API-Secret, iss = API-Key, Claim sha256 = Base64 des SHA-256 über den unveränderten Body).
 * Liefert das Ereignis oder null, wenn etwas nicht passt (falsche Signatur, anderer Schlüssel, abgelaufen,
 * Body verändert, kein JSON).
 */
export function verifyWebhook(creds: Pick<Credentials, 'apiKey' | 'apiSecret'>, rawBody: Buffer, authorization: string | undefined): Record<string, unknown> | null {
  if (!authorization || authorization.length > 4096) return null;
  const payload = verifyJwt(creds, authorization.replace(/^Bearer\s+/i, '').trim());
  if (!payload) return null;
  // LiveKit kodiert den Hash als Standard-Base64 (mit Auffüllung); base64url sicherheitshalber auch annehmen
  if (typeof payload.sha256 !== 'string') return null;
  const hash = createHash('sha256').update(rawBody).digest();
  const claimed = Buffer.from(payload.sha256.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (claimed.length !== hash.length || !timingSafeEqual(claimed, hash)) return null;
  try {
    const event = JSON.parse(rawBody.toString('utf8')) as unknown;
    return event && typeof event === 'object' && !Array.isArray(event) ? (event as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Zugangs-Token einer Weiterleitung vorab prüfen – nur für die Begrenzung je Client, die eigentliche Prüfung
 * macht LiveKit: Signatur mit dem API-Secret, Aussteller, nicht abgelaufen, Beitritt zu einem Kuvert-Raum
 * (ROOM_PREFIX). Auch die von LiveKit erneuerten Tokens bestehen die Prüfung (gleicher Schlüssel, gleiche Rechte).
 * Liefert die LiveKit-Identität (sub) oder null.
 */
export function proxyTokenIdentity(creds: Pick<Credentials, 'apiKey' | 'apiSecret'>, token: string | null | undefined): string | null {
  if (!token) return null;
  const payload = verifyJwt(creds, token);
  if (!payload) return null;
  const video = payload.video as { room?: unknown; roomJoin?: unknown } | undefined;
  if (!video || typeof video !== 'object' || video.roomJoin !== true) return null;
  if (typeof video.room !== 'string' || !video.room.startsWith(ROOM_PREFIX)) return null;
  return typeof payload.sub === 'string' && payload.sub && payload.sub.length <= 200 ? payload.sub : null;
}

/** Aufruf der LiveKit-Server-API (Twirp, JSON) */
async function roomService<T>(creds: Credentials, method: string, body: Record<string, unknown>, room?: string): Promise<T> {
  const token = createToken(creds, { ttlSec: 60, video: { roomAdmin: true, roomList: true, roomCreate: true, ...(room ? { room } : {}) } });
  let res: Response;
  try {
    res = await fetch(`${creds.url}/twirp/livekit.RoomService/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    });
  } catch (err) {
    throw new AppError(502, 'livekit_unreachable', `LiveKit nicht erreichbar (${creds.url}): ${err instanceof Error ? err.message : String(err)}`);
  }
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try {
      msg = (JSON.parse(text) as { msg?: string }).msg ?? text;
    } catch {
      /* kein JSON */
    }
    throw new AppError(res.status === 404 ? 404 : 502, res.status === 404 ? 'livekit_not_found' : 'livekit_error', `LiveKit: ${msg || `HTTP ${res.status}`}`, {
      status: res.status,
    });
  }
  return (text ? JSON.parse(text) : {}) as T;
}

export const livekit = {
  /** Identitäten (= Kuvert-Benutzer-IDs) im Raum; leer, wenn der Raum nicht existiert */
  async participants(room: string): Promise<string[]> {
    try {
      const r = await roomService<{ participants?: { identity: string }[] }>(meetConfig.credentials(), 'ListParticipants', { room }, room);
      return (r.participants ?? []).map((p) => p.identity);
    } catch (err) {
      if (err instanceof AppError && err.code === 'livekit_not_found') return [];
      throw err;
    }
  },

  /** Teilnehmer aus dem Raum werfen (z. B. Gast entfernen); fehlt er schon, ist das kein Fehler */
  async removeParticipant(room: string, identity: string): Promise<void> {
    try {
      await roomService(meetConfig.credentials(), 'RemoveParticipant', { room, identity }, room);
    } catch (err) {
      if (err instanceof AppError && err.code === 'livekit_not_found') return;
      throw err;
    }
  },

  /**
   * Raum vor dem Beitritt anlegen (idempotent: ein bestehender Raum bleibt, wie er ist). So funktionieren
   * Anrufe auch mit `room.auto_create: false` in der LiveKit-Konfiguration – dann kann niemand mit einem
   * (von LiveKit erneuerten) Token einen beendeten Raum wieder aufleben lassen.
   */
  async createRoom(room: string): Promise<void> {
    await roomService(meetConfig.credentials(), 'CreateRoom', { name: room }, room);
  },

  /** Alle Räume auf dem LiveKit-Server (Name und Anlagezeit in ms, soweit gemeldet) */
  async listRooms(): Promise<{ name: string; createdAt: number | null }[]> {
    const r = await roomService<{ rooms?: { name?: unknown; creation_time?: unknown; creation_time_ms?: unknown }[] }>(meetConfig.credentials(), 'ListRooms', {});
    return (r.rooms ?? [])
      .filter((x) => typeof x.name === 'string' && x.name)
      .map((x) => {
        const ms = Number(x.creation_time_ms);
        const sec = Number(x.creation_time);
        return { name: x.name as string, createdAt: Number.isFinite(ms) && ms > 0 ? ms : Number.isFinite(sec) && sec > 0 ? sec * 1000 : null };
      });
  },

  async deleteRoom(room: string): Promise<void> {
    try {
      await roomService(meetConfig.credentials(), 'DeleteRoom', { room }, room);
    } catch (err) {
      if (err instanceof AppError && err.code === 'livekit_not_found') return;
      throw err;
    }
  },

  /** Verbindung und Zugangsdaten prüfen (auch mit noch nicht gespeicherten Werten) */
  async test(creds: Credentials): Promise<number> {
    const r = await roomService<{ rooms?: unknown[] }>(creds, 'ListRooms', {});
    return r.rooms?.length ?? 0;
  },
};

/* ───────────────────────────── WebSocket-Weiterleitung ───────────────────────────── */

let proxyInstalled = false;

function rejectUpgrade(socket: Duplex, status: number, text: string) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** Netze der Kürzel in TRUST_PROXY (wie bei proxy-addr, das Fastify verwendet) */
const PROXY_KEYWORDS: Record<string, string[]> = {
  loopback: ['127.0.0.1/8', '::1/128'],
  linklocal: ['169.254.0.0/16', 'fe80::/10'],
  uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
};

/** Vertrauensprüfung für Proxys aus TRUST_PROXY – dieselbe Einstellung, mit der Fastify req.ip ermittelt */
function compileTrust(setting: typeof config.trustProxy): (addr: string, hop: number) => boolean {
  if (typeof setting === 'function') return setting;
  if (setting === true) return () => true;
  if (!setting) return () => false;
  const list = new net.BlockList();
  for (const entry of setting.flatMap((e) => PROXY_KEYWORDS[e.toLowerCase()] ?? [e])) {
    const [ip = '', bits] = entry.split('/');
    const type = net.isIPv4(ip) ? 'ipv4' : net.isIPv6(ip) ? 'ipv6' : null;
    if (!type) continue;
    try {
      if (bits === undefined) list.addAddress(ip, type);
      else list.addSubnet(ip, Number(bits), type);
    } catch {
      /* ungültiger Eintrag (z. B. Netzmaske statt Präfixlänge): ignorieren */
    }
  }
  return (addr) => {
    const a = addr.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
    const type = net.isIPv4(a) ? 'ipv4' : net.isIPv6(a) ? 'ipv6' : null;
    return !!type && list.check(a, type);
  };
}

let trust: ((addr: string, hop: number) => boolean) | null = null;

/**
 * Client-IP einer Upgrade-Anfrage (an Fastify vorbei, daher ohne req.ip): wie Fastify/proxy-addr – von der
 * Gegenstelle aus X-Forwarded-For rückwärts, solange die Adresse ein vertrauenswürdiger Proxy ist.
 * Ohne vertrauenswürdigen Proxy zählt nur die Gegenstelle; ein vom Client gesetzter Header bleibt wirkungslos.
 */
export function clientIp(req: http.IncomingMessage): string {
  trust ??= compileTrust(config.trustProxy);
  const remote = req.socket.remoteAddress ?? '';
  const xff = req.headers['x-forwarded-for'];
  const chain = (Array.isArray(xff) ? xff.join(',') : (xff ?? ''))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .reverse();
  const addrs = [remote, ...chain];
  let ip = addrs[addrs.length - 1]!;
  for (let i = 0; i < addrs.length - 1; i++) {
    if (!trust(addrs[i]!, i)) {
      ip = addrs[i]!;
      break;
    }
  }
  return net.isIP(ip) ? ip : remote;
}

/**
 * Schlüssel für Begrenzungen je Client: IPv4 einzeln, IPv6 je /64-Netz – ein einzelner Anschluss bekommt
 * meist ein ganzes /64 und könnte sonst mit beliebig vielen Adressen jede Grenze je IP umgehen.
 * IPv4-gemappte IPv6-Adressen (::ffff:1.2.3.4) zählen als IPv4.
 */
export function ipBucket(ip: string): string {
  const a = ip.trim().replace(/%.*$/, ''); // Zonen-ID (fe80::1%eth0)
  const v4 = a.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  if (net.isIPv4(v4)) return v4;
  if (!net.isIPv6(a)) return a;
  // Auf 8 Gruppen ausschreiben (eingebettetes IPv4 am Ende zählt als zwei Gruppen)
  let addr = a.toLowerCase();
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  if (tail) {
    const [p1 = 0, p2 = 0, p3 = 0, p4 = 0] = tail[1]!.split('.').map(Number);
    addr = `${addr.slice(0, -tail[1]!.length)}${((p1 << 8) | p2).toString(16)}:${((p3 << 8) | p4).toString(16)}`;
  }
  const [head = '', rest] = addr.split('::') as [string, string | undefined];
  const left = head ? head.split(':') : [];
  const right = rest ? rest.split(':') : [];
  const groups = rest === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  return `${groups
    .slice(0, 4)
    .map((g) => parseInt(g || '0', 16).toString(16))
    .join(':')}::/64`;
}

/** Header-Block einer Antwort aus rawHeaders */
function headerBlock(statusLine: string, raw: string[]): string {
  let out = `${statusLine}\r\n`;
  for (let i = 0; i < raw.length; i += 2) out += `${raw[i]}: ${raw[i + 1]}\r\n`;
  return `${out}\r\n`;
}

/** Weiterleitbare Pfade: nur die Signalisierung unter /rtc (keine Server-API, nichts anderes auf dem Host) */
const RTC_PATH = /^\/rtc(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*\/?$/;

/**
 * Ziel beim LiveKit-Server für einen Pfad unterhalb von PROXY_PREFIX (z. B. „/rtc/validate“) samt Query –
 * null, wenn der Pfad nicht weitergeleitet werden darf. Das Ergebnis liegt garantiert auf dem
 * LiveKit-Server (gleicher Origin) unterhalb seines Basispfads.
 */
export function proxyTarget(base: string, rest: string, search = ''): URL | null {
  if (!RTC_PATH.test(rest)) return null;
  let b: URL;
  try {
    b = new URL(base);
  } catch {
    return null;
  }
  const prefix = b.pathname.replace(/(?<!\/)\/+$/, '');
  let target: URL;
  try {
    target = new URL(`${prefix}${rest}`, b.origin);
  } catch {
    return null;
  }
  if (target.origin !== b.origin || !target.pathname.startsWith(`${prefix}/rtc`)) return null;
  target.search = search;
  return target;
}

/** So lange darf der Verbindungsaufbau zu LiveKit (bis zum Upgrade bzw. zur Antwort) dauern */
const PROXY_CONNECT_TIMEOUT_MS = 10_000;

/** Ganzzahl ≥ 0 aus der Umgebung (leer bzw. ungültig = Vorgabe) */
function envLimit(name: string, fallback: number): number {
  const raw = (process.env[name] ?? '').trim();
  const n = raw ? Number(raw) : fallback;
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/**
 * Grenzen für gleichzeitige WebSocket-Weiterleitungen (0 = keine Grenze). Gezählt wird je Client (IPv4-Adresse
 * bzw. IPv6-/64, siehe ipBucket), getrennt nach Verbindungen mit und ohne gültiges Zugangs-Token:
 *  - ohne gültiges Token (fehlt, falsche Signatur, abgelaufen, fremder Raum): streng, LIVEKIT_PROXY_MAX_PER_IP
 *    (Vorgabe 20) – solche Verbindungen lehnt LiveKit ohnehin ab, sie dienen höchstens zum Fluten;
 *  - mit gültigem Token: großzügig, LIVEKIT_PROXY_MAX_PER_IP_VALID (Vorgabe 500) – viele Teilnehmende hinter
 *    einer gemeinsamen Adresse (Büro-NAT, Reverse Proxy ohne passendes TRUST_PROXY) blockieren sich so nicht;
 *    zusätzlich höchstens PROXY_MAX_PER_IDENTITY je LiveKit-Identität (jeder Beitritt bekommt eine eigene,
 *    beim Wiederverbinden sind es kurz zwei Verbindungen).
 * Ein gültiges Token gibt es nur über Kuvert (Beitritt mit Rate-Limit bzw. Zulassen aus dem Wartebereich).
 */
const proxyMaxPerIp = () => envLimit('LIVEKIT_PROXY_MAX_PER_IP', 20);
const proxyMaxPerIpValid = () => envLimit('LIVEKIT_PROXY_MAX_PER_IP_VALID', 500);
const PROXY_MAX_PER_IDENTITY = 5;

/** Zähler offener Weiterleitungen je Schlüssel */
class ConnCounter {
  private open = new Map<string, number>();
  count(key: string) {
    return this.open.get(key) ?? 0;
  }
  add(key: string) {
    this.open.set(key, this.count(key) + 1);
  }
  release(key: string) {
    const n = this.count(key) - 1;
    if (n > 0) this.open.set(key, n);
    else this.open.delete(key);
  }
}

/** Offene Weiterleitungen ohne bzw. mit gültigem Token je Client (ipBucket) und je LiveKit-Identität */
const proxyConns = new ConnCounter();
const proxyValidConns = new ConnCounter();
const identityConns = new ConnCounter();
/** Zuletzt gewarnt je Client (höchstens einmal pro Minute ins Log) */
const proxyWarned = new Map<string, number>();

/** Leitet WebSocket-Verbindungen unter PROXY_PREFIX an den LiveKit-Server weiter */
export function installProxy(server: http.Server, log: FastifyBaseLogger) {
  if (proxyInstalled) return;
  proxyInstalled = true;

  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = req.url ?? '';
    if (!url.startsWith(`${PROXY_PREFIX}/`)) {
      // Niemand sonst nimmt Upgrades an → Verbindung schließen statt hängen lassen
      if (server.listenerCount('upgrade') <= 1) rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    if (!meetConfig.ready()) return rejectUpgrade(socket, 503, 'Service Unavailable');
    // Pfad normalisieren und prüfen: keine Punkt-Segmente (auch kodiert), nur /rtc… weiterleiten
    const rawPath = url.split('?')[0]!;
    if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(rawPath)) return rejectUpgrade(socket, 400, 'Bad Request');
    let parsed: URL;
    try {
      parsed = new URL(url, 'http://localhost');
    } catch {
      return rejectUpgrade(socket, 400, 'Bad Request');
    }
    if (!parsed.pathname.startsWith(`${PROXY_PREFIX}/`)) return rejectUpgrade(socket, 404, 'Not Found');
    let target: URL | null;
    try {
      target = proxyTarget(meetConfig.credentials().url, parsed.pathname.slice(PROXY_PREFIX.length), parsed.search);
    } catch {
      return rejectUpgrade(socket, 503, 'Service Unavailable');
    }
    if (!target) return rejectUpgrade(socket, 404, 'Not Found');

    const headers: http.OutgoingHttpHeaders = { ...req.headers, host: target.host };
    // Die Kuvert-Sitzung geht LiveKit nichts an
    delete headers.cookie;
    delete headers.authorization;
    // Weiterleitungs-Header nie ungeprüft vom Client übernehmen: LiveKit erfährt nur die Client-IP, die
    // Kuvert selbst ermittelt (TRUST_PROXY beachtet), sonst ließe sich jede beliebige Adresse vortäuschen
    for (const name of Object.keys(headers)) if (/^(x-forwarded-|x-real-ip$|forwarded$|x-client-ip$|true-client-ip$|cf-connecting-ip$)/i.test(name)) delete headers[name];
    const ip = clientIp(req);

    // Gleichzeitige Weiterleitungen je Client begrenzen (sonst hält einer beliebig viele Verbindungen zu LiveKit offen) –
    // streng nur ohne gültiges Token, damit sich Teilnehmende hinter einer gemeinsamen Adresse nicht gegenseitig aussperren
    const bucket = ipBucket(ip);
    let identity: string | null = null;
    try {
      identity = proxyTokenIdentity(meetConfig.credentials(), parsed.searchParams.get('access_token'));
    } catch {
      identity = null;
    }
    const perIp = identity ? proxyValidConns : proxyConns;
    const max = identity ? proxyMaxPerIpValid() : proxyMaxPerIp();
    const tooMany = (max > 0 && perIp.count(bucket) >= max) || (!!identity && identityConns.count(identity) >= PROXY_MAX_PER_IDENTITY);
    if (tooMany) {
      const now = Date.now();
      const warnKey = identity ? `${bucket} gültig` : bucket;
      if (now - (proxyWarned.get(warnKey) ?? 0) > 60_000) {
        proxyWarned.set(warnKey, now);
        if (proxyWarned.size > 10_000) proxyWarned.clear();
        log.warn(
          { ip: bucket, max, validToken: !!identity },
          identity
            ? 'LiveKit-Weiterleitung: zu viele gleichzeitige Verbindungen mit gültigem Token von dieser Adresse bzw. für diese Identität (LIVEKIT_PROXY_MAX_PER_IP_VALID)'
            : 'LiveKit-Weiterleitung: zu viele gleichzeitige Verbindungen ohne gültiges Token von dieser Adresse (LIVEKIT_PROXY_MAX_PER_IP, TRUST_PROXY prüfen)',
        );
      }
      return rejectUpgrade(socket, 429, 'Too Many Requests');
    }
    perIp.add(bucket);
    if (identity) identityConns.add(identity);
    let counted = true;
    const release = () => {
      if (!counted) return;
      counted = false;
      perIp.release(bucket);
      if (identity) identityConns.release(identity);
    };
    socket.once('close', release);

    if (ip) {
      headers['x-forwarded-for'] = ip;
      headers['x-real-ip'] = ip;
    }
    const lib = target.protocol === 'https:' ? https : http;
    const upstream = lib.request({
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers,
    });

    // Verbindungsaufbau begrenzen: Antwortet LiveKit nicht (Netz hängt, falscher Host), nicht ewig warten
    let settled = false;
    const connectTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      log.warn({ timeoutMs: PROXY_CONNECT_TIMEOUT_MS }, 'LiveKit-Weiterleitung: Zeitüberschreitung beim Verbindungsaufbau');
      upstream.destroy();
      rejectUpgrade(socket, 504, 'Gateway Timeout');
    }, PROXY_CONNECT_TIMEOUT_MS);
    connectTimer.unref();
    const settle = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(connectTimer);
      return true;
    };

    upstream.on('upgrade', (res, upSocket, upHead) => {
      if (!settle()) {
        upSocket.destroy();
        return;
      }
      if (socket.destroyed) {
        upSocket.destroy();
        return;
      }
      socket.write(headerBlock(`HTTP/1.1 ${res.statusCode ?? 101} ${res.statusMessage ?? 'Switching Protocols'}`, res.rawHeaders));
      if (upHead.length) socket.write(upHead);
      if (head.length) upSocket.write(head);
      const close = () => {
        socket.destroy();
        upSocket.destroy();
      };
      socket.on('error', close);
      upSocket.on('error', close);
      socket.on('close', close);
      upSocket.on('close', close);
      upSocket.pipe(socket).pipe(upSocket);
    });

    // Kein Upgrade (z. B. 401 bei ungültigem Token): Antwort unverändert durchreichen
    upstream.on('response', (res) => {
      if (!settle()) {
        res.destroy();
        return;
      }
      socket.write(headerBlock(`HTTP/1.1 ${res.statusCode ?? 502} ${res.statusMessage ?? ''}`, res.rawHeaders));
      res.pipe(socket);
    });

    upstream.on('error', (err) => {
      if (!settle()) return; // Zeitüberschreitung schon beantwortet (destroy löst error aus)
      log.warn({ err }, 'LiveKit-Weiterleitung fehlgeschlagen');
      rejectUpgrade(socket, 502, 'Bad Gateway');
    });
    socket.on('error', () => upstream.destroy());
    // Client vor dem Upgrade weg: Aufbau zu LiveKit abbrechen
    socket.once('close', () => {
      if (settle()) upstream.destroy();
    });
    upstream.end();
  });
}

/** Content-Types, die unverändert durchgereicht werden – alles andere (HTML, SVG, Skripte …) als Text */
const SAFE_TYPES = /^(application\/json|text\/plain)\s*(;|$)/i;

/** Einfache HTTP-Weiterleitung (z. B. /rtc/validate, das der Client nach einem Verbindungsfehler abfragt) */
export async function proxyHttp(path: string, search = ''): Promise<{ status: number; body: string; contentType: string }> {
  const { url } = meetConfig.credentials();
  const target = proxyTarget(url, path, search);
  if (!target) return { status: 404, body: 'Not Found', contentType: 'text/plain; charset=utf-8' };
  try {
    const res = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(8_000) });
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, body: await res.text(), contentType: SAFE_TYPES.test(type) ? type : 'text/plain; charset=utf-8' };
  } catch (err) {
    return { status: 502, body: `LiveKit nicht erreichbar: ${err instanceof Error ? err.message : String(err)}`, contentType: 'text/plain' };
  }
}
