/**
 * Anmeldung über einen OpenID-Connect-Anbieter (Authentik, Keycloak, Entra ID, Zitadel, …).
 *
 * Ablauf: /api/auth/sso/start → Anbieter → /api/auth/sso/callback → Kuvert-Sitzung.
 * Authorization Code + PKCE, `state` zusätzlich an ein signiertes Cookie gebunden (Login-CSRF),
 * `nonce` im ID-Token geprüft. Der Zwischenstand (state, nonce, PKCE-Verifier, Ablauf) liegt nur in diesem
 * signierten, httpOnly-Cookie – der Server hält dafür keinen Speicher (siehe startSso). Das ID-Token kommt direkt vom Token-Endpunkt (TLS + Client-Secret),
 * daher prüfen wir Issuer, Audience, Ablauf und Nonce, aber nicht die Signatur (OIDC Core 3.1.3.7).
 */
import type { SsoInfo } from '@kuvert/shared';
import { config } from '../config.js';
import { randomId } from './crypto.js';
import { AppError } from './errors.js';
import { createPkce, decodeJwtPayload, OAuthClient } from './oauth.js';
import { users, type UserRow } from './users.js';

export const SSO_COOKIE = 'kuvert_sso';

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
  end_session_endpoint?: string;
}

/** Fehler im SSO-Ablauf – `code` landet als ?sso_error=… auf der Login-Seite */
export class SsoError extends Error {
  constructor(
    /** link_denied: Verknüpfung per E-Mail abgelehnt (Gastkonto, selbst eingetragene Adresse) → Administration */
    public readonly code: 'state' | 'denied' | 'no_email' | 'not_allowed' | 'no_account' | 'disabled' | 'link_denied' | 'failed',
    message: string,
  ) {
    super(message);
  }
}

/** SSO ist eingeschaltet und vollständig eingerichtet */
export function ssoReady(): boolean {
  const s = config.sso;
  return s.enabled && !!s.issuer && !!s.clientId;
}

export function ssoInfo(): SsoInfo | null {
  if (!ssoReady()) return null;
  return { label: config.sso.buttonLabel || 'Mit SSO anmelden', passwordLogin: config.sso.passwordLogin };
}

/** Passwort-Anmeldung für diesen Benutzer erlaubt? (bei „nur SSO“ bleibt sie Administratoren als Notzugang) */
export function passwordLoginAllowed(row: Pick<UserRow, 'is_admin' | 'is_guest'> | null): boolean {
  if (!ssoReady() || config.sso.passwordLogin) return true;
  // Gäste haben kein Konto beim SSO-Anbieter
  return !!row?.is_admin || !!row?.is_guest;
}

/* ───────────── Discovery (1 h zwischengespeichert) ───────────── */

let discoveryCache: { issuer: string; at: number; doc: Discovery } | null = null;

async function discovery(): Promise<Discovery> {
  const issuer = config.sso.issuer;
  if (discoveryCache && discoveryCache.issuer === issuer && discoveryCache.at > Date.now() - 3_600_000) return discoveryCache.doc;
  const url = `${issuer.replace(/(?<!\/)\/+$/, '')}/.well-known/openid-configuration`;
  const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Discovery ${url} lieferte HTTP ${res.status}`);
  const doc = (await res.json()) as Discovery;
  if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.issuer) throw new Error(`Discovery ${url} ist unvollständig`);
  discoveryCache = { issuer, at: Date.now(), doc };
  return doc;
}

function client(d: Discovery): OAuthClient {
  const s = config.sso;
  return new OAuthClient({
    authorizeUrl: d.authorization_endpoint,
    tokenUrl: d.token_endpoint,
    clientId: s.clientId,
    clientSecret: s.clientSecret || undefined,
    scopes: (s.scopes || 'openid email profile').split(/\s+/).filter(Boolean),
  });
}

/** Prüft die Einstellungen gegen den Anbieter (Admin-Test) */
export async function testSso(): Promise<{ issuer: string; endSession: boolean; userinfo: boolean }> {
  discoveryCache = null;
  const d = await discovery();
  return { issuer: d.issuer, endSession: !!d.end_session_endpoint, userinfo: !!d.userinfo_endpoint };
}

/* ───────────── Ablauf ───────────── */

/** Gültigkeit einer begonnenen Anmeldung (wie maxAge des Cookies) */
export const SSO_PENDING_TTL_MS = 10 * 60_000;

/** Inhalt des signierten SSO-Cookies (kurze Schlüssel, damit das Cookie klein bleibt) */
interface PendingSso {
  /** state */
  s: string;
  /** nonce */
  n: string;
  /** PKCE-Verifier */
  v: string;
  /** Ablauf (ms seit Epoch) */
  e: number;
}

/**
 * Startet die Anmeldung: liefert die Adresse beim Anbieter und den Wert fürs (signierte, httpOnly) Cookie.
 *
 * Zustandslos statt serverseitiger Map: /api/auth/sso/start ist öffentlich – eine global begrenzte Map ließe sich mit
 * vielen gestarteten, nie beendeten Anmeldungen füllen, sodass die ältesten (laufende Anmeldungen echter Benutzer)
 * verdrängt würden. Im Cookie hat jeder Browser nur seinen eigenen Zustand. Die Signatur (HMAC mit dem
 * Cookie-Geheimnis) verhindert Fälschen; dass der Browser state/nonce/Verifier selbst sehen könnte, ist unkritisch
 * (es sind seine eigenen Werte, httpOnly hält sie von Skripten fern). Einmaligkeit sichert der Anbieter, der jeden
 * Authorization Code nur einmal einlöst; das Cookie wird nach dem Rücksprung gelöscht.
 */
export async function startSso(): Promise<{ url: string; cookie: string }> {
  const d = await discovery();
  const state = randomId(24);
  const nonce = randomId(24);
  const pkce = createPkce();
  const pendingSso: PendingSso = { s: state, n: nonce, v: pkce.verifier, e: Date.now() + SSO_PENDING_TTL_MS };
  const url = new URL(client(d).buildAuthorizeUrl({ state, redirectUri: config.ssoRedirectUri, codeChallenge: pkce.challenge }));
  url.searchParams.set('nonce', nonce);
  return { url: url.toString(), cookie: Buffer.from(JSON.stringify(pendingSso)).toString('base64url') };
}

/** Liest den Zwischenstand aus dem (bereits auf Signatur geprüften) Cookie-Wert */
function readPending(cookie: string | undefined): PendingSso | null {
  if (!cookie || cookie.length > 2048) return null;
  try {
    const p = JSON.parse(Buffer.from(cookie, 'base64url').toString('utf8')) as Partial<PendingSso>;
    if (typeof p.s !== 'string' || typeof p.n !== 'string' || typeof p.v !== 'string' || typeof p.e !== 'number') return null;
    return p as PendingSso;
  } catch {
    return null;
  }
}

export interface SsoIdentity {
  subject: string;
  email: string;
  name: string;
  groups: string[] | null;
  emailVerified: boolean | null;
}

/** Tauscht den Code ein und liefert die geprüfte Identität (cookie: Wert des signierten SSO-Cookies, Signatur geprüft) */
export async function finishSso(p: { code: string; state: string; cookie?: string }): Promise<SsoIdentity> {
  const pendingSso = readPending(p.cookie);
  if (!pendingSso || pendingSso.e < Date.now() || pendingSso.s !== p.state) {
    throw new SsoError('state', 'Anmeldung abgelaufen oder in einem anderen Browser begonnen');
  }
  const entry = { verifier: pendingSso.v, nonce: pendingSso.n };
  const d = await discovery();
  const tokens = await client(d).exchangeCode(p.code, config.ssoRedirectUri, entry.verifier);
  const id = decodeJwtPayload<Record<string, unknown>>(tokens.idToken);
  if (!id) throw new SsoError('failed', 'Der Anbieter hat kein ID-Token geliefert (Scope „openid“ fehlt?)');

  const aud = Array.isArray(id.aud) ? id.aud : [id.aud];
  if (id.iss !== d.issuer) throw new SsoError('failed', `ID-Token: falscher Issuer ${String(id.iss)}`);
  if (!aud.includes(config.sso.clientId)) throw new SsoError('failed', 'ID-Token: falsche Audience');
  if (typeof id.exp !== 'number' || id.exp * 1000 < Date.now() - 60_000) throw new SsoError('failed', 'ID-Token abgelaufen');
  if (id.nonce !== entry.nonce) throw new SsoError('failed', 'ID-Token: Nonce stimmt nicht');
  if (typeof id.sub !== 'string' || !id.sub) throw new SsoError('failed', 'ID-Token ohne sub');

  // Userinfo ergänzt Claims, die nicht im ID-Token stehen (bei Authentik u. a. groups)
  let claims: Record<string, unknown> = { ...id };
  if (d.userinfo_endpoint) {
    try {
      const res = await fetch(d.userinfo_endpoint, { headers: { Authorization: `Bearer ${tokens.accessToken}`, Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
      if (res.ok) {
        const info = (await res.json()) as Record<string, unknown>;
        if (info.sub === id.sub) claims = { ...info, ...id, groups: info.groups ?? id.groups };
      }
    } catch {
      /* Userinfo optional */
    }
  }

  const email = typeof claims.email === 'string' ? claims.email.trim() : '';
  if (!email) throw new SsoError('no_email', 'Der Anbieter liefert keine E-Mail-Adresse (Scope „email“ fehlt?)');
  const name =
    (typeof claims.name === 'string' && claims.name.trim()) ||
    [claims.given_name, claims.family_name].filter((x) => typeof x === 'string' && x).join(' ') ||
    (typeof claims.preferred_username === 'string' && claims.preferred_username) ||
    email;
  const groups = Array.isArray(claims.groups) ? claims.groups.filter((g): g is string => typeof g === 'string') : null;
  return {
    subject: `${d.issuer}|${id.sub}`,
    email,
    name,
    groups,
    emailVerified: typeof claims.email_verified === 'boolean' ? claims.email_verified : null,
  };
}

const inGroup = (groups: string[] | null, group: string) => !!groups?.some((g) => g.toLowerCase() === group.toLowerCase());

/**
 * Ordnet die Identität einem Kuvert-Benutzer zu: zuerst über die SSO-Kennung, sonst über die
 * E-Mail-Adresse (verknüpft dann dauerhaft), sonst Neuanlage (falls erlaubt).
 * Gleicht Admin-Rechte mit der Admin-Gruppe ab, ohne den letzten Administrator zu entfernen.
 */
export async function resolveSsoUser(
  identity: SsoIdentity,
): Promise<{ row: UserRow; created: boolean; linked: boolean; released?: { userId: string; email: string; placeholder: string } }> {
  const s = config.sso;
  if (s.allowedGroup && !inGroup(identity.groups, s.allowedGroup)) {
    throw new SsoError('not_allowed', `Nicht in der Gruppe „${s.allowedGroup}“`);
  }
  const wantAdmin = s.adminGroup && identity.groups ? inGroup(identity.groups, s.adminGroup) : null;

  let row = users.bySsoSubject(identity.subject);
  let created = false;
  let linked = false;
  let released: { userId: string; email: string; placeholder: string } | undefined;
  if (!row) {
    const byMail = users.byEmail(identity.email);
    /*
     * Vorab „reservierte“ Adresse (DoS): Wer sich selbst registriert, als Gast beitritt oder im Profil eine fremde
     * Adresse einträgt, belegt sie – der echte Inhaber käme per SSO sonst nie ins Konto. Verknüpfen kommt nicht in
     * Frage (Kontoübernahme in umgekehrter Richtung: der Eintragende kennt das Passwort). Stattdessen geht die
     * Adresse an den nachweislichen Inhaber: nur wenn der Anbieter sie ausdrücklich bestätigt (email_verified = true),
     * Neuanlage erlaubt ist und das belegende Konto die Adresse selbst gewählt hat (kein Admin, nicht von der
     * Administration gesetzt/bestätigt) UND entweder ein Gastkonto ist oder nie angemeldet war (users.emailReleasable).
     * Aktive Benutzer verlieren ihre Adresse so nie still (auch nicht bei unzuverlässigem email_verified des Anbieters);
     * dort bleibt es bei der Ablehnung mit Hinweis auf die Administration. Das alte Konto bleibt mit Ersatzadresse
     * bestehen (Audit-Log), die SSO-Anmeldung legt ein neues an – Freigabe und Neuanlage in einer Transaktion.
     */
    const release =
      !!byMail && !byMail.sso_subject && !!byMail.email_self_set && !byMail.is_admin && s.autoCreate && identity.emailVerified === true && users.emailReleasable(byMail.id);
    if (byMail && !release) {
      if (byMail.sso_subject) throw new SsoError('failed', 'Das Kuvert-Konto mit dieser E-Mail ist bereits mit einer anderen SSO-Identität verknüpft');
      // Gäste wählen ihre E-Mail beim Beitritt selbst (unbestätigt) – nie mit einer SSO-Identität verknüpfen
      if (byMail.is_guest) throw new SsoError('link_denied', 'Für diese E-Mail-Adresse besteht ein Gastkonto – bitte an die Administration wenden');
      // Ebenso Adressen, die der Benutzer selbst eingetragen hat (Registrierung, Profil) – nie bestätigt, also
      // keine Kontoübernahme über eine vorab „reservierte“ Adresse. Setzt die Administration die Adresse, gilt sie als bestätigt.
      // (Freigabe an den bestätigten Inhaber siehe oben.)
      if (byMail.email_self_set) {
        throw new SsoError('link_denied', 'Die E-Mail-Adresse dieses Kuvert-Kontos ist nicht bestätigt – bitte an die Administration wenden');
      }
      // Meldet der Anbieter die Adresse ausdrücklich als unbestätigt, nicht verknüpfen (sonst Kontoübernahme über eine
      // beim Anbieter frei eingetragene Adresse möglich). Fehlt der Claim (z. B. Entra ID), wird wie bisher verknüpft.
      if (identity.emailVerified === false) {
        throw new SsoError('failed', 'Der Anbieter meldet die E-Mail-Adresse als nicht bestätigt – automatische Verknüpfung abgelehnt');
      }
      users.linkSso(byMail.id, identity.subject);
      row = users.require(byMail.id);
      linked = true;
    } else {
      if (!s.autoCreate) throw new SsoError('no_account', 'Kein Kuvert-Konto für diese E-Mail-Adresse');
      // Nur eine vom Anbieter ausdrücklich bestätigte Adresse gilt als bestätigt (sonst wie selbst gewählt behandeln)
      try {
        const res = await users.createSso({
          email: identity.email,
          name: identity.name,
          subject: identity.subject,
          isAdmin: wantAdmin === true,
          emailSelfSet: identity.emailVerified !== true,
          releaseFrom: release ? byMail!.id : undefined,
        });
        row = res.row;
        released = res.released;
      } catch (err) {
        // Belegendes Konto hat sich inzwischen angemeldet bzw. Adresse wurde zwischenzeitlich vergeben – nichts geändert
        if (err instanceof AppError && (err.code === 'email_not_releasable' || err.code === 'exists')) {
          throw new SsoError('link_denied', 'Die E-Mail-Adresse ist durch ein anderes Kuvert-Konto belegt – bitte an die Administration wenden');
        }
        throw err;
      }
      created = true;
    }
  }
  if (row.disabled) throw new SsoError('disabled', 'Benutzerkonto deaktiviert');

  // Gastkonten (z. B. von der Administration herabgestuft) erhalten über die Admin-Gruppe nie Adminrechte –
  // die Herabstufung soll nicht durch die nächste SSO-Anmeldung wieder aufgehoben werden
  if (wantAdmin !== null && !!row.is_admin !== wantAdmin && !(wantAdmin && row.is_guest)) {
    // Den letzten aktiven Administrator nicht entziehen (sonst sperrt man sich aus)
    if (wantAdmin || users.adminCount() > 1) {
      users.setAdmin(row.id, wantAdmin);
      row = users.require(row.id);
    }
  }
  return { row, created, linked, released };
}

/** Abmelde-Adresse beim Anbieter (nur wenn eingeschaltet und angeboten) */
export async function ssoLogoutUrl(): Promise<string | null> {
  if (!ssoReady() || !config.sso.logoutAtProvider) return null;
  try {
    const d = await discovery();
    if (!d.end_session_endpoint) return null;
    const u = new URL(d.end_session_endpoint);
    u.searchParams.set('client_id', config.sso.clientId);
    u.searchParams.set('post_logout_redirect_uri', `${config.publicUrl}/`);
    return u.toString();
  } catch {
    return null;
  }
}
