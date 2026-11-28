/** Fehler, der mit HTTP-Status und maschinenlesbarem Code an den Client geht. */
export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

/** Zugangsdaten ungültig/abgelaufen – Konto muss neu verbunden werden. */
export class AuthError extends AppError {
  constructor(message = 'Anmeldung beim Anbieter fehlgeschlagen – bitte Konto neu verbinden', details?: unknown) {
    super(401, 'provider_auth', message, details);
    this.name = 'AuthError';
  }
}

export class NotSupportedError extends AppError {
  constructor(what: string) {
    super(501, 'not_supported', `Nicht unterstützt: ${what}`);
    this.name = 'NotSupportedError';
  }
}

export class NotFoundError extends AppError {
  constructor(what = 'Ressource') {
    super(404, 'not_found', `${what} nicht gefunden`);
    this.name = 'NotFoundError';
  }
}

export class BadRequestError extends AppError {
  constructor(message: string, details?: unknown) {
    super(400, 'bad_request', message, details);
    this.name = 'BadRequestError';
  }
}

/** Fehler eines entfernten HTTP-APIs (Graph, Google, WebDAV …). */
export class HttpError extends AppError {
  constructor(
    status: number,
    message: string,
    public body?: unknown,
  ) {
    super(status >= 500 ? 502 : status, 'upstream_error', message, body);
    this.name = 'HttpError';
  }
}

/** Typische Wurzeln absoluter Dateipfade auf dem Server (Container, Linux) */
const FS_PATH = /(?<![\w.:/-])\/(?:app|home|usr|var|opt|srv|tmp|root|etc|data|mnt|run|proc|lib|snap|workspace|node_modules)(?:\/[^\s'"():,;]*)?/g;
/** Private, Loopback- und Link-Local-IPv4-Adressen (optional mit Port) */
const PRIVATE_V4 = /\b(?:10\.\d{1,3}|127\.\d{1,3}|192\.168|169\.254|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?::\d{1,5})?\b/g;
/** Loopback-, ULA- und Link-Local-IPv6-Adressen (optional in eckigen Klammern mit Port) */
const PRIVATE_V6 = /(?<![\w:])\[?(?:::1|f[cd][0-9a-f]{2}(?::[0-9a-f]{0,4}){2,7}|fe80(?::[0-9a-f]{0,4}){2,7}(?:%\w+)?)\]?(?::\d{1,5})?(?![\w:])/gi;

/**
 * Fehlertext für den Client bei Server-/Upstream-Fehlern (5xx) und fremden 4xx-Fehlern: Bewusst gesetzte Texte
 * („Microsoft Graph: …“, „IMAP-Server … nicht gefunden“) bleiben lesbar, weitergereichte Interna werden entfernt –
 * Stacktraces, absolute Dateipfade, interne IP-Adressen, Datenbankmeldungen. Die vollständige Meldung steht im Log.
 */
export function publicErrorMessage(message: string | undefined): string {
  let m = String(message ?? '');
  // Stacktrace (ab der ersten „at …“-Zeile) abschneiden, restliche Zeilenumbrüche zusammenfassen
  m = m.split(/\r?\n\s*at\s/)[0]!.replace(/\s+/g, ' ').trim();
  if (!m || /\bSQLITE_|\bsqlite\b|\bSqliteError\b/i.test(m)) return 'Interner Fehler';
  m = m.replace(FS_PATH, '[…]').replace(PRIVATE_V4, '[interne Adresse]').replace(PRIVATE_V6, '[interne Adresse]');
  return m.length > 500 ? `${m.slice(0, 500)}…` : m;
}
