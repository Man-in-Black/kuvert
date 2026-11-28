/**
 * Client für die (lesende) REST-API von Mail-Archiver (https://github.com/s1t5/mail-archiver).
 * Authentifizierung: `Authorization: Bearer ma_…` (persönlicher Schlüssel je Benutzer).
 * Fehler kommen als RFC-7807 problem+json.
 */
import { config } from '../../config.js';
import { AppError, BadRequestError, HttpError } from '../../core/errors.js';
import { safeFetch } from '../../core/safe-fetch.js';

/** Obergrenzen für Antworten des Archivs (Server ist ggf. benutzerdefiniert → nicht vertrauen) */
const MAX_JSON_BYTES = 10 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;
/** Anhänge wie beim Upload; Roh-EML enthält Anhänge base64-kodiert (+⅓) */
const maxBinaryBytes = () => Math.ceil(config.uploadMaxMb * 1.4 * 1024 * 1024);

export function normalizeArchiverUrl(v: string): string {
  let s = (v ?? '').trim();
  if (!s) throw new BadRequestError('URL des Mail-Archivers fehlt');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/api(\/v1)?\/?$/i, '').replace(/(?<!\/)\/+$/, '')}`;
  } catch {
    throw new BadRequestError('URL des Mail-Archivers ist ungültig');
  }
}

/** Dateiname aus Content-Disposition (filename* bevorzugt) */
export function filenameFromDisposition(h: string | null): string | undefined {
  if (!h) return undefined;
  const star = h.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/);
  if (star) {
    try {
      return decodeURIComponent(star[1]!.trim().replace(/^"|"$/g, ''));
    } catch {
      /* weiter */
    }
  }
  const plain = h.match(/filename\s*=\s*"?([^";]+)"?/i);
  return plain?.[1]?.trim();
}

/**
 * Liest den Antwortrumpf höchstens bis maxBytes: zu große Content-Length wird vorab abgelehnt,
 * sonst wird beim Streamen abgebrochen. Liefert undefined, wenn die Grenze überschritten ist.
 */
async function readLimited(res: Response, maxBytes: number): Promise<Buffer | undefined> {
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

export class ArchiverClient {
  /** restricted: URL stammt vom Benutzer (eigene Adresse) → nur erlaubte Ziele, keine Antwortinhalte in Fehlern */
  constructor(
    private baseUrl: string,
    private apiKey: string,
    private restricted = false,
  ) {}

  private url(path: string, query?: Record<string, unknown>) {
    const u = new URL(`${this.baseUrl}/api/v1/${path.replace(/^\/+/, '')}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
    return u.toString();
  }

  async fetch(path: string, query?: Record<string, unknown>, maxBytes = MAX_JSON_BYTES): Promise<Response> {
    let res: Response;
    try {
      // Größengrenze schon beim Abruf (eingeschränkt) und zusätzlich beim Lesen (readBody, beide Wege)
      const init = { headers: { Authorization: `Bearer ${this.apiKey}`, Accept: 'application/json, */*' }, signal: AbortSignal.timeout(30_000) };
      res = this.restricted ? await safeFetch(this.url(path, query), { ...init, maxBytes }) : await fetch(this.url(path, query), init);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(502, 'archiver_unreachable', `Mail-Archiver nicht erreichbar: ${(err as Error).message}`);
    }
    if (res.ok) return res;

    const text = ((await readLimited(res, MAX_ERROR_BYTES).catch(() => undefined)) ?? Buffer.alloc(0)).toString('utf8');
    let detail = '';
    if (!this.restricted) {
      try {
        const p = JSON.parse(text) as { title?: string; detail?: string };
        detail = p.detail || p.title || '';
      } catch {
        detail = text.slice(0, 200);
      }
    }
    switch (res.status) {
      case 401:
        // Bewusst kein 401 (würde im Frontend als "abgemeldet" gewertet)
        throw new AppError(400, 'archiver_auth', 'Mail-Archiver: API-Schlüssel ungültig, abgelaufen oder widerrufen');
      case 403:
        throw new AppError(403, 'archiver_forbidden', `Mail-Archiver: nicht erlaubt${detail ? ` – ${detail}` : ' (Downloads im Archiv deaktiviert?)'}`);
      case 404:
        throw new AppError(404, 'not_found', `Mail-Archiver: nicht gefunden${detail ? ` – ${detail}` : ' (oder API nicht aktiviert: Api__Enabled=true)'}`);
      case 429:
        throw new AppError(429, 'rate_limited', 'Mail-Archiver: Anfragelimit erreicht – bitte einen Moment warten');
      case 400:
        throw new BadRequestError(`Mail-Archiver: ${detail || 'ungültige Anfrage'}`);
      default:
        throw new HttpError(res.status, `Mail-Archiver-Fehler ${res.status}${detail ? `: ${detail}` : ''}`);
    }
  }

  async json<T>(path: string, query?: Record<string, unknown>): Promise<T> {
    const res = await this.fetch(path, query);
    const buf = await this.readBody(res, MAX_JSON_BYTES);
    try {
      return JSON.parse(buf.toString('utf8')) as T;
    } catch {
      throw new AppError(502, 'archiver_invalid', 'Mail-Archiver: ungültige Antwort');
    }
  }

  async binary(path: string): Promise<{ data: Buffer; contentType: string; filename?: string }> {
    const res = await this.fetch(path, undefined, maxBinaryBytes());
    return {
      data: await this.readBody(res, maxBinaryBytes()),
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      filename: filenameFromDisposition(res.headers.get('content-disposition')),
    };
  }

  private async readBody(res: Response, maxBytes: number): Promise<Buffer> {
    let buf: Buffer | undefined;
    try {
      buf = await readLimited(res, maxBytes);
    } catch (err) {
      throw new AppError(502, 'archiver_unreachable', `Mail-Archiver: Antwort unvollständig: ${(err as Error).message}`);
    }
    if (!buf) throw new AppError(502, 'archiver_too_large', `Mail-Archiver: Antwort größer als ${Math.round(maxBytes / 1024 / 1024)} MB`);
    return buf;
  }
}
