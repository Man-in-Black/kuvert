/**
 * Schutz vor SSRF für Ziele, die BENUTZER eintragen (IMAP/SMTP-Server, CalDAV/CardDAV/WebDAV, Chat-Dienste,
 * Webhooks, Push-Endpunkte …): Interne Adressen (Loopback, private Netze, Link-Local inkl. Cloud-Metadaten,
 * CGNAT, ULA, Multicast …) sind gesperrt, außer die Administration gibt sie unter Richtlinien → „Interne Ziele“ frei.
 *
 * Geprüft wird die tatsächlich aufgelöste IP beim Verbindungsaufbau (eigener `lookup`), damit DNS-Rebinding
 * und Weiterleitungen auf interne Ziele nicht durchrutschen. Vom Admin konfigurierte Dienste (mailcow, Paperless,
 * LiveKit, Meilisearch …) nutzen weiterhin das normale fetch – sie dürfen intern liegen.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { pipeline, Readable, Transform } from 'node:stream';
import type { LookupFunction } from 'node:net';
import { isBackground } from './background.js';
import { AppError } from './errors.js';
import { policies } from './policies.js';

export class BlockedTargetError extends AppError {
  constructor(host: string) {
    super(
      400,
      'internal_target_blocked',
      `${host} liegt in einem internen Netz und ist für eigene Verbindungen gesperrt. ` +
        'Die Administration kann das Ziel unter Richtlinien → „Interne Ziele“ freigeben.',
    );
  }
}

/* ───────────── Adressprüfung ───────────── */

function v4ToInt(ip: string): number {
  return ip.split('.').reduce((n, p) => (n << 8) + Number(p), 0) >>> 0;
}

function inV4Cidr(ip: string, base: string, bits: number): boolean {
  if (bits === 0) return true;
  const mask = (~0 << (32 - bits)) >>> 0;
  return (v4ToInt(ip) & mask) === (v4ToInt(base) & mask);
}

/** IPv6 → 16 Bytes (inkl. eingebetteter IPv4-Notation) */
function v6Bytes(ip: string): number[] | null {
  let addr = ip.split('%')[0]!;
  let tail: number[] = [];
  const v4 = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    tail = v4[1]!.split('.').map(Number);
    addr = addr.slice(0, -v4[1]!.length) + '0:0';
  }
  const [head, rest] = addr.includes('::') ? addr.split('::') : [addr, undefined];
  const h = head ? head.split(':').filter((x) => x !== '') : [];
  const r = rest !== undefined && rest ? rest.split(':').filter((x) => x !== '') : [];
  const fill = rest !== undefined ? 8 - h.length - r.length : 0;
  const groups = [...h, ...Array(Math.max(0, fill)).fill('0'), ...r];
  if (groups.length !== 8) return null;
  const bytes: number[] = [];
  for (const g of groups) {
    const n = parseInt(g, 16);
    if (Number.isNaN(n)) return null;
    bytes.push(n >> 8, n & 0xff);
  }
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes;
}

function inV6Cidr(bytes: number[], base: number[], bits: number): boolean {
  for (let i = 0; i < 16 && bits > 0; i++, bits -= 8) {
    const mask = bits >= 8 ? 0xff : (0xff << (8 - bits)) & 0xff;
    if ((bytes[i]! & mask) !== (base[i]! & mask)) return false;
  }
  return true;
}

const BLOCKED_V4: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24], // 6to4-Relay (Anycast)
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

/** Ist die IP eine interne bzw. nicht öffentlich routbare Adresse? */
export function isInternalIp(ip: string): boolean {
  if (net.isIPv4(ip)) return BLOCKED_V4.some(([b, n]) => inV4Cidr(ip, b, n));
  if (!net.isIPv6(ip)) return true;
  const b = v6Bytes(ip);
  if (!b) return true;
  // IPv4-mapped (::ffff:a.b.c.d), IPv4-kompatibel (::a.b.c.d), NAT64 (64:ff9b::/96) → eingebettete IPv4 prüfen
  const embedded = `${b[12]}.${b[13]}.${b[14]}.${b[15]}`;
  if (b.slice(0, 10).every((x) => x === 0) && ((b[10] === 0xff && b[11] === 0xff) || (b[10] === 0 && b[11] === 0))) {
    return isInternalIp(embedded);
  }
  // SIIT (::ffff:0:a.b.c.d) und NAT64 (64:ff9b::/96 bzw. lokal 64:ff9b:1::/48)
  if (inV6Cidr(b, v6Bytes('::ffff:0:0:0')!, 96) || inV6Cidr(b, v6Bytes('64:ff9b::')!, 96)) return isInternalIp(embedded);
  // Lokales NAT64 (RFC 8215): Lage der eingebetteten IPv4 hängt von der Präfixlänge ab → ganz als intern werten
  if (inV6Cidr(b, v6Bytes('64:ff9b:1::')!, 48)) return true;
  return (
    b.every((x) => x === 0) || // ::
    inV6Cidr(b, v6Bytes('::1')!, 128) ||
    inV6Cidr(b, v6Bytes('fc00::')!, 7) || // ULA
    inV6Cidr(b, v6Bytes('fe80::')!, 10) || // Link-Local
    inV6Cidr(b, v6Bytes('fec0::')!, 10) || // Site-Local (veraltet)
    inV6Cidr(b, v6Bytes('ff00::')!, 8) || // Multicast
    inV6Cidr(b, v6Bytes('2001:db8::')!, 32) || // Dokumentation
    inV6Cidr(b, v6Bytes('2002::')!, 16) || // 6to4 (kann beliebige IPv4 kapseln)
    inV6Cidr(b, v6Bytes('2001::')!, 32) || // Teredo
    inV6Cidr(b, v6Bytes('100::')!, 64) // Discard
  );
}

/**
 * Weitere, vom ADMIN konfigurierte Ziele, die intern liegen dürfen (z. B. die Server einer mailcow-Instanz,
 * über die Benutzer ihr Postfach verbinden). Module melden hier eine Funktion an, die die Hosts liefert.
 */
export interface TrustedTarget {
  host: string;
  /** Nur diese Ports – das Vertrauen gilt nicht für andere Dienste auf demselben Host */
  ports: number[];
}
const trustedHostSources: (() => TrustedTarget[])[] = [];
export function registerTrustedHosts(source: () => TrustedTarget[]): void {
  trustedHostSources.push(source);
}

function adminTrustedHost(host: string, port: number | undefined): boolean {
  if (!port) return false; // Ohne bekannten Ziel-Port kein Vertrauen (z. B. WebSocket-Dispatcher)
  for (const src of trustedHostSources) {
    try {
      if (src().some((t) => t.ports.includes(port) && t.host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '') === host)) return true;
    } catch {
      /* Quelle nicht verfügbar → nicht vertrauen */
    }
  }
  return false;
}

/** Passt Host bzw. IP auf einen Eintrag der Freigabeliste? */
function allowedByPolicy(host: string, ip: string | undefined, port?: number): boolean {
  const h0 = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (adminTrustedHost(h0, port)) return true;
  const entries = policies.get().internalTargets ?? [];
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  for (const raw of entries) {
    const e = raw.trim().toLowerCase();
    if (!e) continue;
    if (e === '*') return true;
    const cidr = e.match(/^(.+)\/(\d{1,3})$/);
    const addrs = [ip, net.isIP(h) ? h : undefined].filter((x): x is string => !!x);
    if (cidr) {
      const [, base, bitsStr] = cidr;
      const bits = Number(bitsStr);
      for (const a of addrs) {
        if (net.isIPv4(a) && net.isIPv4(base!) && bits <= 32 && inV4Cidr(a, base!, bits)) return true;
        if (net.isIPv6(a) && net.isIPv6(base!) && bits <= 128 && inV6Cidr(v6Bytes(a)!, v6Bytes(base!)!, bits)) return true;
      }
      continue;
    }
    if (net.isIP(e)) {
      if (addrs.includes(e)) return true;
      continue;
    }
    if (e.startsWith('*.') ? h.endsWith(e.slice(1)) : h === e) return true;
  }
  return false;
}

/** Wirft BlockedTargetError, wenn die (aufgelöste) Adresse intern ist und nicht freigegeben wurde. */
export function assertAddressAllowed(host: string, ip: string, port?: number): void {
  if (isInternalIp(ip) && !allowedByPolicy(host, ip, port)) throw new BlockedTargetError(host);
}

/**
 * Prüft einen Host vor dem Verbindungsaufbau (für Bibliotheken, die keinen eigenen `lookup` erlauben,
 * z. B. IMAP/SMTP): löst ihn auf und prüft alle Adressen.
 */
export async function assertHostAllowed(host: string, port?: number): Promise<void> {
  const h = host.replace(/^\[|\]$/g, '');
  if (net.isIP(h)) return assertAddressAllowed(h, h, port);
  let addrs: dns.LookupAddress[];
  try {
    addrs = await dns.promises.lookup(h, { all: true, verbatim: true });
  } catch {
    // Nicht durchlassen: Manche Bibliotheken lösen danach selbst erneut auf (DNS-Rebinding)
    throw new AppError(400, 'host_not_found', `Server ${h} wurde nicht gefunden`);
  }
  if (!addrs.length) throw new AppError(400, 'host_not_found', `Server ${h} wurde nicht gefunden`);
  for (const a of addrs) assertAddressAllowed(h, a.address, port);
}

/** Prüft eine URL (Schema http/https, Host) – vor dem Speichern benutzerdefinierter Server-URLs nützlich */
export async function assertUrlAllowed(url: string): Promise<void> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new AppError(400, 'bad_request', 'Ungültige URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new AppError(400, 'bad_request', 'Nur http- und https-Adressen sind erlaubt');
  await assertHostAllowed(u.hostname, Number(u.port) || (u.protocol === 'https:' ? 443 : 80));
}

/** DNS-Auflösung, die interne Ziele ablehnt (für net/tls/http-Agents); mit Port gelten auch Admin-Ziele */
export function lookupFor(port?: number): LookupFunction {
  return (hostname, options, callback) => safeLookupImpl(hostname, options, callback, port);
}

/** Wie lookupFor() ohne Port (Admin-Ziele gelten dann nicht) */
export const safeLookup: LookupFunction = (hostname, options, callback) => safeLookupImpl(hostname, options, callback, undefined);

function safeLookupImpl(hostname: string, options: dns.LookupOptions, callback: Parameters<LookupFunction>[2], port: number | undefined) {
  dns.lookup(hostname, { ...options, all: true, verbatim: true }, (err, addresses) => {
    if (err) return (callback as (e: Error | null, a: string | dns.LookupAddress[], f?: number) => void)(err, '', 0);
    const list = addresses as dns.LookupAddress[];
    try {
      for (const a of list) assertAddressAllowed(hostname, a.address, port);
    } catch (e) {
      return (callback as (e: Error | null, a: string, f?: number) => void)(e as Error, '', 0);
    }
    if ((options as dns.LookupOptions).all) return (callback as (e: null, a: dns.LookupAddress[]) => void)(null, list);
    const first = list[0];
    if (!first) return (callback as (e: Error, a: string, f: number) => void)(new Error(`Host ${hostname} nicht gefunden`), '', 0);
    return (callback as (e: null, a: string, f: number) => void)(null, first.address, first.family);
  });
}

/** IP-Literale umgehen `lookup` – deshalb prüft der Agent den Host zusätzlich selbst. */
function guardConnection(options: { host?: string | null; hostname?: string | null; port?: number | string | null }, defaultPort: number): number {
  const host = (options.hostname ?? options.host ?? '').replace(/^\[|\]$/g, '');
  const port = Number(options.port) || defaultPort;
  if (net.isIP(host)) assertAddressAllowed(host, host, port);
  return port;
}

class SafeHttpAgent extends http.Agent {
  createConnection(options: http.ClientRequestArgs, cb?: (err: Error | null, socket: net.Socket) => void) {
    const port = guardConnection(options, 80);
    // @ts-expect-error – createConnection ist in den Typen nicht als überschreibbar deklariert
    return super.createConnection({ ...options, lookup: lookupFor(port) }, cb);
  }
}

class SafeHttpsAgent extends https.Agent {
  createConnection(options: http.ClientRequestArgs, cb?: (err: Error | null, socket: net.Socket) => void) {
    const port = guardConnection(options, 443);
    // @ts-expect-error – siehe oben
    return super.createConnection({ ...options, lookup: lookupFor(port) }, cb);
  }
}

/** Agents für Bibliotheken mit Agent-Option (z. B. webdav: httpAgent/httpsAgent) */
// Ohne Keep-Alive: Jede Anfrage baut eine neu geprüfte Verbindung auf – widerrufene Freigaben greifen sofort
export const safeHttpAgent = new SafeHttpAgent({ keepAlive: false });
export const safeHttpsAgent = new SafeHttpsAgent({ keepAlive: false });

/**
 * TCP-Verbindung zu einem vom Benutzer gewählten Ziel (z. B. SMTP): IP-Literale vorab, Hostnamen über
 * safeLookup geprüft – die geprüfte Adresse ist auch die, zu der verbunden wird.
 */
export function safeConnect(host: string, port: number, onConnect?: () => void, timeoutMs = 20_000): net.Socket {
  const h = host.replace(/^\[|\]$/g, '');
  if (net.isIP(h)) assertAddressAllowed(h, h, port);
  const sock = net.connect({ host: h, port, lookup: lookupFor(port) }, () => {
    sock.setTimeout(0); // ab hier gelten die Zeitlimits der aufrufenden Bibliothek
    onConnect?.();
  });
  // Verbindungsaufbau begrenzen (sonst hängt ein Ziel, das Pakete verwirft, bis zum SYN-Timeout des Systems)
  sock.setTimeout(timeoutMs, () => sock.destroy(Object.assign(new Error(`Zeitüberschreitung beim Verbinden mit ${h}`), { code: 'ETIMEDOUT' })));
  return sock;
}

/* ───────────── fetch-kompatibler Abruf ───────────── */

function toBuffer(body: RequestInit['body']): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString());
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new Error('safeFetch: nicht unterstützter Body-Typ');
}

function headerRecord(init?: RequestInit["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init).forEach((v, k) => (out[k] = v));
  return out;
}

const MAX_REDIRECTS = 5;
/** Header, die bei einer Weiterleitung zu einer anderen Origin erhalten bleiben */
const SAFE_CROSS_ORIGIN_HEADERS = new Set(['accept', 'accept-language', 'user-agent', 'content-type', 'depth']);

/**
 * Wie fetch, aber jede Verbindung (auch nach Weiterleitungen) nur zu erlaubten Zielen.
 * Unterstützt die von Kuvert genutzten Teile der fetch-API (Methode, Header, Body als String/Buffer/
 * URLSearchParams, signal, redirect follow|manual|error).
 */
export interface SafeFetchInit extends RequestInit {
  /**
   * Höchstgröße der Antwort in Bytes (Standard 5 MB) – schützt vor Speicher-DoS durch fremde Server.
   * Größere Grenzen nur ausdrücklich für Downloads (Dateien, Dokumente), nie für JSON/XML, das komplett geparst wird.
   */
  maxBytes?: number;
  /** Auslöser (Benutzer-ID) für die Grenze je Benutzer – Standard: aus fetchOwner (je Anfrage gesetzt) */
  owner?: string;
  /**
   * Gesamtdauer je Anfrage inkl. Lesen der Antwort. Standard: 60 s bei maxBytes bis 5 MB, sonst 5 min.
   * Fristen über 60 s (Großdownloads) verlangen beim Lesen eine Mindestrate (im Mittel 8 KB/s nach 10 s),
   * damit tröpfelnde Server die gemeinsamen Leseplätze nicht lange belegen.
   */
  deadlineMs?: number;
  /**
   * Abruf als Hintergrundarbeit zählen (eigene, kleinere Quote, siehe MAX_BACKGROUND). Standard: isBackground(),
   * also alles, was in runInBackground() läuft.
   */
  background?: boolean;
}

export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_DEADLINE_MS = 5 * 60_000;

/** Antwort größer als erlaubt (AppError → Aufrufer reichen sie unverändert durch, keine Wiederholung) */
export class ResponseTooLargeError extends AppError {
  constructor(host: string, maxBytes: number) {
    super(502, 'response_too_large', `Antwort von ${host} ist zu groß (über ${Math.max(1, Math.round(maxBytes / 1024 / 1024))} MB)`);
  }
}

/* ───────────── Begrenzung gleichzeitiger Abrufe ───────────── */

/**
 * Höchstzahl gleichzeitig gelesener Antworten von Benutzerzielen. Ein Platz wird belegt, sobald die Kopfzeilen
 * da sind und der Rumpf gelesen werden soll, und bleibt belegt, bis der Rumpf vollständig gelesen oder abgebrochen
 * ist – so können viele parallele große Antworten den Speicher nicht gleichzeitig füllen. Verbindungsaufbau und
 * Warten auf die Antwort belegen keinen Platz (hängende Server blockieren niemanden).
 */
const MAX_CONCURRENT = 12;
/**
 * Höchstzahl gleichzeitig belegter Plätze je Ziel (Gegenstelle der Verbindung: IPv4-Adresse bzw. IPv6-/48-Netz,
 * damit Wildcard-DNS nicht viele „verschiedene“ Hosts vortäuscht), über ALLE Benutzer zusammen. Höchstens die Hälfte
 * der globalen Plätze: Ein einzelner (fremder, tröpfelnder) Server kann nie alle Plätze belegen – mehrere Benutzer
 * auf derselben Firmen-Nextcloud werden aber nicht hinter wenigen Plätzen gestaut (je Benutzer gilt MAX_PER_OWNER).
 */
const MAX_PER_HOST = 6;
/**
 * Je Ziel für Hosts, die die Administration ausdrücklich benannt hat (registerTrustedHosts, z. B. mailcow-Server,
 * oder Host-/IP-Eintrag unter Richtlinien → „Interne Ziele“): gemeinsam genutzte Server – nur einige Plätze bleiben
 * für alle übrigen Ziele frei.
 */
const MAX_PER_HOST_TRUSTED = 10;
/** Je Ziel für Abrufe ohne bekannten Auslöser (z. B. Webhooks): wie bisher eng begrenzt */
const MAX_PER_HOST_ANON = 3;
/** So lange wartet eine Anfrage höchstens auf einen freien Platz, danach 503 */
const QUEUE_TIMEOUT_MS = 20_000;
/** Höchstzahl wartender Anfragen (darüber sofort 503) */
const MAX_QUEUE = 200;
/** Höchstzahl wartender Anfragen je Ziel – ein Ziel darf die Warteschlange nicht für alle anderen füllen */
const MAX_QUEUE_PER_HOST = 40;
/**
 * Längste Belegdauer eines Platzes ohne Mindestrate: Anfragen mit längerer Frist (ausdrückliche Großdownloads)
 * müssen nach MIN_RATE_GRACE_MS im Mittel mindestens MIN_RATE_BYTES_PER_S liefern, sonst Abbruch.
 */
const MAX_SLOT_MS = 60_000;
const MIN_RATE_GRACE_MS = 10_000;
const MIN_RATE_BYTES_PER_S = 8 * 1024;

/**
 * Höchstzahl gleichzeitig belegter Plätze je BENUTZER (Auslöser des Abrufs, siehe fetchOwner): Ohne diese Grenze
 * könnte ein Benutzer mit wenigen eigenen Servern alle globalen Plätze fortlaufend belegen.
 */
const MAX_PER_OWNER = 2;
/** Höchstzahl wartender Anfragen je Benutzer */
const MAX_QUEUE_PER_OWNER = 10;
/** Plätze für Abrufe mit langer Frist (Großdownloads) – kurze Abrufe (Kalender, Chat, Webhooks) behalten immer Luft */
const MAX_LONG = 3;

/**
 * Hintergrundarbeit (runInBackground: Suchindex, Benachrichtigungs-Polling, Triage …) hat eine eigene, kleinere
 * Quote, damit sie interaktive Anfragen nie verdrängt: insgesamt höchstens MAX_BACKGROUND Plätze (der Oberfläche
 * bleiben immer MAX_CONCURRENT − MAX_BACKGROUND), je Ziel höchstens MAX_BACKGROUND_PER_HOST und je Benutzer
 * MAX_BACKGROUND_PER_OWNER (eigener Topf – zählt nicht gegen MAX_PER_OWNER der interaktiven Anfragen). Wartende
 * interaktive Anfragen werden bei frei werdenden Plätzen zuerst bedient.
 */
const MAX_BACKGROUND = 3;
const MAX_BACKGROUND_PER_HOST = 2;
const MAX_BACKGROUND_PER_OWNER = 1;
/** Höchstzahl wartender Hintergrundabrufe – sie dürfen die gemeinsame Warteschlange nicht füllen */
const MAX_QUEUE_BACKGROUND = 30;

/**
 * Wer einen Abruf auslöst (Benutzer-ID). Der Server setzt das je Anfrage (server.ts), Hintergrundjobs je Benutzer;
 * alternativ als Option `owner`. Ohne Besitzer gelten nur die globalen Grenzen und die je Ziel.
 */
export const fetchOwner = new AsyncLocalStorage<string>();

/** Ein Zähler (Topf) mit eigener Grenze: Ziel, Benutzer, Hintergrund, lange Frist … */
interface Bucket {
  key: string;
  limit: number;
}

interface Waiter {
  buckets: Bucket[];
  background: boolean;
  grant: () => void;
}

let activeSlots = 0;
/** Belegte Plätze je Schlüssel: Ziel („h:…“), Benutzer („u:…“), Hintergrund („bg“, „bgh:…“, „bgu:…“), lange Frist („long“) */
const bucketSlots = new Map<string, number>();
const waiting: Waiter[] = [];

function busyError(): AppError {
  return new AppError(503, 'service_busy', 'Dienst ausgelastet – zu viele gleichzeitige Verbindungen zu externen Servern, bitte gleich erneut versuchen');
}

function canTake(buckets: Bucket[]): boolean {
  return activeSlots < MAX_CONCURRENT && buckets.every((b) => (bucketSlots.get(b.key) ?? 0) < b.limit);
}

function take(buckets: Bucket[]): void {
  activeSlots++;
  for (const b of buckets) bucketSlots.set(b.key, (bucketSlots.get(b.key) ?? 0) + 1);
}

function give(buckets: Bucket[]): void {
  activeSlots--;
  for (const b of buckets) {
    const n = (bucketSlots.get(b.key) ?? 1) - 1;
    if (n > 0) bucketSlots.set(b.key, n);
    else bucketSlots.delete(b.key);
  }
  // Wartende der Reihe nach bedienen – zuerst interaktive, dann Hintergrundabrufe; Anfragen an volle
  // Ziele/Benutzer überspringen (blockieren andere nicht)
  for (const background of [false, true]) {
    for (let i = 0; i < waiting.length && activeSlots < MAX_CONCURRENT; ) {
      const w = waiting[i]!;
      if (w.background === background && canTake(w.buckets)) {
        waiting.splice(i, 1);
        take(w.buckets);
        w.grant();
      } else i++;
    }
  }
}

/** Schlüssel je Ziel: IPv4-Adresse bzw. IPv6-/48-Netz der Gegenstelle (ersatzweise der Hostname) */
function slotKey(remoteAddress: string | undefined, hostname: string): string {
  const a = remoteAddress?.split('%')[0];
  if (a && net.isIPv4(a)) return a;
  if (a && net.isIPv6(a)) {
    const b = v6Bytes(a);
    if (b) {
      if (b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) return `${b[12]}.${b[13]}.${b[14]}.${b[15]}`;
      // /48 statt /64: Ein Angreifer bekommt viele /64-Netze (schon ein /56 hat 256) – je Ziel zählt das ganze /48
      const groups: string[] = [];
      for (let i = 0; i < 6; i += 2) groups.push(((b[i]! << 8) | b[i + 1]!).toString(16));
      return `${groups.join(':')}::/48`;
    }
  }
  return hostname.toLowerCase().replace(/^\[|\]$/g, '');
}

/**
 * Hat die Administration diesen Host ausdrücklich benannt (→ höhere Grenze je Ziel)? Nur konkrete Host- bzw.
 * IP-Einträge zählen – „*“ und Netzbereiche (CIDR) geben interne Ziele frei, sagen aber nichts über gemeinsam
 * genutzte Server aus.
 */
function capacityTrusted(hostname: string, port: number): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (adminTrustedHost(h, port)) return true;
  try {
    for (const raw of policies.get().internalTargets ?? []) {
      const e = raw.trim().toLowerCase();
      if (!e || e === '*' || e.includes('/')) continue;
      if (e.startsWith('*.') ? h.endsWith(e.slice(1)) : h === e) return true;
    }
  } catch {
    /* Richtlinien nicht lesbar → normale Grenze */
  }
  return false;
}

/** Wer/was belegt einen Platz – daraus ergeben sich die Töpfe */
interface SlotRequest {
  hostKey: string;
  owner: string | undefined;
  long: boolean;
  background: boolean;
  trusted: boolean;
}

function bucketsFor(r: SlotRequest): Bucket[] {
  // Erster Eintrag immer das Ziel (für MAX_QUEUE_PER_HOST)
  const out: Bucket[] = [{ key: `h:${r.hostKey}`, limit: r.trusted ? MAX_PER_HOST_TRUSTED : MAX_PER_HOST }];
  if (r.background) {
    out.push({ key: 'bg', limit: MAX_BACKGROUND }, { key: `bgh:${r.hostKey}`, limit: MAX_BACKGROUND_PER_HOST });
    if (r.owner) out.push({ key: `bgu:${r.owner}`, limit: MAX_BACKGROUND_PER_OWNER });
  } else if (r.owner) {
    out.push({ key: `u:${r.owner}`, limit: MAX_PER_OWNER });
  }
  // Ohne Auslöser (Webhooks, Systemabrufe) gemeinsam eng je Ziel – sonst könnten sie ein Ziel bis MAX_PER_HOST füllen
  if (!r.owner) out.push({ key: `ha:${r.hostKey}`, limit: r.trusted ? MAX_PER_HOST_TRUSTED : MAX_PER_HOST_ANON });
  if (r.long) out.push({ key: 'long', limit: MAX_LONG });
  return out;
}

/** Belegt einen Platz (global, je Ziel, je Besitzer, ggf. Hintergrund/lange Frist); liefert eine (mehrfach aufrufbare) Freigabe */
function acquireSlot(r: SlotRequest, signal?: AbortSignal): Promise<() => void> {
  const buckets = bucketsFor(r);
  const makeRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      give(buckets);
    };
  };
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('Abgebrochen'));
  // Sofort belegen, wenn alle Töpfe Luft haben (Wartende an vollen Zielen/Benutzern blockieren andere nicht)
  if (canTake(buckets)) {
    take(buckets);
    return Promise.resolve(makeRelease());
  }
  if (waiting.length >= MAX_QUEUE) return Promise.reject(busyError());
  const hostKey = buckets[0]!.key;
  if (waiting.filter((w) => w.buckets[0]!.key === hostKey).length >= MAX_QUEUE_PER_HOST) return Promise.reject(busyError());
  if (r.background && waiting.filter((w) => w.background).length >= MAX_QUEUE_BACKGROUND) return Promise.reject(busyError());
  if (r.owner) {
    const ownerKey = r.background ? `bgu:${r.owner}` : `u:${r.owner}`;
    if (waiting.filter((w) => w.buckets.some((b) => b.key === ownerKey)).length >= MAX_QUEUE_PER_OWNER) return Promise.reject(busyError());
  }
  return new Promise((resolve, reject) => {
    const entry: Waiter = {
      buckets,
      background: r.background,
      grant: () => {
        cleanup();
        resolve(makeRelease());
      },
    };
    const remove = () => {
      const i = waiting.indexOf(entry);
      if (i >= 0) waiting.splice(i, 1);
      cleanup();
    };
    const onAbort = () => {
      remove();
      reject(signal?.reason ?? new Error('Abgebrochen'));
    };
    const timer = setTimeout(() => {
      remove();
      reject(busyError());
    }, QUEUE_TIMEOUT_MS);
    timer.unref?.();
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    waiting.push(entry);
  });
}

/** Für Tests/Diagnose: belegte und wartende Plätze (gesamt, je Ziel, Hintergrund) */
export function safeFetchLoad(): { active: number; waiting: number; background: number; hosts: Record<string, number> } {
  const hosts: Record<string, number> = {};
  for (const [k, n] of bucketSlots) if (k.startsWith('h:')) hosts[k.slice(2)] = n;
  return { active: activeSlots, waiting: waiting.length, background: bucketSlots.get('bg') ?? 0, hosts };
}

export async function safeFetch(input: string | URL | Request, init: SafeFetchInit = {}): Promise<Response> {
  let url = new URL(typeof input === 'string' || input instanceof URL ? input.toString() : input.url);
  let method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  let headers = headerRecord(init.headers ?? (input instanceof Request ? input.headers : undefined));
  let body = toBuffer(init.body ?? undefined);
  const redirectMode = init.redirect ?? 'follow';

  for (let hop = 0; ; hop++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TypeError(`Nicht unterstütztes Protokoll: ${url.protocol}`);
    const res = await requestOnce(
      url,
      method,
      headers,
      body,
      init.signal ?? undefined,
      init.maxBytes ?? DEFAULT_MAX_BYTES,
      // Kleine Antworten (Standardgrenze) brauchen keine 5 Minuten – kürzere Frist, damit langsam tröpfelnde
      // Server die gemeinsamen Leseplätze (Semaphore) nicht lange blockieren
      init.deadlineMs ?? ((init.maxBytes ?? DEFAULT_MAX_BYTES) <= DEFAULT_MAX_BYTES ? 60_000 : DEFAULT_DEADLINE_MS),
      init.owner ?? fetchOwner.getStore(),
      init.background ?? isBackground(),
    );
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location && redirectMode !== 'manual') {
      await res.body?.cancel().catch(() => undefined);
      if (redirectMode === 'error') throw new TypeError('Weiterleitung nicht erlaubt');
      if (hop >= MAX_REDIRECTS) throw new TypeError('Zu viele Weiterleitungen');
      const next = new URL(location, url);
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = method === 'HEAD' ? 'HEAD' : 'GET';
        body = undefined;
        headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !k.startsWith('content-')));
      }
      if (next.origin !== url.origin) {
        // Zugangsdaten (auch eigene Header wie X-Auth-Token) und Bodys nie an einen anderen Host weiterreichen:
        // Anfragen mit Inhalt (PUT, PROPFIND, REPORT … – bei 301/302/307/308 bliebe er erhalten) → ablehnen
        if (body?.length && method !== 'GET' && method !== 'HEAD') throw new TypeError('Weiterleitung mit Anfrageinhalt zu einem anderen Server abgelehnt');
        body = undefined;
        headers = Object.fromEntries(Object.entries(headers).filter(([k]) => SAFE_CROSS_ORIGIN_HEADERS.has(k) && !k.startsWith('content-')));
      }
      url = next;
      continue;
    }
    return res;
  }
}

function requestOnce(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  signal: AbortSignal | undefined,
  maxBytes: number,
  deadlineMs: number,
  owner: string | undefined,
  background: boolean,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const mod = url.protocol === 'https:' ? https : http;
    const agent = url.protocol === 'https:' ? safeHttpsAgent : safeHttpAgent;
    const h = { ...headers };
    if (body && !Object.keys(h).some((k) => k.toLowerCase() === 'content-length')) h['content-length'] = String(body.length);
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      reject(err);
    };
    let req: http.ClientRequest;
    try {
      req = mod.request(url, { method, headers: h, agent, signal });
    } catch (err) {
      return reject(err);
    }
    // Gesamtfrist (auch während die Antwort gelesen wird) – ein fremder Server darf nicht endlos tröpfeln.
    // Zerstört auch die Antwort selbst: Ist sie schon vollständig empfangen, wirkt req.destroy() nicht mehr.
    let response: http.IncomingMessage | undefined;
    const deadline = setTimeout(() => {
      const err = Object.assign(new Error(`Zeitüberschreitung bei ${url.host}`), { code: 'ETIMEDOUT' });
      req.destroy(err);
      response?.destroy(err);
    }, deadlineMs);
    deadline.unref?.();
    req.on('error', fail);
    // Ohne eigenes signal (z. B. tsdav, webdav) nicht unbegrenzt hängen: 60 s ohne Daten → Abbruch
    req.setTimeout(60_000, () => req.destroy(Object.assign(new Error(`Zeitüberschreitung bei ${url.host}`), { code: 'ETIMEDOUT' })));
    // 101 Switching Protocols bzw. abgebrochene Verbindungen: nie hängen bleiben
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      fail(new Error(`${url.host} hat einen Protokollwechsel verlangt`));
    });
    // Nach Eintreffen der Antwort zählt nur noch deren Zustand: Ein Server, der nach einer vollständigen Antwort
    // die Verbindung schließt, darf eine noch auf einen freien Platz wartende Antwort nicht scheitern lassen
    let responded = false;
    req.on('close', () => {
      if (!responded) fail(new Error(`Verbindung zu ${url.host} geschlossen`));
    });
    req.on('response', (res) => {
      responded = true;
      response = res;
      // Fehler hier dürfen nie als uncaught exception den Prozess beenden
      res.on('error', () => undefined);
      try {
        const status = res.statusCode ?? 0;
        if (status < 200 || status > 599) {
          res.destroy();
          return fail(new Error(`${url.host} lieferte einen ungültigen Statuscode (${status})`));
        }
        const out = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          try {
            if (Array.isArray(v)) for (const x of v) out.append(k, x);
            else if (v !== undefined) out.set(k, v);
          } catch {
            /* ungültiger Header-Wert → ignorieren */
          }
        }
        const finish = (stream: ReadableStream<Uint8Array> | null) => {
          const response = new Response(stream, { status, statusText: res.statusMessage, headers: out });
          Object.defineProperty(response, 'url', { value: url.toString() });
          settled = true;
          resolve(response);
        };
        // Weiterleitungen folgt safeFetch selbst; bei redirect: 'manual' brauchen die Aufrufer (tsdav-Discovery, GIFs,
        // Webhooks, Paperless) nur Status und Location – wie die opaqueredirect-Antwort von fetch ohne Rumpf
        const redirect = status >= 300 && status < 400 && !!res.headers.location;
        if (redirect) {
          // Rumpf einer Weiterleitung wird nie gelesen → Verbindung sofort schließen (kein Platz nötig)
          clearTimeout(deadline);
          res.destroy();
          return finish(null);
        }
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.destroy();
          return fail(new ResponseTooLargeError(url.host, maxBytes));
        }
        if (method === 'HEAD' || status === 204 || status === 205 || status === 304) {
          res.resume();
          res.on('end', () => clearTimeout(deadline));
          return finish(null);
        }
        /*
         * Erst lesen, wenn ein Platz frei ist (bis dahin bleibt der Rumpf pausiert: nur Socket-Puffer belegt). So
         * blockieren hängende Server ohne Antwort keine Plätze. Der Platz wird frei, sobald der Rumpf vollständig
         * gelesen, abgebrochen oder die Verbindung weg ist; ein nie gelesener Rumpf staut sich (Gegendruck) →
         * req.setTimeout (60 s ohne Daten) bzw. die Gesamtfrist zerstören die Verbindung → 'close'.
         */
        const gone = new AbortController();
        const onGone = () => gone.abort(new Error(`Verbindung zu ${url.host} geschlossen`));
        res.once('close', onGone);
        // Abbruch durch den Aufrufer beendet auch das Warten (nach Eintreffen der Antwort meldet req keinen Fehler mehr)
        acquireSlot(
          {
            hostKey: slotKey(res.socket?.remoteAddress, url.hostname),
            owner,
            long: deadlineMs > MAX_SLOT_MS,
            background,
            trusted: capacityTrusted(url.hostname, Number(url.port) || (url.protocol === 'https:' ? 443 : 80)),
          },
          signal ? AbortSignal.any([gone.signal, signal]) : gone.signal,
        ).then(
          (release) => {
            res.off('close', onGone);
            if (settled || res.destroyed) {
              release();
              return fail(new Error(`Verbindung zu ${url.host} geschlossen`)); // nach settled wirkungslos
            }
            // Mindestrate für lange Fristen (Großdownloads): Ohne sie könnte ein tröpfelnder Server einen Platz bis
            // zum Ende der Frist belegen; kurze Fristen (≤ 60 s) begrenzen die Belegdauer schon selbst
            let total = 0;
            let rateTimer: NodeJS.Timeout | undefined;
            const slotStart = Date.now();
            if (deadlineMs > MAX_SLOT_MS) {
              rateTimer = setInterval(() => {
                const ms = Date.now() - slotStart;
                if (ms >= MIN_RATE_GRACE_MS && total < (MIN_RATE_BYTES_PER_S * ms) / 1000) {
                  res.destroy(Object.assign(new Error(`${url.host} liefert zu langsam`), { code: 'ETIMEDOUT' }));
                }
              }, 2_000);
              rateTimer.unref?.();
            }
            // Der Platz muss in JEDEM Fall frei werden – auch wenn der Aufrufer den Rumpf verwirft, nachdem er schon
            // vollständig empfangen ist (dann meldet res kein 'close'), oder ihn nie liest. Deshalb mehrere Auslöser,
            // die alle auf dasselbe, nur einmal wirksame done() führen.
            let released = false;
            let limiter: Transform | undefined;
            const done = () => {
              if (released) return;
              released = true;
              clearInterval(rateTimer);
              clearTimeout(slotTimer);
              release();
            };
            // Harte Obergrenze für die Belegung: spätestens zur Frist alles abbauen und freigeben
            const slotTimer = setTimeout(
              () => {
                const err = Object.assign(new Error(`Zeitüberschreitung bei ${url.host}`), { code: 'ETIMEDOUT' });
                limiter?.destroy(err);
                res.destroy(err);
                done();
              },
              Math.max(1_000, deadlineMs - (Date.now() - startedAt)),
            );
            slotTimer.unref?.();
            res.once('close', done);
            try {
              // Größe mitzählen und beim Überschreiten abbrechen
              limiter = new Transform({
                transform(chunk: Buffer, _enc, cb) {
                  total += chunk.length;
                  if (total > maxBytes) cb(new ResponseTooLargeError(url.host, maxBytes));
                  else cb(null, chunk);
                },
              });
              // Verwirft der Aufrufer den Strom (cancel) oder ist er fertig: Antwort abbauen und Platz freigeben
              limiter.once('close', () => {
                if (!res.destroyed) res.destroy();
                done();
              });
              pipeline(res, limiter, () => {
                clearTimeout(deadline);
                if (!res.destroyed) res.destroy();
                done();
              });
              finish(Readable.toWeb(limiter) as ReadableStream<Uint8Array>);
            } catch (err) {
              // z. B. ungültiger Statustext → Response wirft; nie als unbehandelte Ablehnung enden
              res.destroy();
              done();
              fail(err as Error);
            }
          },
          (err: Error) => {
            res.destroy();
            fail(err);
          },
        );
      } catch (err) {
        res.destroy();
        fail(err as Error);
      }
    });
    req.end(body);
  });
}
