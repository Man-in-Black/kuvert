/**
 * DAV-Sitzung pro Konto: getrennte tsdav-Clients für CalDAV und CardDAV
 * (Discovery + Login einmalig, danach wiederverwendet).
 */
import { DAVClient } from 'tsdav';
import { AppError, AuthError, BadRequestError, HttpError, NotFoundError } from '../../core/errors.js';
import { ResponseTooLargeError, safeFetch, type SafeFetchInit } from '../../core/safe-fetch.js';

/**
 * Höchstgröße EINER CalDAV-/CardDAV-Antwort (XML, wird komplett geparst). Sammelantworten (alle vCards eines
 * Adressbuchs, alle Termine eines Zeitraums) werden nicht mehr in einem Stück geladen, sondern als URL-Liste
 * (nur ETags, klein) und danach in Teilen zu DAV_MULTIGET_CHUNK Objekten (siehe fetchObjectsChunked) – große
 * Adressbücher scheitern so nicht mehr an dieser Grenze, und keine einzelne Antwort wird beliebig groß.
 */
const DAV_MAX_BYTES = 16 * 1024 * 1024;
/** Objekte je multiget-Anfrage (wird bei zu großer Antwort halbiert, bis hinunter zu einem Objekt) */
export const DAV_MULTIGET_CHUNK = 50;
/**
 * Obergrenze für eine ganze Sammlung im Speicher (Summe der Objektinhalte in Zeichen, ca. 100 MB): Darüber bricht
 * das Laden mit einer verständlichen Meldung ab, statt den Server-Speicher zu füllen.
 */
export const DAV_COLLECTION_MAX_CHARS = 100 * 1024 * 1024;

function isTooLarge(err: unknown): boolean {
  return err instanceof ResponseTooLargeError || (err as AppError | undefined)?.code === 'response_too_large';
}

/**
 * Objekt-URLs aus einer Abfrage (REPORT mit nur getetag): absolut, ohne die Sammlung selbst, ohne Duplikate.
 */
export function objectUrlsOf(refs: { href?: string }[], collection: string, filter: (url: string) => boolean = (u) => !!u): string[] {
  const base = withTrailingSlash(collection);
  const self = normPath(new URL(base));
  const out = new Set<string>();
  for (const r of refs) {
    if (typeof r.href !== 'string' || !r.href.trim()) continue;
    let u: URL;
    try {
      u = new URL(r.href, base);
    } catch {
      continue;
    }
    if (withTrailingSlash(normPath(u)) === self) continue;
    if (filter(u.href)) out.add(u.href);
  }
  return [...out];
}

/**
 * Zusätzliche multiget-Anfragen durch Halbieren je Sammlung über die Grundzahl (ein Teil je DAV_MULTIGET_CHUNK
 * Objekte) hinaus: höchstens Grundzahl + DAV_SPLIT_EXTRA_REQUESTS. Ohne Obergrenze könnte ein Server, der jede
 * Teilantwort zu groß liefert, je 50er-Block ~99 Anfragen à DAV_MAX_BYTES auslösen.
 */
const DAV_SPLIT_EXTRA_REQUESTS = 20;
/** Höchstens so viele Bytes je Sammlung in abgebrochenen (zu großen) Antworten – siehe fetchObjectsChunked */
const DAV_DISCARD_MAX_BYTES = 2 * DAV_COLLECTION_MAX_CHARS;

/**
 * Lädt Objekte (vCards, Kalenderobjekte) in Teilen per multiget. Ist eine Teilantwort zu groß, wird der Teil
 * halbiert; ein einzelnes Objekt über DAV_MAX_BYTES wird übersprungen (liegt ohnehin weit über den Grenzen für
 * einzelne vCards/iCalendar-Objekte). Die Gesamtgröße ist durch DAV_COLLECTION_MAX_CHARS begrenzt. Abgebrochene
 * (zu große) Antworten zählen je DAV_MAX_BYTES gegen ein eigenes Budget von DAV_DISCARD_MAX_BYTES (eine legitime
 * Sammlung unter DAV_COLLECTION_MAX_CHARS bricht beim Halbieren höchstens etwa doppelt so viel ab), und die Zahl der
 * Anfragen ist begrenzt (DAV_SPLIT_EXTRA_REQUESTS). Bei Überschreitung: 502 dav_too_large.
 */
export async function fetchObjectsChunked<T extends { data?: unknown }>(
  urls: string[],
  fetchChunk: (chunk: string[]) => Promise<T[]>,
  what: string,
): Promise<T[]> {
  const out: T[] = [];
  let chars = 0;
  let discarded = 0;
  const baseRequests = Math.ceil(urls.length / DAV_MULTIGET_CHUNK);
  const maxRequests = 2 * baseRequests + DAV_SPLIT_EXTRA_REQUESTS;
  let requests = 0;
  const tooLarge = () => new AppError(502, 'dav_too_large', `${what} ist zu groß (über ${Math.round(DAV_COLLECTION_MAX_CHARS / 1024 / 1024)} MB)`);
  const load = async (chunk: string[]): Promise<void> => {
    if (++requests > maxRequests) throw tooLarge();
    let objs: T[];
    try {
      objs = await fetchChunk(chunk);
    } catch (err) {
      if (!isTooLarge(err)) throw err;
      // Abgebrochene Antwort wurde bis DAV_MAX_BYTES gelesen → zählt gegen das Budget für Verworfenes
      discarded += DAV_MAX_BYTES;
      if (discarded > DAV_DISCARD_MAX_BYTES) throw tooLarge();
      if (chunk.length === 1) return; // Einzelnes übergroßes Objekt auslassen
      const mid = Math.ceil(chunk.length / 2);
      await load(chunk.slice(0, mid));
      await load(chunk.slice(mid));
      return;
    }
    for (const o of objs) {
      chars += typeof o.data === 'string' ? o.data.length : 0;
      if (chars > DAV_COLLECTION_MAX_CHARS) throw tooLarge();
      out.push(o);
    }
  };
  for (let i = 0; i < urls.length; i += DAV_MULTIGET_CHUNK) await load(urls.slice(i, i + DAV_MULTIGET_CHUNK));
  return out;
}

export interface DavCredentials {
  serverUrl: string;
  username: string;
  password: string;
}

/** Wandelt tsdav-/fetch-Fehler in verständliche Fehler um. */
export function mapDavError(err: unknown, what = 'DAV-Server'): Error {
  if (err instanceof AppError) return err;
  const msg = (err as Error)?.message ?? String(err);
  if (/\b401\b|unauthori[sz]ed|invalid credentials/i.test(msg)) return new AuthError(`${what}: Anmeldung fehlgeschlagen – Benutzername oder Passwort falsch`);
  if (/\b403\b|forbidden/i.test(msg)) return new AppError(403, 'dav_forbidden', `${what}: Zugriff verweigert`);
  if (/\b404\b|not found/i.test(msg)) return new NotFoundError('Ressource auf dem DAV-Server');
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed|EAI_AGAIN/i.test(msg)) return new AppError(502, 'dav_unreachable', `${what} nicht erreichbar: ${msg}`);
  return new AppError(502, 'dav_error', `${what}: ${msg}`);
}

/** Prüft eine Response von tsdav-Schreibaufrufen (die nicht selbst werfen). */
export async function ensureOk(res: Response, action: string): Promise<Response> {
  // Rumpf wird nie gebraucht (auch nicht bei Erfolg, z. B. 201 mit Inhalt) – freigeben, damit kein Leseplatz von
  // safeFetch bis zum Fristende belegt bleibt. Antwortinhalt bewusst nicht weiterreichen (vom Benutzer eingetragenes Ziel).
  await res.body?.cancel().catch(() => undefined);
  if (res.ok) return res;
  if (res.status === 401) throw new AuthError(`${action}: Anmeldung fehlgeschlagen`);
  if (res.status === 404) throw new NotFoundError('Objekt');
  if (res.status === 412) throw new AppError(409, 'conflict', `${action}: Das Objekt wurde zwischenzeitlich geändert – bitte neu laden`);
  throw new HttpError(res.status, `${action} fehlgeschlagen (${res.status}${res.statusText ? ` ${res.statusText.slice(0, 80)}` : ''})`);
}

/** URL ohne Fragment/Query, Pfad dekodiert (Server kodieren Sonderzeichen unterschiedlich) */
function normPath(u: URL): string {
  let p = u.pathname;
  try {
    p = decodeURIComponent(p);
  } catch {
    /* unverändert */
  }
  return p;
}

/** Genau ein abschließender Schrägstrich. Ohne Regex: /\/*$/ ist bei vielen „/“ mitten im Pfad quadratisch */
function withTrailingSlash(p: string): string {
  let end = p.length;
  while (end > 0 && p[end - 1] === '/') end--;
  return `${p.slice(0, end)}/`;
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export class DavSession {
  private clients: Partial<Record<'caldav' | 'carddav', Promise<DAVClient>>> = {};

  constructor(private creds: () => DavCredentials) {}

  private async create(type: 'caldav' | 'carddav'): Promise<DAVClient> {
    const c = this.creds();
    const client = new DAVClient({
      serverUrl: c.serverUrl,
      credentials: { username: c.username, password: c.password },
      authMethod: 'Basic',
      defaultAccountType: type,
      // SSRF-Schutz: jede Anfrage (inkl. Discovery und Weiterleitungen) nur an erlaubte Ziele
      // Antworten sind XML (Kalender/Adressbücher, komplett geparst) → DAV_MAX_BYTES je Antwort statt der
      // Download-Grenzen (Sammlungen in Teilen, siehe fetchObjectsChunked); Frist 60 s (inkl. Lesen) – sonst gälte
      // für mehr als 5 MB die lange Download-Frist von safeFetch
      fetch: (async (input: string | URL | Request, init?: SafeFetchInit) => {
        const res = await safeFetch(input, { ...init, maxBytes: DAV_MAX_BYTES, deadlineMs: 60_000 });
        // Discovery (/.well-known/…) wertet nur Status und Location aus, liest den Rumpf aber nie → sofort verwerfen,
        // sonst bleibt je Abruf ein Leseplatz von safeFetch (je Benutzer nur 2) bis zum Fristende belegt
        if (res.body && new URL(res.url).pathname.startsWith('/.well-known/')) {
          await res.body.cancel().catch(() => undefined);
          const out = new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers });
          Object.defineProperty(out, 'url', { value: res.url });
          return out;
        }
        return res;
      }) as typeof globalThis.fetch,
    });
    try {
      await client.login();
    } catch (err) {
      throw mapDavError(err, type === 'caldav' ? 'CalDAV-Server' : 'CardDAV-Server');
    }
    if (!client.account?.homeUrl) {
      throw new AppError(502, 'dav_discovery', `${type === 'caldav' ? 'Kalender' : 'Adressbücher'} konnten auf dem Server nicht gefunden werden`);
    }
    return client;
  }

  private get(type: 'caldav' | 'carddav'): Promise<DAVClient> {
    let p = this.clients[type];
    if (!p) {
      p = this.create(type);
      this.clients[type] = p;
      p.catch(() => {
        if (this.clients[type] === p) delete this.clients[type];
      });
    }
    return p;
  }

  caldav(): Promise<DAVClient> {
    return this.get('caldav');
  }

  carddav(): Promise<DAVClient> {
    return this.get('carddav');
  }

  /**
   * Prüft eine Collection-ID (= URL) aus einer Anfrage: Sie muss auf derselben Origin liegen wie die
   * Server-URL des Kontos bzw. die bei der Discovery ermittelten Adressen (Root/Home). Sonst 400 –
   * verhindert, dass Zugangsdaten an beliebige Adressen gesendet werden.
   */
  async assertCollection(type: 'caldav' | 'carddav', url: string): Promise<string> {
    const u = parseUrl(url);
    if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) throw new BadRequestError('Ungültige Kalender-/Adressbuch-ID');
    const origins = new Set<string>();
    const add = (v: string | undefined) => {
      const p = v ? parseUrl(v) : null;
      if (p) origins.add(p.origin);
    };
    add(this.creds().serverUrl);
    if (!origins.has(u.origin)) {
      const client = await this.get(type);
      add(client.serverUrl);
      add(client.account?.serverUrl);
      add(client.account?.rootUrl);
      add(client.account?.principalUrl);
      add(client.account?.homeUrl);
    }
    if (!origins.has(u.origin)) throw new BadRequestError('Die Kalender-/Adressbuch-ID gehört nicht zu diesem Konto');
    return u.href;
  }

  /**
   * Prüft eine Objekt-ID (Termin/Aufgabe/Kontakt = URL): gleiche Origin und unterhalb der Collection.
   * Liefert die normalisierte URL.
   */
  async assertObject(type: 'caldav' | 'carddav', collection: string, url: string): Promise<string> {
    const col = new URL(await this.assertCollection(type, collection));
    const u = parseUrl(url);
    if (!u || u.origin !== col.origin) throw new BadRequestError('Die Objekt-ID gehört nicht zu diesem Konto');
    const base = withTrailingSlash(normPath(col));
    const path = normPath(u);
    if (!path.startsWith(base) || path.length <= base.length || /(^|\/)\.\.?(\/|$)/.test(path.slice(base.length))) {
      throw new BadRequestError('Die Objekt-ID liegt nicht in der angegebenen Sammlung');
    }
    return u.href;
  }

  /** Bei Auth-Fehlern Sitzung verwerfen, damit neue Zugangsdaten greifen */
  reset() {
    this.clients = {};
  }

  basicAuthHeader(): string {
    const c = this.creds();
    return `Basic ${Buffer.from(`${c.username}:${c.password}`).toString('base64')}`;
  }
}
