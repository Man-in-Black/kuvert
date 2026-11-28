import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

function env(name: string, fallback = ''): string {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

function list(name: string): string[] {
  return env(name)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Version aus server/package.json – gebündelt liegt der Code in server/dist/,
 * im Dev-Betrieb (tsx) in server/src/; in beiden Fällen ist sie eine Ebene höher.
 */
function appVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
    return pkg.version || 'unbekannt';
  } catch {
    return 'unbekannt';
  }
}

const dataDir = path.resolve(env('DATA_DIR', './data'));
fs.mkdirSync(dataDir, { recursive: true });

/** Liest ein persistentes Secret aus der Umgebung oder erzeugt es einmalig im Datenverzeichnis. */
function persistentSecret(envName: string, file: string, gen: () => string): string {
  const fromEnv = env(envName);
  if (fromEnv) return fromEnv;
  const p = path.join(dataDir, file);
  if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim();
  const value = gen();
  fs.writeFileSync(p, value, { mode: 0o600 });
  return value;
}

/* ───────────── Dienste: .env-Vorgaben + Laufzeit-Überschreibungen aus dem Admin-Bereich ───────────── */

export interface ServiceConfig {
  microsoft: { clientId: string; clientSecret: string; tenant: string };
  google: {
    clientId: string;
    clientSecret: string;
    /** API-Schlüssel für die Ortssuche (Places API New) im Termin-Dialog */
    placesApiKey: string;
  };
  ai: { enabled: boolean; backend: 'ollama' | 'openai'; baseUrl: string; apiKey: string; model: string; temperature: number };
  search: {
    enabled: boolean;
    /** Meilisearch-URL, z. B. http://meilisearch:7700 (leer = kein Index, Live-Suche beim Anbieter) */
    url: string;
    apiKey: string;
    /** Nachrichtentext indizieren (sonst nur Betreff, Absender, Empfänger, Vorschau, Anhangnamen) */
    indexBodies: boolean;
    /** Nur Nachrichten der letzten n Tage (0 = alle) */
    maxAgeDays: number;
    /** Papierkorb und Spam mit indizieren */
    includeTrash: boolean;
    /** Abgleich-Intervall für neue Nachrichten in Minuten */
    syncIntervalMin: number;
  };
  /** Ortssuche im Termin-Dialog ohne Google-Schlüssel: OpenStreetMap über einen Photon-Server */
  places: {
    osmEnabled: boolean;
    /** Photon-Instanz, Standard ist der öffentliche Server von komoot (fair use) */
    photonUrl: string;
  };
  /** Anmeldung über einen OpenID-Connect-Anbieter (Authentik, Keycloak, Entra ID, …) */
  sso: {
    enabled: boolean;
    /** Issuer-URL, z. B. https://auth.firma.de/application/o/kuvert/ */
    issuer: string;
    clientId: string;
    clientSecret: string;
    /** Angefragte Scopes (Leerzeichen-getrennt) */
    scopes: string;
    buttonLabel: string;
    /** false = Passwort-Anmeldung nur noch für Administratoren (Notzugang) */
    passwordLogin: boolean;
    /** Unbekannte Benutzer beim ersten SSO-Login automatisch anlegen */
    autoCreate: boolean;
    /** Nur Mitglieder dieser Gruppe (Claim "groups") dürfen sich anmelden – leer = alle */
    allowedGroup: string;
    /** Mitglieder dieser Gruppe werden Administratoren, alle anderen nicht – leer = Admin-Rechte nicht abgleichen */
    adminGroup: string;
    /** Beim Abmelden auch die Sitzung beim Anbieter beenden (end_session_endpoint) */
    logoutAtProvider: boolean;
  };
}

export type ServiceOverrides = { [K in keyof ServiceConfig]?: Partial<ServiceConfig[K]> };

const envDefaults: ServiceConfig = {
  microsoft: {
    clientId: env('MS_CLIENT_ID'),
    clientSecret: env('MS_CLIENT_SECRET'),
    tenant: env('MS_TENANT', 'common'),
  },
  google: {
    clientId: env('GOOGLE_CLIENT_ID'),
    clientSecret: env('GOOGLE_CLIENT_SECRET'),
    placesApiKey: env('GOOGLE_PLACES_API_KEY'),
  },
  ai: {
    enabled: env('AI_ENABLED', env('OLLAMA_ENABLED', 'true')) !== 'false',
    backend: env('AI_BACKEND', 'ollama') as 'ollama' | 'openai',
    baseUrl: env('AI_BASE_URL', env('OLLAMA_URL', 'http://ollama:11434')).replace(/(?<!\/)\/+$/, ''),
    apiKey: env('AI_API_KEY'),
    model: env('AI_MODEL', env('OLLAMA_MODEL', 'llama3.1:8b')),
    temperature: Number(env('AI_TEMPERATURE', '0.4')),
  },
  search: {
    enabled: env('SEARCH_ENABLED', 'true') !== 'false',
    url: env('MEILI_URL').replace(/(?<!\/)\/+$/, ''),
    apiKey: env('MEILI_MASTER_KEY', env('MEILI_API_KEY')),
    indexBodies: env('SEARCH_INDEX_BODIES', 'true') !== 'false',
    maxAgeDays: Number(env('SEARCH_MAX_AGE_DAYS', '0')),
    includeTrash: env('SEARCH_INCLUDE_TRASH', 'false') === 'true',
    syncIntervalMin: Number(env('SEARCH_SYNC_INTERVAL', '5')),
  },
  places: {
    osmEnabled: env('PLACES_OSM_ENABLED', 'true') !== 'false',
    photonUrl: env('PHOTON_URL', 'https://photon.komoot.io').replace(/(?<!\/)\/+$/, ''),
  },
  sso: {
    enabled: env('OIDC_ENABLED', 'false') === 'true',
    issuer: env('OIDC_ISSUER'),
    clientId: env('OIDC_CLIENT_ID'),
    clientSecret: env('OIDC_CLIENT_SECRET'),
    scopes: env('OIDC_SCOPES', 'openid email profile'),
    buttonLabel: env('OIDC_BUTTON_LABEL', 'Mit SSO anmelden'),
    passwordLogin: env('OIDC_PASSWORD_LOGIN', 'true') !== 'false',
    autoCreate: env('OIDC_AUTO_CREATE', 'true') !== 'false',
    allowedGroup: env('OIDC_ALLOWED_GROUP'),
    adminGroup: env('OIDC_ADMIN_GROUP'),
    logoutAtProvider: env('OIDC_LOGOUT_AT_PROVIDER', 'false') === 'true',
  },
};

let overrides: ServiceOverrides = {};

/** Wird von core/system-settings.ts gesetzt (Start + jede Änderung im Admin-Bereich). */
export function setServiceOverrides(o: ServiceOverrides) {
  overrides = o;
}

function merged<K extends keyof ServiceConfig>(key: K): ServiceConfig[K] {
  const result = { ...envDefaults[key] } as Record<string, unknown>;
  for (const [k, v] of Object.entries(overrides[key] ?? {})) {
    if (v !== undefined && v !== null && v !== '') result[k] = v;
  }
  return result as ServiceConfig[K];
}

const publicUrl = env('PUBLIC_URL', `http://localhost:${env('PORT', '8080')}`).replace(/(?<!\/)\/+$/, '');

/**
 * TRUST_PROXY: welchen vorgeschalteten Proxys X-Forwarded-For/-Proto geglaubt wird.
 * Leer (Standard) = nur Loopback (127.0.0.0/8, ::1) – nginx/Caddy auf demselben Host ohne Docker.
 * Bewusst NICHT pauschal private Netze: Clients im Büro-LAN (10/8, 192.168/16 …) könnten ihre IP sonst per
 * X-Forwarded-For fälschen (Rate-Limits, Anmeldesperren, Audit-Log), und bei Docker kommt jede Verbindung über
 * docker-proxy vom Gateway des Docker-Netzes (z. B. 172.18.0.1) – auch die direkten aus dem Internet (IPv6).
 * Proxy auf dem Host vor Docker → TRUST_PROXY=<Gateway-IP> bzw. 172.16.0.0/12 und den Port nur lokal veröffentlichen.
 * false = keinem, true = jedem, Zahl = Anzahl Proxy-Hops, sonst kommagetrennte IPs/CIDR-Netze
 * (Kürzel loopback, linklocal, uniquelocal wie bei proxy-addr).
 */
function trustProxy(): boolean | string[] | ((addr: string, hop: number) => boolean) {
  const v = env('TRUST_PROXY').trim();
  if (!v) return ['loopback'];
  if (v.toLowerCase() === 'false') return false;
  if (v.toLowerCase() === 'true') return true;
  if (/^\d+$/.test(v)) {
    // Die ersten n Hops (vom Server aus gesehen) sind Proxys – wie Fastifys trustProxy: <Zahl>
    const hops = Number(v);
    return (_addr, hop) => hop < hops;
  }
  return v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export const config = {
  appName: env('APP_NAME', 'Kuvert'),
  version: appVersion(),
  port: Number(env('PORT', '8080')),
  host: env('HOST', '0.0.0.0'),
  publicUrl,
  secureCookies: publicUrl.startsWith('https://'),
  /** Vertrauenswürdige Reverse Proxys (bestimmt req.ip für Rate-Limits, Sitzungen und Audit-Log) */
  trustProxy: trustProxy(),
  dataDir,
  appSecret: persistentSecret('APP_SECRET', 'app-secret.key', () => crypto.randomBytes(48).toString('base64url')),
  logLevel: env('LOG_LEVEL', 'info'),
  /** Statische Dateien des Web-Clients (Produktion) */
  webDist: path.resolve(env('WEB_DIST', path.join(process.cwd(), '../web/dist'))),
  allowRegistration: env('ALLOW_REGISTRATION', 'false') === 'true',
  /** Standard für die Richtlinie „interne Ziele“ (kommagetrennt: Hosts, IPs, CIDR-Netze) */
  internalTargets: env('INTERNAL_TARGETS')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean),
  sessionDays: Number(env('SESSION_DAYS', '30')),
  /** Nur diese Module laden (leer = alle) */
  enabledModules: list('KUVERT_MODULES'),
  /** Diese Module nicht laden */
  disabledModules: list('KUVERT_DISABLED_MODULES'),
  pollIntervalSec: Number(env('POLL_INTERVAL', '60')),
  /** Gmail-Quota je Nutzer und Minute (Google-Standard 15.000; Instanzen mit gleichem OAuth-Projekt teilen sie) */
  gmailQuotaPerMin: Math.max(500, Number(env('GMAIL_QUOTA_PER_MIN', '15000')) || 15000),
  uploadMaxMb: Number(env('UPLOAD_MAX_MB', '35')),

  /** Microsoft 365 – .env-Vorgabe, im Admin-Bereich überschreibbar */
  get microsoft(): ServiceConfig['microsoft'] {
    return merged('microsoft');
  },
  /** Google – .env-Vorgabe, im Admin-Bereich überschreibbar */
  get google(): ServiceConfig['google'] {
    return merged('google');
  },
  /** KI-Backend: "ollama" (Standard) oder "openai" (OpenAI-kompatibel: LM Studio, vLLM, LocalAI …) */
  get ai(): ServiceConfig['ai'] {
    return merged('ai');
  },
  /** Volltext-Suchindex (Meilisearch) – .env-Vorgabe, im Admin-Bereich überschreibbar */
  get search(): ServiceConfig['search'] {
    return merged('search');
  },
  /** Ortssuche über OpenStreetMap (Photon) – .env-Vorgabe, im Admin-Bereich überschreibbar */
  get places(): ServiceConfig['places'] {
    return merged('places');
  },
  /** Anmeldung per SSO (OIDC) – .env-Vorgabe, im Admin-Bereich überschreibbar */
  get sso(): ServiceConfig['sso'] {
    return merged('sso');
  },
  /** Ursprüngliche Werte aus der Umgebung (.env), ohne Admin-Überschreibungen */
  envDefaults,
  vapid: {
    subject: env('VAPID_SUBJECT', 'mailto:admin@localhost'),
    publicKey: env('VAPID_PUBLIC_KEY'),
    privateKey: env('VAPID_PRIVATE_KEY'),
  },
  smime: {
    opensslBin: env('OPENSSL_BIN', 'openssl'),
    caFile: env('SMIME_CA_FILE', '/etc/ssl/certs/ca-certificates.crt'),
    /**
     * Mozilla-Wurzeln mit E-Mail-Vertrauensbit (server/assets/) – das Systembundle enthält nur
     * TLS-Wurzeln, reine S/MIME-CAs (Sectigo, HARICA, D-Trust SBR, …) fehlen dort.
     * Liegt wie package.json eine Ebene über src/ bzw. dist/.
     */
    emailRootsFile: env('SMIME_ROOTS_FILE', fileURLToPath(new URL('../assets/smime-roots.pem', import.meta.url))),
    /** Zusätzliche vertrauenswürdige CAs, z. B. eine firmeninterne Zertifizierungsstelle (PEM) */
    extraCaFile: env('SMIME_EXTRA_CA_FILE', ''),
  },
  /** Redirect-URI für alle OAuth-Provider */
  get oauthRedirectUri() {
    return `${publicUrl}/api/oauth/callback`;
  },
  /** Redirect-URI für die Anmeldung per SSO (OIDC) */
  get ssoRedirectUri() {
    return `${publicUrl}/api/auth/sso/callback`;
  },
};

export type AppConfig = typeof config;
