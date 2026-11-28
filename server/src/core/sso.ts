/**
 * Anmeldung über einen OpenID-Connect-Anbieter (Authentik, Keycloak, Entra ID, Zitadel, …).
 *
 * Ablauf: /api/auth/sso/start → Anbieter → /api/auth/sso/callback → Kuvert-Sitzung.
 * Authorization Code + PKCE, `state` zusätzlich an ein signiertes Cookie gebunden (Login-CSRF),
 * `nonce` im ID-Token geprüft. Das ID-Token kommt direkt vom Token-Endpunkt (TLS + Client-Secret),
 * daher prüfen wir Issuer, Audience, Ablauf und Nonce, aber nicht die Signatur (OIDC Core 3.1.3.7).
 */
import type { SsoInfo } from '@kuvert/shared';
import { config } from '../config.js';
import { randomId } from './crypto.js';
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
    public readonly code: 'state' | 'denied' | 'no_email' | 'not_allowed' | 'no_account' | 'disabled' | 'failed',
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
  const url = `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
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

const pending = new Map<string, { verifier: string; nonce: string; created: number }>();
setInterval(() => {
  const cutoff = Date.now() - 10 * 60_000;
  for (const [k, v] of pending) if (v.created < cutoff) pending.delete(k);
}, 60_000).unref();

/** Startet die Anmeldung: liefert die Adresse beim Anbieter und den `state` fürs Cookie */
export async function startSso(): Promise<{ url: string; state: string }> {
  const d = await discovery();
  const state = randomId(24);
  const nonce = randomId(24);
  const pkce = createPkce();
  pending.set(state, { verifier: pkce.verifier, nonce, created: Date.now() });
  const url = new URL(client(d).buildAuthorizeUrl({ state, redirectUri: config.ssoRedirectUri, codeChallenge: pkce.challenge }));
  url.searchParams.set('nonce', nonce);
  return { url: url.toString(), state };
}

export interface SsoIdentity {
  subject: string;
  email: string;
  name: string;
  groups: string[] | null;
  emailVerified: boolean | null;
}

/** Tauscht den Code ein und liefert die geprüfte Identität */
export async function finishSso(p: { code: string; state: string; cookieState?: string }): Promise<SsoIdentity> {
  const entry = pending.get(p.state);
  pending.delete(p.state);
  if (!entry || entry.created < Date.now() - 10 * 60_000 || !p.cookieState || p.cookieState !== p.state) {
    throw new SsoError('state', 'Anmeldung abgelaufen oder in einem anderen Browser begonnen');
  }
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
export async function resolveSsoUser(identity: SsoIdentity): Promise<{ row: UserRow; created: boolean; linked: boolean }> {
  const s = config.sso;
  if (s.allowedGroup && !inGroup(identity.groups, s.allowedGroup)) {
    throw new SsoError('not_allowed', `Nicht in der Gruppe „${s.allowedGroup}“`);
  }
  const wantAdmin = s.adminGroup && identity.groups ? inGroup(identity.groups, s.adminGroup) : null;

  let row = users.bySsoSubject(identity.subject);
  let created = false;
  let linked = false;
  if (!row) {
    const byMail = users.byEmail(identity.email);
    if (byMail) {
      if (byMail.sso_subject) throw new SsoError('failed', 'Das Kuvert-Konto mit dieser E-Mail ist bereits mit einer anderen SSO-Identität verknüpft');
      // Gäste wählen ihre E-Mail beim Beitritt selbst (unbestätigt) – nie mit einer SSO-Identität verknüpfen
      if (byMail.is_guest) throw new SsoError('failed', 'Für diese E-Mail-Adresse besteht ein Gastkonto – bitte an die Administration wenden');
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
      row = await users.createSso({ email: identity.email, name: identity.name, subject: identity.subject, isAdmin: wantAdmin === true });
      created = true;
    }
  }
  if (row.disabled) throw new SsoError('disabled', 'Benutzerkonto deaktiviert');

  if (wantAdmin !== null && !!row.is_admin !== wantAdmin) {
    // Den letzten aktiven Administrator nicht entziehen (sonst sperrt man sich aus)
    if (wantAdmin || users.adminCount() > 1) {
      users.setAdmin(row.id, wantAdmin);
      row = users.require(row.id);
    }
  }
  return { row, created, linked };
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
