/**
 * Client für die REST-API von BookStack (https://demo.bookstackapp.com/api/docs).
 * Authentifizierung: `Authorization: Token <token_id>:<token_secret>` – persönlicher API-Token
 * je Benutzer (in BookStack unter „Mein Konto → Zugriff & Sicherheit → API-Token“, benötigt die
 * Rolle mit der Berechtigung „Auf System-API zugreifen“). Fehler kommen als { error: { message, code } }.
 */
import { AppError, BadRequestError, HttpError } from '../../core/errors.js';
import { safeFetch } from '../../core/safe-fetch.js';

export function normalizeBookStackUrl(v: string): string {
  let s = (v ?? '').trim();
  if (!s) throw new BadRequestError('URL von BookStack fehlt');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/api\/?$/i, '').replace(/\/+$/, '')}`;
  } catch {
    throw new BadRequestError('URL von BookStack ist ungültig');
  }
}

/** Lesbare Fehlermeldung aus einer BookStack-Antwort ({ error: { message, validation? } }) */
function errorDetail(text: string): string {
  try {
    const p = JSON.parse(text) as { error?: { message?: unknown; validation?: Record<string, unknown> }; message?: unknown };
    const e = p.error;
    if (e) {
      const validation = e.validation
        ? Object.entries(e.validation)
            .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(' ') : String(v)}`)
            .join('; ')
        : '';
      return [typeof e.message === 'string' ? e.message : '', validation].filter(Boolean).join(' – ');
    }
    if (typeof p.message === 'string') return p.message;
  } catch {
    /* kein JSON */
  }
  return text.replace(/<[^<>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
}

type Query = Record<string, string | number | boolean | undefined | null>;

/** Obergrenze für JSON-Antworten einer benutzerdefinierten Adresse (Seiten enthalten HTML) */
const MAX_JSON_BYTES = 10 * 1024 * 1024;

export class BookStackClient {
  /** restricted: URL stammt vom Benutzer (eigene Adresse) → nur erlaubte Ziele, keine Antwortinhalte in Fehlern */
  constructor(
    readonly baseUrl: string,
    private token: string,
    private restricted = false,
  ) {}

  private url(path: string, query?: Query) {
    const u = new URL(`${this.baseUrl}/api/${path.replace(/^\/+/, '')}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
    return u.toString();
  }

  /** Nur lesende Anfragen (GET) – Kuvert schreibt nichts nach BookStack */
  async fetch(path: string, opts: { query?: Query; timeoutMs?: number } = {}): Promise<Response> {
    const headers: Record<string, string> = { Authorization: `Token ${this.token}`, Accept: 'application/json' };
    let res: Response;
    try {
      const init = { method: 'GET', headers, redirect: 'manual' as const, signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000) };
      res = this.restricted ? await safeFetch(this.url(path, opts.query), { ...init, maxBytes: MAX_JSON_BYTES }) : await fetch(this.url(path, opts.query), init);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(502, 'bookstack_unreachable', `BookStack nicht erreichbar: ${(err as Error).message}`);
    }
    if (res.ok) return res;

    const text = await res.text().catch(() => '');
    const detail = this.restricted ? '' : errorDetail(text);
    if (res.status >= 300 && res.status < 400) {
      throw new AppError(400, 'bookstack_redirect', 'BookStack leitet auf eine Anmeldeseite um – ist die URL korrekt (ohne /api)?');
    }
    switch (res.status) {
      case 401:
        // Bewusst kein 401 (würde im Frontend als "abgemeldet" gewertet)
        throw new AppError(400, 'bookstack_auth', 'BookStack: API-Token ungültig oder abgelaufen');
      case 403:
        throw new AppError(403, 'bookstack_forbidden', `BookStack: keine Berechtigung${detail ? ` – ${detail}` : ''}`);
      case 404:
        throw new AppError(404, 'not_found', `BookStack: nicht gefunden${detail ? ` – ${detail}` : ''}`);
      case 422:
      case 400:
        throw new BadRequestError(`BookStack: ${detail || 'ungültige Anfrage'}`);
      case 429:
        throw new AppError(429, 'rate_limited', 'BookStack: Anfragelimit erreicht – bitte einen Moment warten');
      default:
        throw new HttpError(res.status, `BookStack-Fehler ${res.status}${detail ? `: ${detail}` : ''}`);
    }
  }

  async json<T>(path: string, query?: Query): Promise<T> {
    const res = await this.fetch(path, { query });
    return (await res.json()) as T;
  }

  async text(path: string, query?: Query): Promise<string> {
    const res = await this.fetch(path, { query });
    return res.text();
  }

  /** Alle Einträge einer Liste (count max. 500 je Seite laut API) */
  async all<T>(path: string, query?: Query, max = 2000): Promise<T[]> {
    const out: T[] = [];
    for (let offset = 0; offset < max; offset += 500) {
      const r = await this.json<{ data: T[]; total: number }>(path, { ...query, count: 500, offset });
      out.push(...r.data);
      if (out.length >= r.total || r.data.length < 500) break;
    }
    return out;
  }
}
