import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { audit } from './core/audit.js';
import { apiTokens } from './core/tokens.js';
import { fetchOwner } from './core/safe-fetch.js';
import { webhooks } from './core/webhooks.js';
import { systemSettings } from './core/system-settings.js';
import { adminRoutes } from './routes/admin.js';
import { configTransferRoutes } from './routes/config.js';
import { profileRoutes } from './routes/profile.js';
import { config } from './config.js';
import { AccountService } from './core/accounts.js';
import { getDb, kv, registerMigration, runMigrations } from './core/db.js';
import { AppError, AuthError, HttpError, publicErrorMessage } from './core/errors.js';
import { EventBus } from './core/events.js';
import { byNet } from './core/ip.js';
import { Hooks } from './core/hooks.js';
import { MailService } from './core/mail-service.js';
import type { ModuleContext } from './core/module.js';
import { envAllows, moduleAvailable, moduleSettings } from './core/module-settings.js';
import { Registry } from './core/registry.js';
import { uploads } from './core/uploads.js';
import { sessions } from './core/users.js';
import { allModules } from './modules/index.js';
import { meetConfig } from './modules/meet/config.js';
import { accountRoutes } from './routes/accounts.js';
import { authRoutes } from './routes/auth.js';
import { eventRoutes } from './routes/events.js';
import { mailRoutes } from './routes/mail.js';
import { pimRoutes } from './routes/pim.js';
import { settingsRoutes } from './routes/settings.js';

/**
 * Geheimnisse in URLs fürs Request-Log schwärzen: Einladungs-Tokens im Pfad (Chat-Beitritt, Anruf-Links,
 * Beitrittsseiten /join/<token> und /invite/<token> der Web-Oberfläche) und Query-Parameter wie
 * secret/token/code/state (Gast-Wartebereich, OAuth/SSO-Rückleitung).
 */
export function redactUrl(url: string): string {
  const q = url.indexOf('?');
  let pathPart = q === -1 ? url : url.slice(0, q);
  pathPart = pathPart.replace(/^(\/api\/(?:chat\/join|meet\/links)\/)[^/?#]+/i, '$1***');
  pathPart = pathPart.replace(/^(\/(?:join|invite)\/)[^/?#]+/i, '$1***');
  if (q === -1) return pathPart;
  const query = url
    .slice(q + 1)
    .replace(/(^|&)((?:secret|token|code|state|access_token|id_token)=)[^&]*/gi, '$1$2***');
  return `${pathPart}?${query}`;
}

/** Origin (Schema + Host + Port) einer URL, für CSP-Quellen; ungültig → null */
function cspOrigin(url: string): string | null {
  try {
    const u = new URL(url);
    if (!/^(https?|wss?):$/.test(u.protocol)) return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/**
 * Ziele für fetch/WebSocket der Web-Oberfläche (connect-src), pro Anfrage gebaut – die LiveKit-Adresse lässt sich
 * im Admin-Bereich ändern. Bewusst KEIN pauschales https:/wss:, damit eingeschleustes Skript keine Daten an
 * beliebige Server schicken kann. Der Client spricht sonst nur mit Kuvert selbst (API, SSE /api/events,
 * MediaPipe-Modelle unter /mediapipe, Excalidraw unter /excalidraw); GIFs (Giphy/Tenor) und Avatare verbundener
 * Dienste laufen über den Server bzw. als <img> (img-src).
 * - 'self' + ws(s)://<PUBLIC_URL>: LiveKit über den Kuvert-Proxy (ältere Safari-Versionen zählen ws: nicht zu 'self').
 * - LIVEKIT_PUBLIC_URL (Admin → Anrufe): eigene LiveKit-Adresse, als ws(s):// und http(s):// (der Client prüft
 *   Verbindungsfehler per HTTP unter /rtc/validate).
 * - https://esm.sh: Excalidraw lädt die CJK-Schrift (Xiaolai) für den SVG-/PNG-Export per fetch.
 */
function connectSources(): string {
  const src = new Set(["'self'"]);
  const add = (url: string) => {
    const o = cspOrigin(url);
    if (!o) return;
    src.add(o.replace(/^http(s?):/, 'ws$1:'));
    src.add(o.replace(/^ws(s?):/, 'http$1:'));
  };
  add(config.publicUrl);
  try {
    const pub = meetConfig.get().publicUrl;
    if (pub) add(pub);
  } catch {
    /* Anruf-Modul nicht eingerichtet */
  }
  src.add('https://esm.sh');
  return [...src].join(' ');
}

/**
 * Content-Security-Policy der Web-Oberfläche (index.html und alle übrigen HTML-Antworten ohne eigene CSP):
 * - script-src 'self' + 'wasm-unsafe-eval': nur gebündelte Skripte (index.html hat kein Inline-Skript);
 *   WebAssembly für MediaPipe (Hintergrund-Effekte im Anruf) und Excalidraw. Kein 'unsafe-eval'.
 * - style-src 'unsafe-inline': React-style-Attribute, Excalidraw und die Mail-Anzeige (srcdoc-iframes erben diese CSP).
 * - img-src/media-src mit https:/http:/data:/blob:: vom Benutzer erlaubte externe Bilder in Mails (srcdoc erbt die CSP),
 *   Avatare verbundener Chat-Dienste, Vorschauen und Sprachnachrichten als blob:.
 * - font-src https://esm.sh: Excalidraw lädt nur die CJK-Schrift (Xiaolai) noch vom CDN, alles andere liegt lokal.
 * - connect-src: siehe connectSources() – nur Kuvert selbst, LiveKit und esm.sh.
 * - worker-src blob:/data:: Bild-Verkleinerung (pica) und Hintergrund-Effekte starten Worker aus blob:-URLs; pica prüft
 *   seine Fähigkeiten (createImageBitmap/OffscreenCanvas im Worker) zusätzlich mit einem Worker aus einer data:-URL
 *   (`new Worker("data:text/javascript;base64,…")` in pica bzw. image-blob-reduce). Ohne data: schlüge diese Prüfung
 *   fehl (CSP-Verstoß in der Konsole, pica fiele auf den langsameren Weg zurück). data:-Worker laufen mit undurchsichtigem
 *   Ursprung (kein Zugriff auf Cookies/Speicher der Seite) und setzen ohnehin bereits ausgeführtes Skript voraus.
 * - frame-src 'self' blob:: Mail-Anzeige (srcdoc-iframes erben die CSP und brauchen keine Quelle), Signatur-/
 *   Nachrichtenvorschau, blob:-Vorschauen. Kein https:/data: – Excalidraw-Einbettungen fremder Seiten sind abgeschaltet.
 * - object-src 'self' blob:: PDF-Vorschau per <object> (Anhänge, Paperless).
 */
function spaCsp(): string {
  return [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https: http:",
    "media-src 'self' data: blob: https:",
    "font-src 'self' data: https://esm.sh",
    `connect-src ${connectSources()}`,
    "worker-src 'self' blob: data:",
    "frame-src 'self' blob:",
    "object-src 'self' blob:",
    "manifest-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; ');
}

/**
 * CSP der API-Dokumentation (Swagger UI unter /api/docs): nur eigene Skripte (die Seite hat kein Inline-Skript),
 * Inline-Styles braucht die Oberfläche (React-style-Attribute), Bilder als data:. „Try it out“ ruft nur die eigene API auf.
 */
const DOCS_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "script-src-attr 'none'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

/** Körper-Limit öffentlicher Routen (Anmeldung, Registrierung, Gast-Beitritt …) */
const PUBLIC_BODY_LIMIT = 64 * 1024;

/**
 * Standard-Körper-Limit für angemeldete JSON-Anfragen. Fast alle Routen kommen mit wenigen KB aus; die größten
 * regulären Bodies sind Signaturen/Vorlagen (500 000 Zeichen) und KI-Aufträge (2 × 100 000 Zeichen).
 * Dateien laufen als multipart/form-data mit eigenem Limit (@fastify/multipart: UPLOAD_MAX_MB je Datei) – dafür gilt
 * bodyLimit nicht.
 */
const DEFAULT_BODY_LIMIT = 2 * 1024 * 1024;

/**
 * Routen, die regulär große JSON-Bodies bekommen, behalten das frühere Limit (UPLOAD_MAX_MB + 15 MB):
 * - Mail senden/Entwurf speichern: HTML mit eingefügten Bildern (contentBase64, inline) kann sehr groß werden
 * - KI-Chat: bis zu 100 Nachrichten à 50 000 Zeichen bzw. gespeicherte Chats mit bis zu 500 Nachrichten
 * - Kontakte (Foto als data:-URL) und Termine (HTML-Beschreibung aus Outlook/Teams mit eingebetteten Bildern)
 * Schlüssel: Methode + Routenmuster inklusive Präfix (Modul-Routen unter /api/<modul>).
 */
const LARGE_BODY_LIMIT = (config.uploadMaxMb + 15) * 1024 * 1024;
const LARGE_BODY_ROUTES = new Set([
  'POST /api/mail/accounts/:accountId/send',
  'POST /api/mail/accounts/:accountId/drafts',
  'POST /api/ai/chat',
  'PUT /api/ai/chats/:id',
  'POST /api/contacts/accounts/:accountId',
  'PUT /api/contacts/accounts/:accountId',
  'POST /api/calendar/accounts/:accountId/events',
  'PATCH /api/calendar/accounts/:accountId/events',
]);

export async function buildServer(): Promise<{ app: FastifyInstance; ctx: ModuleContext }> {
  const pretty = process.env.NODE_ENV !== 'production' && process.stdout.isTTY;
  const app = Fastify({
    logger: {
      level: config.logLevel,
      transport: pretty ? { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } } : undefined,
      redact: ['req.headers.cookie', 'req.headers.authorization'],
      serializers: {
        // Wie Fastifys Standard, aber mit geschwärzten Tokens in der URL
        req: (req: { method: string; url: string; host?: string; ip?: string; socket?: { remotePort?: number } }) => ({
          method: req.method,
          url: redactUrl(req.url),
          host: req.host,
          remoteAddress: req.ip,
          remotePort: req.socket?.remotePort,
        }),
      },
    },
    bodyLimit: DEFAULT_BODY_LIMIT,
    // Standard: nur Proxys aus Loopback/privaten Netzen glauben (sonst ließe sich req.ip per X-Forwarded-For fälschen) – siehe TRUST_PROXY
    trustProxy: config.trustProxy,
    // Standard sind 100 Zeichen – IDs verbundener Dienste (z. B. Teams-1:1-Chats, Base64 kodiert) sind länger.
    // Längere Parameter würden sonst an keiner API-Route hängen bleiben und im SPA-Fallback landen.
    routerOptions: { maxParamLength: 2048 },
  });

  await app.register(cookie, { secret: config.appSecret });
  // Enge Grenzen auch für Textfelder: req.file() liest alle Felder vor der Datei in den Speicher (Standard wären
  // 1 MB je Feld × bis zu 1000 Teile ≈ 1 GB pro Anfrage). Kuvert schickt höchstens eine Handvoll kurzer Felder mit.
  await app.register(multipart, {
    limits: { fileSize: config.uploadMaxMb * 1024 * 1024, files: 10, fields: 20, fieldSize: 64 * 1024, parts: 30, headerPairs: 100 },
  });
  // Rate-Limits zählen je Client-Netz (IPv6 je /64, siehe core/ip.ts) – gilt für alle Routen mit eigenem rateLimit
  await app.register(rateLimit, { global: false, keyGenerator: byNet });
  // Öffentliche Routen (ohne Anmeldung erreichbar) bekommen ein kleines Körper-Limit, die Routen aus LARGE_BODY_ROUTES
  // ein großes; alle übrigen das Standard-Limit oben. Routen mit eigenem bodyLimit behalten es. Gilt auch für Modul-Routen.
  app.addHook('onRoute', (route) => {
    if (route.bodyLimit !== undefined) return;
    if (route.config?.public) {
      route.bodyLimit = PUBLIC_BODY_LIMIT;
      return;
    }
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (methods.some((m) => LARGE_BODY_ROUTES.has(`${m} ${route.url}`))) route.bodyLimit = LARGE_BODY_LIMIT;
  });

  /* ───────────── Module laden ───────────── */
  const registry = new Registry();
  const candidates = allModules.filter((mod) => {
    if (!envAllows(mod)) app.log.info(`Modul per Umgebungsvariable deaktiviert: ${mod.id}`);
    else if (!moduleAvailable(mod)) app.log.info(`Modul nicht verfügbar: ${mod.id}`);
    else return true;
    return false;
  });
  // Migrationen auch für im Admin-Bereich abgeschaltete Module: deren Tabellen bleiben so erhalten,
  // und die Abschaltliste liegt selbst in der Datenbank (erst nach runMigrations lesbar).
  for (const mod of candidates) for (const m of mod.migrations ?? []) registerMigration(m.id, m.sql);
  runMigrations();
  const adminDisabled = new Set(moduleSettings.disabled());
  for (const mod of candidates) {
    if (adminDisabled.has(mod.id)) {
      app.log.info(`Modul im Admin-Bereich deaktiviert: ${mod.id}`);
      continue;
    }
    registry.add(mod);
  }
  // Im Admin-Bereich gepflegte Dienst-Einstellungen (überschreiben .env)
  systemSettings.init();

  const bus = new EventBus();
  const hooks = new Hooks();
  const accounts = new AccountService(registry, bus, app.log);
  const mail = new MailService(accounts, hooks, bus, app.log);
  const ctx: ModuleContext = { config, db: getDb(), kv, log: app.log, bus, hooks, accounts, mail, registry };

  /* ───────────── API-Dokumentation (OpenAPI 3 / Swagger UI unter /api/docs) ───────────── */
  await app.register(swagger, {
    openapi: {
      info: {
        title: `${config.appName} API`,
        version: config.version,
        description:
          'REST-API von Kuvert. Authentifizierung per persönlichem API-Token (Profil → API & Webhooks): ' +
          '`Authorization: Bearer kvt_…`. Scopes: read (GET), write (ändernde Aufrufe), admin (/api/admin).',
      },
      servers: [{ url: config.publicUrl }],
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'kvt_…' } } },
      security: [{ bearerAuth: [] }],
    },
    transform: ({ schema, url, route }) => {
      const seg = url.split('/')[2] ?? 'app';
      const tag = { oauth: 'accounts', users: 'profile', health: 'app', uploads: 'mail', templates: 'settings', signatures: 'settings' }[seg] ?? seg;
      return { schema: { ...(schema ?? {}), tags: [tag] } as never, url, route } as never;
    },
  });
  // validatorUrl: null – kein Abruf des Prüf-Badges bei validator.swagger.io (die Spezifikation bliebe sonst nicht intern)
  await app.register(swaggerUi, {
    routePrefix: '/api/docs',
    uiConfig: { docExpansion: 'none', deepLinking: true, validatorUrl: null },
    staticCSP: DOCS_CSP,
  });

  /* ───────────── Authentifizierung, Scopes & CSRF ───────────── */
  const isPublicPath = (url: string) => url.startsWith('/api/docs');
  /**
   * Pfad der getroffenen Route (z. B. /api/chat/connections/:id) statt der rohen URL: Der Router dekodiert
   * %-Kodierung, `/api/chat/%63onnections` landet also bei /api/chat/connections – Pfadregeln müssen das Muster prüfen.
   */
  const routePath = (req: FastifyRequest) => req.routeOptions.url ?? req.url;
  /** Erlaubte Pfade, solange 2FA-Einrichtung bzw. Passwortänderung erzwungen wird */
  const restrictedAllow = (url: string) => /^\/api\/(app(\?|$)|auth\/|profile(\?|$)|events|users\/[^/]+\/avatar)/.test(url);
  /**
   * Gäste (per Einladung) dürfen nur Chat, Anrufe, Profil/Sicherheit und die nötigen Grundfunktionen nutzen –
   * kein Mail, Kalender, Kontakte, keine Konten, API-Tokens, Webhooks oder verbundenen Chat-Dienste.
   */
  const guestAllow = (url: string) =>
    /^\/api\/(app(\?|$)|auth\/|events|settings(\?|$)|uploads|users\/[^/]+\/avatar|notifications\/|profile(\?|$|\/(avatar|sessions|export))|chat\/(?!connections|categories|ext\/)|meet\/(?!meetings|admin|c\/[^/]+\/guest-link|lobby\/))/.test(url);
  // meet/lobby/…: Anklopfende zulassen/abweisen nur für Mitglieder (wartende Gäste nutzen die öffentlichen Lobby-Routen)
  const guestCheck = (req: FastifyRequest) => {
    if (req.user.isGuest && !guestAllow(routePath(req))) throw new AppError(403, 'guest_forbidden', 'Für Gäste nicht verfügbar');
  };

  /**
   * Einmal je Prozess warnen, wenn ein Reverse Proxy davorsitzt, dem Kuvert nicht vertraut: Dann ist req.ip die
   * Adresse des Proxys, und Rate-Limits/Anmeldesperren je IP treffen alle Benutzer gemeinsam.
   */
  let proxyWarned = config.trustProxy === false && /^false$/i.test(process.env.TRUST_PROXY ?? '');
  const notFound = (req: FastifyRequest) => ({ error: 'not_found', message: `Route ${req.method} ${req.url.split('?')[0]} nicht gefunden` });
  app.addHook('onRequest', async (req, reply) => {
    // Keine Route getroffen (auch außerhalb /api, /api/docs/<unbekannt>): sofort 404, BEVOR der Body gelesen wird –
    // sonst würde Fastify ihn bis zum bodyLimit einlesen und erst danach den Not-Found-Handler aufrufen
    // (unangemeldeter Speicher-/Bandbreitenverbrauch). Mit Body die Verbindung schließen statt den Rest zu lesen.
    if (req.is404) {
      if (req.headers['content-length'] !== undefined || req.headers['transfer-encoding'] !== undefined) reply.header('Connection', 'close');
      return reply.status(404).send(notFound(req));
    }
    if (!proxyWarned && req.headers['x-forwarded-for'] && (req.ips?.length ?? 1) <= 1) {
      proxyWarned = true;
      const addr = req.socket.remoteAddress ?? 'unbekannt';
      req.log.warn(
        `Reverse Proxy erkannt: X-Forwarded-For kommt von ${addr}, dem Kuvert nicht vertraut – alle Anfragen erscheinen mit dieser IP ` +
          `(Rate-Limits, Anmeldesperren, Audit-Log). TRUST_PROXY setzen, z. B. TRUST_PROXY=${addr.replace(/^::ffff:/, '')} ` +
          '(nginx/Caddy auf dem Host vor Docker: Gateway-Adresse des Docker-Netzes oder 172.16.0.0/12).',
      );
    }
    // Routenmuster statt roher URL – sonst ließe sich die Prüfung mit /%61pi/… komplett umgehen
    const route = routePath(req);
    if (!route.startsWith('/api/') || isPublicPath(route)) return;
    const authz = req.headers.authorization;
    const bearer = authz?.startsWith('Bearer ') ? authz.slice(7).trim() : undefined;

    if (bearer) {
      // API-Token: kein CSRF-Header nötig, dafür Scope-Prüfung
      const t = apiTokens.resolve(bearer);
      if (!t) throw new AppError(401, 'invalid_token', 'API-Token ungültig oder abgelaufen');
      const readOnly = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
      // Genau /api/admin bzw. darunter – nicht Modul-Präfixe, die nur mit „admin“ beginnen (Modul-Admin-Routen prüft requireAdmin)
      if (route === '/api/admin' || route.startsWith('/api/admin/')) {
        if (!t.scopes.includes('admin') || !t.user.isAdmin) throw new AppError(403, 'insufficient_scope', 'Token benötigt den Scope "admin"');
      } else if (!readOnly && !t.scopes.includes('write')) {
        throw new AppError(403, 'insufficient_scope', 'Token benötigt den Scope "write"');
      } else if (readOnly && !t.scopes.includes('read') && !t.scopes.includes('write')) {
        throw new AppError(403, 'insufficient_scope', 'Token benötigt den Scope "read"');
      }
      // Sicherheitsrelevante Selbstverwaltung nur über die Browser-Sitzung
      if (/^\/api\/(auth\/|profile\/(tokens|sessions))/.test(routePath(req))) throw new AppError(403, 'session_required', 'Nur mit Browser-Anmeldung möglich');
      // Erzwungene 2FA-Einrichtung bzw. Passwortänderung gilt auch für API-Tokens
      if (t.user.mustSetup2fa && !restrictedAllow(route)) {
        throw new AppError(403, 'two_factor_setup_required', 'Bitte zuerst die Zwei-Faktor-Authentifizierung einrichten');
      }
      if (t.user.mustChangePassword && !restrictedAllow(route)) {
        throw new AppError(403, 'password_change_required', 'Bitte zuerst ein neues Passwort festlegen');
      }
      req.user = t.user;
      req.auth = { type: 'token', tokenId: t.tokenId, scopes: t.scopes };
      guestCheck(req);
      return;
    }

    // csrfExempt: nur für Server-zu-Server-Aufrufe mit eigener Signaturprüfung (LiveKit-Webhook, Content-Type
    // application/webhook+json – den kann ein Browser nicht ohne CORS-Preflight senden)
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !req.routeOptions.config?.csrfExempt && req.headers['x-requested-with'] !== 'kuvert') {
      throw new AppError(403, 'csrf', 'Fehlender Sicherheits-Header (X-Requested-With)');
    }
    if (req.routeOptions.config?.public) return;
    const s = sessions.resolveWithId(req);
    if (!s) throw new AppError(401, 'unauthenticated', 'Nicht angemeldet');
    if (s.user.mustSetup2fa && !restrictedAllow(routePath(req))) {
      throw new AppError(403, 'two_factor_setup_required', 'Bitte zuerst die Zwei-Faktor-Authentifizierung einrichten');
    }
    if (s.user.mustChangePassword && !restrictedAllow(routePath(req))) {
      throw new AppError(403, 'password_change_required', 'Bitte zuerst ein neues Passwort festlegen');
    }
    req.user = s.user;
    req.auth = { type: 'session', sessionId: s.sessionId };
    guestCheck(req);
  });

  // Wer löst ausgehende Abrufe aus? → Grenze je Benutzer im SSRF-Schutz (safe-fetch). Als preHandler (nach dem
  // Body-Parsing), damit der Kontext bis in den Handler reicht; callback-Stil, damit run() die Kette umschließt.
  app.addHook('preHandler', (req, _reply, done) => {
    const uid = req.user?.id;
    if (uid) fetchOwner.run(uid, done);
    else done();
  });

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    if (err instanceof AppError) {
      // 503 = bewusst nicht verfügbar (z. B. Funktion deaktiviert) → kein Fehler im Log
      if (err.status >= 500 && err.status !== 503) {
        req.log.error({ err }, err.message);
        // Server-/Upstream-Fehler (500, 502 …): Text bewusst gesetzt, kann aber weitergereichte Meldungen enthalten
        // (Stack, Dateipfade, interne Adressen) → bereinigt; details (z. B. Antwortkörper des Upstream-APIs) nur ins Log
        return reply.status(err.status).send({ error: err.code, message: publicErrorMessage(err.message) });
      }
      // Fehler entfernter APIs (HttpError/AuthError, z. B. Upstream-4xx): details ist dort der komplette Antwortkörper
      // des Anbieters → nur ins Log, nie an den Client; Text bereinigt. Eigene details (z. B. Validierungsfehler) bleiben.
      if (err instanceof HttpError || err instanceof AuthError) {
        req.log.info({ err, details: err.details }, err.message);
        return reply.status(err.status).send({ error: err.code, message: publicErrorMessage(err.message) });
      }
      req.log.debug({ err }, err.message);
      return reply.status(err.status).send({ error: err.code, message: err.message, details: err.details });
    }
    const fe = err as FastifyError;
    if (fe.validation) return reply.status(400).send({ error: 'bad_request', message: fe.message });
    // 4xx anderer Herkunft (Fastify, Plugins, Bibliotheken mit statusCode) – Meldung ebenfalls bereinigen
    if (fe.statusCode && fe.statusCode < 500) return reply.status(fe.statusCode).send({ error: fe.code ?? 'error', message: publicErrorMessage(fe.message) });
    // Details (Stack, SQL, interne Adressen) nur ins Log, nie an den Client
    req.log.error({ err }, 'Unbehandelter Fehler');
    return reply.status(500).send({ error: 'internal', message: 'Interner Fehler' });
  });

  /* ───────────── Sicherheits-Header ───────────── */
  const hsts = config.publicUrl.startsWith('https://');
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (hsts) reply.header('Strict-Transport-Security', 'max-age=31536000');
    const type = String(reply.getHeader('content-type') ?? '');
    if (type.startsWith('text/html')) {
      reply.header('X-Frame-Options', 'SAMEORIGIN');
      // Eigene Browsing-Context-Gruppe: fremde Seiten, die Kuvert per window.open öffnen (oder von Kuvert geöffnet
      // werden), erhalten keine window.opener-Referenz. Eigene Popups (Verfassen-/Nachrichtenfenster, gleicher Ursprung)
      // behalten ihre Verbindung; OAuth/SSO laufen als volle Weiterleitung, nicht als Popup.
      if (!reply.hasHeader('cross-origin-opener-policy')) reply.header('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
      // Jede HTML-Antwort ohne eigene CSP (z. B. sendFile mit eigener Richtlinie) bekommt die der Web-Oberfläche –
      // sonst liefe eine HTML-Datei unter fremder Adresse (früher /index.html) ganz ohne Schutz. Swagger UI hat eine eigene.
      if (!reply.hasHeader('content-security-policy')) {
        const docs = routePath(req).startsWith('/api/docs');
        reply.header('Content-Security-Policy', docs ? DOCS_CSP : spaCsp());
      }
    }
    // API-Antworten (Postfächer, Kontakte …) nicht in Browser- oder Proxy-Caches ablegen
    if ((routePath(req).startsWith('/api/') || req.url.startsWith('/api/')) && !reply.hasHeader('cache-control')) reply.header('Cache-Control', 'no-store');
    return payload;
  });

  /* ───────────── Kern-Routen ───────────── */
  await authRoutes(app, ctx);
  await accountRoutes(app, ctx);
  await mailRoutes(app, ctx);
  await pimRoutes(app, ctx);
  await settingsRoutes(app, ctx);
  await eventRoutes(app, ctx);
  await profileRoutes(app, ctx);
  await adminRoutes(app, ctx);
  await configTransferRoutes(app, ctx);
  webhooks.install(bus, app.log);
  app.get('/api/health', { config: { public: true } }, async () => ({ ok: true, version: config.version }));

  /* ───────────── Modul-Routen & Initialisierung ───────────── */
  for (const mod of registry.modules) {
    if (mod.routes) await app.register(async (scoped) => mod.routes!(scoped, ctx), { prefix: `/api/${mod.id}` });
  }
  for (const mod of registry.modules) {
    try {
      await mod.init?.(ctx);
    } catch (err) {
      app.log.error({ err }, `Initialisierung von Modul ${mod.id} fehlgeschlagen`);
    }
  }

  /* ───────────── Web-Client (SPA) ───────────── */
  const indexHtml = path.join(config.webDist, 'index.html');
  if (fs.existsSync(indexHtml)) {
    // index.html nie als statische Datei ausliefern: nur über den SPA-Fallback unten (mit CSP); /index.html → /
    await app.register(fastifyStatic, { root: config.webDist, wildcard: false, index: false, maxAge: '1h', globIgnore: ['index.html'] });
    app.get('/index.html', { config: { public: true } }, async (_req, reply) => reply.redirect('/', 301));
    app.get('/*', { config: { public: true } }, async (req, reply) => {
      // Unbekannte API-Adressen nie mit der Web-Oberfläche beantworten (der Client erwartet JSON)
      if (req.url === '/api' || req.url.startsWith('/api/') || req.url.startsWith('/api?')) {
        return reply.status(404).send(notFound(req));
      }
      let rel: string;
      try {
        rel = decodeURIComponent((req.params as { '*': string })['*'] ?? '');
      } catch {
        return reply.status(400).send({ error: 'bad_request', message: 'Ungültige Adresse' });
      }
      const file = path.resolve(config.webDist, rel);
      // Nur Dateien innerhalb von webDist (path.relative statt startsWith: /web/dist-alt wäre sonst „drin“)
      const inside = path.relative(config.webDist, file);
      if (inside === 'index.html') return reply.redirect('/', 301);
      if (rel && inside && inside.split(path.sep)[0] !== '..' && !path.isAbsolute(inside) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        const immutable = inside.startsWith(`assets${path.sep}`);
        return reply.header('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache').sendFile(inside);
      }
      return reply
        .header('Cache-Control', 'no-cache')
        .header('Content-Security-Policy', spaCsp())
        .type('text/html')
        .send(fs.readFileSync(indexHtml));
    });
  } else {
    app.log.warn(`Web-Client nicht gefunden (${config.webDist}) – nur API aktiv`);
  }

  app.setNotFoundHandler((req, reply) => reply.status(404).send(notFound(req)));

  /* ───────────── Hintergrundaufgaben ───────────── */
  mail.startScheduler();
  const housekeeping = setInterval(() => {
    try {
      uploads.cleanup();
      sessions.cleanup();
      audit.prune(365);
    } catch (err) {
      app.log.warn({ err }, 'Aufräumen fehlgeschlagen');
    }
  }, 3600_000);
  housekeeping.unref();

  app.addHook('onClose', async () => {
    clearInterval(housekeeping);
    mail.stopScheduler();
    for (const mod of registry.modules) await mod.shutdown?.();
    for (const acc of accounts.listAllEnabled({ includeDisabledUsers: true })) await accounts.invalidate(acc.id);
    getDb().close();
  });

  return { app, ctx };
}
