/**
 * Schlanker Microsoft-Graph-Client: Token-Verwaltung, Paging, JSON-Batching,
 * Hilfsfunktionen für Postfach-Pfade und kodierte IDs.
 */
import { config } from '../../config.js';
import { apiFetch, apiJson, type RequestOptions } from '../../core/http.js';
import { AppError, BadRequestError, HttpError } from '../../core/errors.js';
import { ResponseTooLargeError } from '../../core/safe-fetch.js';
import type { AccountContext } from '../../core/module.js';
import { removeTagBlocks } from '../../core/mime.js';
import { createTokenManager } from '../../core/oauth.js';
import { msOAuthClient, msRefreshScopes } from './oauth.js';

export const GRAPH = 'https://graph.microsoft.com/v1.0';

/** Gehört die absolute Adresse zu Microsoft Graph? (genaues Präfix, keine Zugangsdaten/Ports in der URL) */
export function isGraphUrl(url: string): boolean {
  if (!url.startsWith('https://graph.microsoft.com/')) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.host === 'graph.microsoft.com' && !u.username && !u.password;
  } catch {
    return false;
  }
}

/**
 * Höchstgröße gepufferter Downloads (OneDrive-Dateien, Rohnachrichten, Anhänge): 2× Upload-Limit, mindestens
 * 64 MB. Graph/OneDrive sind feste Ziele (nicht „restricted“) – die maxBytes-Grenze von safeFetch greift dort
 * nicht, deshalb begrenzt das Modul selbst (Größe vorab aus den Metadaten und beim Lesen).
 */
export const DOWNLOAD_MAX_BYTES = Math.max(64, config.uploadMaxMb * 2) * 1024 * 1024;
/** Frist fürs Lesen eines Downloads (apiFetch begrenzt nur die Zeit bis zu den Kopfzeilen) */
const READ_DEADLINE_MS = 5 * 60_000;
/** Abbruch, wenn so lange gar keine Daten kommen */
const READ_STALL_MS = 60_000;

/** Fehler, wenn die Metadaten schon eine zu große Datei melden */
export class FileTooLargeError extends AppError {
  constructor(maxBytes: number) {
    super(413, 'file_too_large', `Datei ist zu groß zum Herunterladen (über ${Math.round(maxBytes / 1024 / 1024)} MB)`);
  }
}

/** Prüft eine aus den Metadaten bekannte Größe gegen die Grenze */
export function assertDownloadSize(size: number | string | undefined | null, maxBytes = DOWNLOAD_MAX_BYTES): void {
  const n = Number(size);
  if (size !== undefined && size !== null && size !== '' && Number.isFinite(n) && n > maxBytes) throw new FileTooLargeError(maxBytes);
}

/**
 * Liest den Rumpf mit Größen- und Zeitgrenze in einen Buffer. Content-Length wird vorab geprüft, beim Lesen wird
 * mitgezählt und bei Überschreitung, Ablauf der Frist oder Stillstand abgebrochen (Verbindung wird verworfen).
 */
export async function readLimited(res: Response, maxBytes = DOWNLOAD_MAX_BYTES, deadlineMs = READ_DEADLINE_MS): Promise<Buffer> {
  const host = (() => {
    try {
      return new URL(res.url).host || 'Microsoft';
    } catch {
      return 'Microsoft';
    }
  })();
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new ResponseTooLargeError(host, maxBytes);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timedOut = false;
  const cancel = () => {
    timedOut = true;
    reader.cancel().catch(() => undefined);
  };
  const deadline = setTimeout(cancel, deadlineMs);
  let stall = setTimeout(cancel, READ_STALL_MS);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) throw new HttpError(504, `Zeitüberschreitung beim Herunterladen von ${host}`);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ResponseTooLargeError(host, maxBytes);
      }
      chunks.push(value);
      clearTimeout(stall);
      stall = setTimeout(cancel, READ_STALL_MS);
    }
  } finally {
    clearTimeout(deadline);
    clearTimeout(stall);
  }
  return Buffer.concat(chunks, total);
}

export interface GraphOptions extends Omit<RequestOptions, 'token' | 'query'> {
  /** Zusätzliche Prefer-Werte, z. B. 'outlook.timezone="UTC"' */
  prefer?: string[];
}

export interface BatchRequest {
  id?: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT';
  /** Relativ zu /v1.0, z. B. "/me/messages/{id}" */
  url: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface BatchResponse {
  id: string;
  status: number;
  body?: any;
}

interface ODataPage<T> {
  value?: T[];
  '@odata.nextLink'?: string;
}

/** Baut einen Query-String mit %20 statt "+" (Graph/OData-sicher). */
export function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    // Kommas, Doppelpunkte und Schrägstriche lesbar lassen (in Query-Strings erlaubt, OData-üblich)
    parts.push(`${k}=${encodeURIComponent(String(v)).replace(/%2C/gi, ',').replace(/%3A/gi, ':').replace(/%2F/gi, '/')}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

export const enc = encodeURIComponent;

/** Postfach-Schlüssel "me" oder SMTP-Adresse eines freigegebenen Postfachs → API-Pfad */
export function mbPath(mb: string): string {
  return !mb || mb === 'me' ? '/me' : `/users/${enc(mb)}`;
}

/** Kodiert Postfach + Graph-ID zu einer opaken ID ("me|AAMk…") */
export function encId(mb: string, id: string): string {
  return `${mb || 'me'}|${id}`;
}

export function decId(value: string): { mb: string; id: string } {
  const i = value.indexOf('|');
  if (i < 0) return { mb: 'me', id: value };
  return { mb: value.slice(0, i) || 'me', id: value.slice(i + 1) };
}

/** Führt fn für alle Elemente mit begrenzter Parallelität aus. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}

export class GraphClient {
  private tm: ReturnType<typeof createTokenManager>;

  constructor(readonly ctx: AccountContext) {
    this.tm = createTokenManager(ctx, msOAuthClient, () => msRefreshScopes(ctx.account.config));
  }

  readonly token = (): Promise<string> => this.tm.getAccessToken();

  /** Absolute Adressen (z. B. @odata.nextLink, Cursor aus dem Client) nur, wenn sie zu Graph gehören – das Token geht mit */
  url(path: string): string {
    if (/^[a-z][a-z0-9+.-]*:/i.test(path)) {
      if (!isGraphUrl(path)) throw new BadRequestError('Ungültige Microsoft-Graph-Adresse');
      return path;
    }
    return `${GRAPH}${path}`;
  }

  private opts(o: GraphOptions = {}): RequestOptions {
    const prefer = ['IdType="ImmutableId"', ...(o.prefer ?? [])].join(', ');
    return { ...o, token: this.token, headers: { Prefer: prefer, ...(o.headers ?? {}) } };
  }

  json<T = any>(path: string, o?: GraphOptions): Promise<T> {
    return apiJson<T>(this.url(path), this.opts(o));
  }

  raw(path: string, o?: GraphOptions): Promise<Response> {
    return apiFetch(this.url(path), this.opts(o));
  }

  /** Lädt binäre Inhalte begrenzt (o.maxBytes, Standard DOWNLOAD_MAX_BYTES) in den Speicher */
  async buffer(path: string, o: GraphOptions = {}): Promise<{ data: Buffer; contentType: string; headers: Headers }> {
    const res = await apiFetch(this.url(path), this.opts(o));
    return {
      data: await readLimited(res, o.maxBytes ?? DOWNLOAD_MAX_BYTES, Math.max(o.timeoutMs ?? 0, READ_DEADLINE_MS)),
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      headers: res.headers,
    };
  }

  async page<T = any>(path: string, o?: GraphOptions): Promise<{ items: T[]; next?: string }> {
    const r = await this.json<ODataPage<T>>(path, o);
    return { items: r?.value ?? [], next: r?.['@odata.nextLink'] };
  }

  /** Lädt alle Seiten (bis max Einträge). */
  async all<T = any>(path: string, o?: GraphOptions, max = 2000): Promise<T[]> {
    const out: T[] = [];
    let url: string | undefined = path;
    while (url && out.length < max) {
      const p: { items: T[]; next?: string } = await this.page<T>(url, o);
      out.push(...p.items);
      url = p.next;
    }
    return out.slice(0, max);
  }

  /**
   * JSON-Batching (max. 20 Anfragen pro Batch, Antworten in Eingangsreihenfolge).
   * Graph führt die Anfragen eines Batches parallel aus. Betreffen sie dasselbe Element
   * (z. B. mehrere Anhänge einer Nachricht), kollidieren die ChangeKeys
   * („IrresolvableConflict“) – dann `sequential` setzen, das verkettet sie per dependsOn.
   */
  async batch(requests: BatchRequest[], opts: { sequential?: boolean } = {}): Promise<BatchResponse[]> {
    const results: BatchResponse[] = [];
    for (let i = 0; i < requests.length; i += 20) {
      const ids = requests.slice(i, i + 20).map((r, j) => r.id ?? String(i + j));
      const chunk = requests.slice(i, i + 20).map((r, j) => ({
        id: ids[j]!,
        ...(opts.sequential && j > 0 ? { dependsOn: [ids[j - 1]!] } : {}),
        method: r.method,
        url: r.url,
        body: r.body,
        headers: {
          Prefer: 'IdType="ImmutableId"',
          ...(r.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(r.headers ?? {}),
        },
      }));
      const res = await this.json<{ responses: BatchResponse[] }>('/$batch', { method: 'POST', body: { requests: chunk } });
      const byId = new Map((res?.responses ?? []).map((x) => [x.id, x]));
      for (const c of chunk) results.push(byId.get(c.id) ?? { id: c.id, status: 500, body: { error: { message: 'Keine Antwort im Batch' } } });
    }
    return results;
  }

  /** Wie batch(), wirft aber beim ersten Fehler. */
  async batchOrThrow(requests: BatchRequest[], opts: { sequential?: boolean } = {}): Promise<BatchResponse[]> {
    const res = await this.batch(requests, opts);
    const failed = res.find((r) => r.status >= 400);
    if (failed) {
      const msg = failed.body?.error?.message ?? `Fehler ${failed.status}`;
      throw new HttpError(failed.status, `Microsoft Graph: ${msg}`, failed.body);
    }
    return res;
  }
}

/* ───────────── Datums-Hilfen (dateTimeTimeZone) ───────────── */

const UTC_NAMES = new Set(['UTC', 'ETC/UTC', 'COORDINATED UNIVERSAL TIME', 'GMT', 'Z']);

/** Graph dateTimeTimeZone → ISO (bei UTC mit "Z"), sonst lokale Zeit ohne Zone. */
export function fromGraphDateTime(dt?: { dateTime?: string; timeZone?: string } | null): string {
  if (!dt?.dateTime) return '';
  const s = dt.dateTime.replace(/(\.\d{3})\d+$/, '$1');
  const tz = (dt.timeZone ?? 'UTC').toUpperCase();
  if (UTC_NAMES.has(tz)) {
    const d = new Date(/[zZ]|[+-]\d\d:\d\d$/.test(s) ? s : `${s}Z`);
    return Number.isNaN(d.getTime()) ? s : d.toISOString();
  }
  return s;
}

/** ISO-Zeitpunkt → Graph dateTimeTimeZone in UTC */
export function toGraphUtc(iso: string): { dateTime: string; timeZone: string } {
  const d = new Date(iso);
  return { dateTime: d.toISOString().replace(/Z$/, ''), timeZone: 'UTC' };
}

/**
 * ISO-Zeitpunkt → Graph dateTimeTimeZone in einer IANA-Zeitzone (lokale Wandzeit),
 * damit Serien über Sommer-/Winterzeit hinweg die lokale Uhrzeit behalten. Fallback: UTC.
 */
export function toGraphZoned(iso: string, timeZone?: string): { dateTime: string; timeZone: string } {
  if (!timeZone || /^utc$/i.test(timeZone)) return toGraphUtc(iso);
  const d = new Date(iso);
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(d)
        .map((p) => [p.type, p.value]),
    );
    return { dateTime: `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`, timeZone };
  } catch {
    return toGraphUtc(iso);
  }
}

/** Kalenderdatum (YYYY-MM-DD) eines Zeitpunkts in einer Zeitzone */
export function localDate(iso: string, timeZone?: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function stripHtml(html: string): string {
  return removeTagBlocks(html, ['style'])
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^<>]+>/g, '') // [^<>] statt [^>]: sonst quadratisch bei vielen „<“ ohne „>“
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
