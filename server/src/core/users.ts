import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  cleanDisplayName,
  DEFAULT_USER_SETTINGS,
  type AdminUser,
  type ApiScope,
  type SessionInfo,
  type User,
  type UserProfile,
  type UserSettings,
} from '@kuvert/shared';
import { config } from '../config.js';
import { audit } from './audit.js';
import { getDb, sha256Hex } from './db.js';
import { decrypt, encrypt, hashPassword, randomId, uuid, verifyPassword } from './crypto.js';
import { AppError, BadRequestError, NotFoundError } from './errors.js';
import { policies } from './policies.js';
import { hashCode } from './totp.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Angemeldeter Benutzer – auf allen nicht-öffentlichen /api-Routen gesetzt */
    user: User;
    /** Art der Anmeldung: Sitzung (Browser, sessionId = SHA-256 der Cookie-ID wie in der Datenbank) oder API-Token */
    auth: { type: 'session'; sessionId: string } | { type: 'token'; tokenId: string; scopes: ApiScope[] };
  }
  interface FastifyContextConfig {
    /** Route ohne Login erreichbar */
    public?: boolean;
  }
}

export const SESSION_COOKIE = 'kuvert_session';

/** Obergrenze für das gespeicherte Einstellungsobjekt (JSON) – sonst ließe sich die Datenbank beliebig füllen */
export const SETTINGS_MAX_BYTES = 256 * 1024;

export interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  is_admin: number;
  settings_json: string;
  disabled: number;
  must_change_password: number;
  avatar: Buffer | null;
  avatar_type: string | null;
  profile_json: string;
  totp_secret_enc: string | null;
  totp_enabled: number;
  totp_last_counter: number;
  recovery_codes_json: string;
  last_login_at: string | null;
  created_at: string;
  sso_subject: string | null;
  is_guest: number;
  invited_by: string | null;
  /** 1 = E-Mail-Adresse selbst gewählt (Registrierung/Profil), nicht von der Administration gesetzt */
  email_self_set: number;
}

function avatarUrl(r: UserRow): string | null {
  if (!r.avatar) return null;
  const v = crypto.createHash('sha1').update(r.avatar).digest('hex').slice(0, 8);
  return `/api/users/${r.id}/avatar?v=${v}`;
}

/** opts.sso: Sitzung stammt aus einer SSO-Anmeldung – der Anbieter ist für den zweiten Faktor zuständig */
export function toUser(r: UserRow, opts: { sso?: boolean } = {}): User {
  return {
    id: r.id,
    email: r.email,
    name: r.name,
    isAdmin: !!r.is_admin,
    twoFactorEnabled: !!r.totp_enabled,
    avatarUrl: avatarUrl(r),
    mustSetup2fa: !opts.sso && policies.get().require2fa && !r.totp_enabled,
    mustChangePassword: !opts.sso && !!r.must_change_password,
    ssoLinked: !!r.sso_subject,
    isGuest: !!r.is_guest || undefined,
  };
}

const row = (id: string) => getDb().prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;

/**
 * Bedingung (SQL, Tabelle users), unter der ein Konto seine selbst gewählte, unbestätigte E-Mail-Adresse an den
 * vom SSO-Anbieter bestätigten Inhaber abgeben muss: selbst gewählt, kein Admin, nicht mit SSO verknüpft – und
 * entweder ein Gastkonto oder ein Konto, mit dem sich nie jemand angemeldet hat (last_login_at wird bei jeder
 * Sitzungsanlage gesetzt; zusätzlich keine Sitzung, falls das Konto aus der Zeit vor last_login_at stammt).
 * Aktive Benutzer (Selbstregistrierung, hochgestufte Gäste, SSO ohne email_verified) verlieren so nie still ihr Konto.
 */
const RELEASABLE_SQL = `email_self_set = 1 AND is_admin = 0 AND sso_subject IS NULL AND (is_guest = 1 OR (last_login_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.user_id = users.id)))`;

export const users = {
  count(): number {
    return (getDb().prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
  },

  row,

  get(id: string): User | undefined {
    const r = row(id);
    return r ? toUser(r) : undefined;
  },

  require(id: string): UserRow {
    const r = row(id);
    if (!r) throw new NotFoundError('Benutzer');
    return r;
  },

  list(): User[] {
    return (getDb().prepare('SELECT * FROM users ORDER BY created_at').all() as UserRow[]).map((r) => toUser(r));
  },

  adminList(): AdminUser[] {
    const rows = getDb()
      .prepare(
        `SELECT u.*,
           (SELECT COUNT(*) FROM accounts a WHERE a.user_id = u.id) AS account_count,
           (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')) AS session_count,
           (SELECT MAX(f.locked_until) FROM auth_failures f WHERE f.key IN ('user:' || u.id, 'reauth:' || u.id)) AS locked_until
         FROM users u ORDER BY u.created_at`,
      )
      .all() as (UserRow & { account_count: number; session_count: number; locked_until: number | null })[];
    const now = Date.now();
    const groups = new Map<string, string[]>();
    for (const g of getDb().prepare('SELECT group_id, user_id FROM user_group_members').all() as { group_id: string; user_id: string }[]) {
      groups.set(g.user_id, [...(groups.get(g.user_id) ?? []), g.group_id]);
    }
    return rows.map((r) => ({
      ...toUser(r),
      invitedBy: r.invited_by,
      groupIds: groups.get(r.id) ?? [],
      disabled: !!r.disabled,
      createdAt: r.created_at,
      lastLoginAt: r.last_login_at,
      accountCount: r.account_count,
      sessionCount: r.session_count,
      profile: JSON.parse(r.profile_json || '{}') as UserProfile,
      emailSelfSet: !!r.email_self_set,
      loginLockedUntil: r.locked_until && r.locked_until > now ? new Date(r.locked_until).toISOString() : null,
    }));
  },

  adminCount(): number {
    return (getDb().prepare('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND disabled = 0').get() as { n: number }).n;
  },

  async create(input: {
    email: string;
    name: string;
    password: string;
    isAdmin?: boolean;
    mustChangePassword?: boolean;
    /** Gast (nur Chat/Anrufe) – nie zugleich Admin */
    isGuest?: boolean;
    invitedBy?: string | null;
    /** E-Mail-Adresse vom Benutzer selbst gewählt (Selbstregistrierung) */
    emailSelfSet?: boolean;
    /** Nur anlegen, solange es noch gar keinen Benutzer gibt (Ersteinrichtung) */
    firstUser?: boolean;
  }): Promise<User> {
    if (!input.email || !input.password) throw new BadRequestError('E-Mail und Passwort erforderlich');
    if (input.password.length < 8) throw new BadRequestError('Das Passwort muss mindestens 8 Zeichen haben');
    // Erst hashen (asynchron), dann Prüfen und Einfügen synchron in einer Transaktion –
    // sonst können zwei gleichzeitige Anfragen beide die Prüfung passieren (z. B. zwei Erst-Admins)
    const passwordHash = await hashPassword(input.password);
    const id = uuid();
    const db = getDb();
    db.transaction(() => {
      if (input.firstUser && this.count() > 0) throw new AppError(409, 'already_setup', 'Kuvert ist bereits eingerichtet');
      const exists = db.prepare('SELECT 1 FROM users WHERE email = ?').get(input.email.trim());
      if (exists) throw new AppError(409, 'exists', 'Ein Benutzer mit dieser E-Mail existiert bereits');
      db.prepare(
        'INSERT INTO users (id, email, name, password_hash, is_admin, must_change_password, is_guest, invited_by, email_self_set) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        input.email.trim(),
        cleanDisplayName(input.name ?? '') || input.email,
        passwordHash,
        input.isAdmin && !input.isGuest ? 1 : 0,
        input.mustChangePassword ? 1 : 0,
        input.isGuest ? 1 : 0,
        input.isGuest ? (input.invitedBy ?? null) : null,
        input.emailSelfSet ? 1 : 0,
      );
    })();
    return this.get(id)!;
  },

  /* ───────────── SSO (OIDC) ───────────── */

  /** Benutzer zur SSO-Kennung (Issuer + sub) */
  bySsoSubject(subject: string): UserRow | undefined {
    return getDb().prepare('SELECT * FROM users WHERE sso_subject = ?').get(subject) as UserRow | undefined;
  },

  /** Benutzer zur E-Mail-Adresse (ohne Beachtung der Groß-/Kleinschreibung) */
  byEmail(email: string): UserRow | undefined {
    return getDb().prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(email.trim()) as UserRow | undefined;
  },

  linkSso(id: string, subject: string | null) {
    getDb().prepare('UPDATE users SET sso_subject = ? WHERE id = ?').run(subject, id);
  },

  /** Darf das Konto seine Adresse an einen bestätigten SSO-Inhaber abgeben? (Vorprüfung; verbindlich in createSso) */
  emailReleasable(id: string): boolean {
    return !!getDb().prepare(`SELECT 1 FROM users WHERE id = ? AND ${RELEASABLE_SQL}`).get(id);
  },

  /**
   * Legt einen Benutzer für eine SSO-Anmeldung an – mit zufälligem, unbekanntem Passwort, gleich mit SSO-Kennung.
   * emailSelfSet: Adresse vom Anbieter nicht ausdrücklich bestätigt (email_verified ≠ true) → wie selbst gewählt behandeln.
   * releaseFrom: Konto, das die Adresse bisher (unbestätigt) belegt – erhält eine nicht zustellbare Ersatzadresse,
   * sofern es die Bedingungen von RELEASABLE_SQL (noch) erfüllt, sonst AppError 409 „email_not_releasable“.
   * Passwort-Hash vorab (asynchron), dann Freigabe, Einfügen und Verknüpfung synchron in EINER Transaktion –
   * niemand kann die Adresse dazwischen belegen, bei einem Fehler bleibt alles unverändert.
   */
  async createSso(input: {
    email: string;
    name: string;
    subject: string;
    isAdmin: boolean;
    emailSelfSet: boolean;
    releaseFrom?: string;
  }): Promise<{ row: UserRow; released?: { userId: string; email: string; placeholder: string } }> {
    const email = input.email.trim();
    if (!email) throw new BadRequestError('E-Mail erforderlich');
    const passwordHash = await hashPassword(randomId(32));
    const id = uuid();
    const db = getDb();
    let released: { userId: string; email: string; placeholder: string } | undefined;
    db.transaction(() => {
      if (input.releaseFrom) {
        const old = db.prepare('SELECT email FROM users WHERE id = ?').get(input.releaseFrom) as { email: string } | undefined;
        const placeholder = `${input.releaseFrom}@unbestaetigt.invalid`;
        const n = old
          ? db
              .prepare(`UPDATE users SET email = ? WHERE id = ? AND lower(email) = lower(?) AND ${RELEASABLE_SQL}`)
              .run(placeholder, input.releaseFrom, email).changes
          : 0;
        if (!n) throw new AppError(409, 'email_not_releasable', 'Die E-Mail-Adresse ist durch ein anderes Konto belegt');
        released = { userId: input.releaseFrom, email: old!.email, placeholder };
      }
      if (db.prepare('SELECT 1 FROM users WHERE lower(email) = lower(?)').get(email)) {
        throw new AppError(409, 'exists', 'Ein Benutzer mit dieser E-Mail existiert bereits');
      }
      db.prepare(
        'INSERT INTO users (id, email, name, password_hash, is_admin, must_change_password, is_guest, invited_by, email_self_set, sso_subject) VALUES (?, ?, ?, ?, ?, 0, 0, NULL, ?, ?)',
      ).run(id, email, cleanDisplayName(input.name ?? '') || email, passwordHash, input.isAdmin ? 1 : 0, input.emailSelfSet ? 1 : 0, input.subject);
    })();
    return { row: this.require(id), released };
  },

  /** Adminrecht setzen bzw. entziehen – Gastkonten werden nie Administratoren (Gast und Admin schließen sich aus, s. update) */
  setAdmin(id: string, isAdmin: boolean) {
    if (isAdmin) getDb().prepare('UPDATE users SET is_admin = 1 WHERE id = ? AND is_guest = 0').run(id);
    else getDb().prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(id);
  },

  /**
   * Prüft E-Mail + Passwort. Deaktivierte Benutzer liefern dasselbe Ergebnis wie ein falsches Passwort –
   * sonst verriete eine abweichende Antwort, dass das Passwort stimmt.
   */
  async verify(email: string, password: string): Promise<UserRow | undefined> {
    const r = this.lookupLogin(email);
    if (!r) {
      await hashPassword(password || 'x'); // Timing angleichen
      return undefined;
    }
    if (!(await verifyPassword(password, r.password_hash))) return undefined;
    if (r.disabled) return undefined;
    return r;
  },

  /** Benutzer zur Login-E-Mail (wie verify, ohne Passwortprüfung) */
  lookupLogin(email: string): UserRow | undefined {
    return getDb().prepare('SELECT * FROM users WHERE email = ?').get(email?.trim()) as UserRow | undefined;
  },

  /**
   * Passwort eines angemeldeten Benutzers erneut prüfen (Passwort-/E-Mail-Änderung, 2FA abschalten, …).
   * Fehlversuche zählen je Konto (eigener Schlüssel reauth:<id>, unabhängig von der Anmeldesperre) –
   * wer eine fremde Sitzung übernommen hat, kann das Passwort so nicht beliebig oft durchprobieren.
   * Wirft 429, solange gesperrt.
   */
  async checkPassword(id: string, password: string): Promise<boolean> {
    reauthGuard.assertNotLocked(id);
    const r = row(id);
    const ok = !!r && (await verifyPassword(password, r.password_hash));
    if (!ok) reauthGuard.fail(id);
    return ok;
  },

  /** keepSessionId: Sitzung (gehashte ID, siehe req.auth.sessionId), die bestehen bleibt */
  async setPassword(id: string, password: string, opts: { mustChange?: boolean; keepSessionId?: string } = {}) {
    if (password.length < 8) throw new BadRequestError('Das Passwort muss mindestens 8 Zeichen haben');
    getDb()
      .prepare('UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?')
      .run(await hashPassword(password), opts.mustChange ? 1 : 0, id);
    // Alle anderen Sitzungen beenden
    getDb().prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(id, opts.keepSessionId ?? '');
  },

  /**
   * patch.emailSelfSet (nur zusammen mit einer tatsächlich geänderten email – Vergleich ohne Groß-/Kleinschreibung):
   * true = Benutzer hat die Adresse selbst geändert, false = Administration hat sie gesetzt (gilt damit als bestätigt).
   * patch.confirmEmail: Administration bestätigt die bestehende Adresse ausdrücklich (email_self_set → 0).
   */
  update(
    id: string,
    patch: { name?: string; email?: string; isAdmin?: boolean; disabled?: boolean; isGuest?: boolean; emailSelfSet?: boolean; confirmEmail?: boolean },
  ) {
    const r = this.require(id);
    const emailChanged = !!patch.email && patch.email.trim().toLowerCase() !== r.email.toLowerCase();
    if (emailChanged) {
      const exists = getDb().prepare('SELECT 1 FROM users WHERE email = ? AND id != ?').get(patch.email!.trim(), id);
      if (exists) throw new AppError(409, 'exists', 'Diese E-Mail wird bereits verwendet');
    }
    // Gast und Admin schließen sich aus: wer zum Gast wird, verliert Adminrechte und umgekehrt
    const guest = patch.isGuest === undefined ? (patch.isAdmin ? 0 : r.is_guest) : patch.isGuest ? 1 : 0;
    const admin = guest ? 0 : patch.isAdmin === undefined ? r.is_admin : patch.isAdmin ? 1 : 0;
    // Unveränderte Adresse (auch bei anderer Schreibweise) behält ihren Status – sonst würde jedes Speichern im
    // Admin-Dialog eine selbst gewählte Adresse stillschweigend „bestätigen“. Hochstufen Gast → Benutzer ändert nichts.
    const emailSelfSet = patch.confirmEmail
      ? 0
      : emailChanged && patch.emailSelfSet !== undefined
        ? patch.emailSelfSet
          ? 1
          : 0
        : r.email_self_set;
    getDb()
      .prepare('UPDATE users SET name = ?, email = ?, is_admin = ?, disabled = ?, is_guest = ?, email_self_set = ? WHERE id = ?')
      .run(
        (patch.name !== undefined ? cleanDisplayName(patch.name) : '') || r.name,
        patch.email?.trim() || r.email,
        admin,
        patch.disabled === undefined ? r.disabled : patch.disabled ? 1 : 0,
        guest,
        emailSelfSet,
        id,
      );
    // Rechte ändern sich → neu anmelden lassen, damit die Oberfläche passt
    if (guest !== r.is_guest) getDb().prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    if (patch.disabled) getDb().prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    return this.get(id)!;
  },

  delete(id: string) {
    getDb().prepare('DELETE FROM users WHERE id = ?').run(id);
  },

  touchLogin(id: string) {
    getDb().prepare(`UPDATE users SET last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`).run(id);
  },

  /* ───────────── Profil & Avatar ───────────── */

  getProfile(id: string): UserProfile {
    return JSON.parse(this.require(id).profile_json || '{}') as UserProfile;
  },

  saveProfile(id: string, profile: UserProfile) {
    getDb().prepare('UPDATE users SET profile_json = ? WHERE id = ?').run(JSON.stringify(profile), id);
  },

  setAvatar(id: string, data: Buffer | null, type: string | null) {
    getDb().prepare('UPDATE users SET avatar = ?, avatar_type = ? WHERE id = ?').run(data, type, id);
  },

  getAvatar(id: string): { data: Buffer; type: string } | undefined {
    const r = getDb().prepare('SELECT avatar, avatar_type FROM users WHERE id = ?').get(id) as { avatar: Buffer | null; avatar_type: string | null } | undefined;
    return r?.avatar ? { data: r.avatar, type: r.avatar_type ?? 'image/png' } : undefined;
  },

  /* ───────────── Zwei-Faktor ───────────── */

  totp(id: string): { secret?: string; enabled: boolean; lastCounter: number; recovery: string[] } {
    const r = this.require(id);
    return {
      secret: r.totp_secret_enc ? decrypt(r.totp_secret_enc) : undefined,
      enabled: !!r.totp_enabled,
      lastCounter: r.totp_last_counter,
      recovery: JSON.parse(r.recovery_codes_json || '[]') as string[],
    };
  },

  enableTotp(id: string, secret: string, recoveryCodes: string[]) {
    getDb()
      .prepare('UPDATE users SET totp_secret_enc = ?, totp_enabled = 1, totp_last_counter = 0, recovery_codes_json = ? WHERE id = ?')
      .run(encrypt(secret), JSON.stringify(recoveryCodes.map(hashCode)), id);
  },

  disableTotp(id: string) {
    getDb().prepare(`UPDATE users SET totp_secret_enc = NULL, totp_enabled = 0, totp_last_counter = 0, recovery_codes_json = '[]' WHERE id = ?`).run(id);
  },

  setTotpCounter(id: string, counter: number) {
    getDb().prepare('UPDATE users SET totp_last_counter = ? WHERE id = ?').run(counter, id);
  },

  setRecoveryCodes(id: string, codes: string[]) {
    getDb().prepare('UPDATE users SET recovery_codes_json = ? WHERE id = ?').run(JSON.stringify(codes.map(hashCode)), id);
  },

  /** Verbraucht einen Wiederherstellungscode (einmalig gültig) */
  consumeRecoveryCode(id: string, code: string): boolean {
    const t = this.totp(id);
    const h = hashCode(code);
    if (!t.recovery.includes(h)) return false;
    getDb().prepare('UPDATE users SET recovery_codes_json = ? WHERE id = ?').run(JSON.stringify(t.recovery.filter((x) => x !== h)), id);
    return true;
  },

  /* ───────────── Einstellungen ───────────── */

  getSettings(id: string): UserSettings {
    const r = getDb().prepare('SELECT settings_json FROM users WHERE id = ?').get(id) as { settings_json: string } | undefined;
    const stored = r ? (JSON.parse(r.settings_json || '{}') as Partial<UserSettings>) : {};
    return {
      ...DEFAULT_USER_SETTINGS,
      ...stored,
      notifications: { ...DEFAULT_USER_SETTINGS.notifications, ...(stored.notifications ?? {}) },
      ai: { ...DEFAULT_USER_SETTINGS.ai, ...(stored.ai ?? {}) },
    };
  },

  saveSettings(id: string, patch: Partial<UserSettings>): UserSettings {
    const current = this.getSettings(id);
    const next: UserSettings = {
      ...current,
      ...patch,
      notifications: { ...current.notifications, ...(patch.notifications ?? {}) },
      ai: { ...current.ai, ...(patch.ai ?? {}) },
      modules: { ...(current.modules ?? {}), ...(patch.modules ?? {}) },
    };
    // Größe des tatsächlich gespeicherten (tief zusammengeführten) Objekts prüfen – sonst wüchse es mit vielen
    // kleinen PUTs (z. B. je ein neuer Schlüssel unter modules/notifications) beliebig
    const json = JSON.stringify(next);
    if (Buffer.byteLength(json) > SETTINGS_MAX_BYTES) {
      throw new AppError(413, 'settings_too_large', 'Die Einstellungen sind zu groß');
    }
    getDb().prepare('UPDATE users SET settings_json = ? WHERE id = ?').run(json, id);
    return next;
  },
};

/* ───────────────────────────── Sessions ───────────────────────────── */

/**
 * Sitzungen: Das Cookie trägt die zufällige Roh-ID, die Datenbank nur deren SHA-256 (hex).
 * Ein Auszug der Datenbank (Backup, Lesezugriff) reicht so nicht, um Sitzungen zu übernehmen.
 * Für den Client (Geräteliste) dienen die ersten 16 Zeichen des Hashs als ID.
 */
interface SessionRow {
  id: string;
  user_id: string;
  expires_at: string;
  created_at: string;
  user_agent: string | null;
  ip: string | null;
  last_seen: string | null;
  two_factor: number;
  sso: number;
}

const publicSessionId = (storedId: string) => storedId.slice(0, 16);
const lastTouch = new Map<string, number>();

/** Höchstzahl Sitzungen je Benutzer – darüber verdrängt eine neue Anmeldung die am längsten unbenutzten */
export const MAX_SESSIONS_PER_USER = 100;

export const sessions = {
  create(reply: FastifyReply, req: FastifyRequest, userId: string, opts: { twoFactor?: boolean; sso?: boolean } = {}) {
    const raw = randomId(32);
    const days = policies.get().sessionDays || config.sessionDays;
    const expires = new Date(Date.now() + days * 86_400_000);
    getDb()
      .prepare('INSERT INTO sessions (id, user_id, expires_at, user_agent, ip, last_seen, two_factor, sso) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        sha256Hex(raw),
        userId,
        expires.toISOString(),
        req.headers['user-agent'] ?? null,
        req.ip ?? null,
        new Date().toISOString(),
        opts.twoFactor ? 1 : 0,
        opts.sso ? 1 : 0,
      );
    // Mengengrenze: älteste (zuletzt am längsten unbenutzte) Sitzungen verdrängen, abgelaufene zuerst
    getDb()
      .prepare(
        `DELETE FROM sessions WHERE user_id = ? AND id NOT IN (
           SELECT id FROM sessions WHERE user_id = ? AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
           ORDER BY COALESCE(last_seen, created_at) DESC LIMIT ?)`,
      )
      .run(userId, userId, MAX_SESSIONS_PER_USER);
    users.touchLogin(userId);
    reply.setCookie(SESSION_COOKIE, raw, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: config.secureCookies,
      expires,
      signed: true,
    });
    // Jede erfolgreiche Anmeldung (Passwort, 2FA, SSO, Registrierung) macht den Browser zum bekannten Gerät
    deviceCookie.issue(req, reply, userId);
  },

  /** Gehashte Sitzungs-ID (wie in der Datenbank) aus dem signierten Cookie */
  idFromCookie(req: FastifyRequest): string | undefined {
    const raw = req.cookies[SESSION_COOKIE];
    if (!raw) return undefined;
    const unsigned = req.unsignCookie(raw);
    return unsigned.valid && unsigned.value ? sha256Hex(unsigned.value) : undefined;
  },

  /** Benutzer + Sitzungs-ID (Hash) aus dem Cookie (aktualisiert "zuletzt gesehen" höchstens alle 5 Min.) */
  resolveWithId(req: FastifyRequest): { user: User; sessionId: string; sso: boolean } | undefined {
    const id = this.idFromCookie(req);
    if (!id) return undefined;
    const r = getDb()
      .prepare(
        `SELECT u.*, s.sso AS session_sso FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.id = ? AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND u.disabled = 0`,
      )
      .get(id) as (UserRow & { session_sso: number }) | undefined;
    if (!r) return undefined;
    const now = Date.now();
    if ((lastTouch.get(id) ?? 0) < now - 300_000) {
      lastTouch.set(id, now);
      getDb().prepare('UPDATE sessions SET last_seen = ?, ip = ? WHERE id = ?').run(new Date(now).toISOString(), req.ip ?? null, id);
    }
    return { user: toUser(r, { sso: !!r.session_sso }), sessionId: id, sso: !!r.session_sso };
  },

  resolve(req: FastifyRequest): User | undefined {
    return this.resolveWithId(req)?.user;
  },

  /** Sitzung (Hash) noch gültig und Benutzer nicht gesperrt? – für langlebige Verbindungen (SSE) */
  isActive(id: string): boolean {
    return !!getDb()
      .prepare(
        `SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.id = ? AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND u.disabled = 0`,
      )
      .get(id);
  },

  /** currentId: Sitzung der Anfrage (Hash, siehe req.auth.sessionId) */
  list(userId: string, currentId?: string): SessionInfo[] {
    const rows = getDb()
      .prepare(`SELECT * FROM sessions WHERE user_id = ? AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now') ORDER BY COALESCE(last_seen, created_at) DESC`)
      .all(userId) as SessionRow[];
    return rows.map((s) => ({
      id: publicSessionId(s.id),
      userAgent: s.user_agent,
      ip: s.ip,
      createdAt: s.created_at,
      lastSeenAt: s.last_seen,
      expiresAt: s.expires_at,
      current: s.id === currentId,
      twoFactor: !!s.two_factor,
    }));
  },

  revoke(userId: string, publicId: string): boolean {
    if (!/^[0-9a-f]{16}$/.test(publicId)) return false;
    return getDb().prepare('DELETE FROM sessions WHERE user_id = ? AND substr(id, 1, 16) = ?').run(userId, publicId).changes > 0;
  },

  /** Beendet alle per SSO entstandenen Sitzungen eines Benutzers */
  revokeSso(userId: string) {
    getDb().prepare('DELETE FROM sessions WHERE user_id = ? AND sso = 1').run(userId);
  },

  /** exceptId: Sitzung (Hash), die bestehen bleibt */
  revokeAll(userId: string, exceptId?: string) {
    getDb().prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(userId, exceptId ?? '');
  },

  activeCount(): number {
    return (getDb().prepare(`SELECT COUNT(*) AS n FROM sessions WHERE expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')`).get() as { n: number }).n;
  },

  destroy(req: FastifyRequest, reply: FastifyReply) {
    const id = this.idFromCookie(req);
    if (id) getDb().prepare('DELETE FROM sessions WHERE id = ?').run(id);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
  },

  cleanup() {
    getDb().prepare(`DELETE FROM sessions WHERE expires_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`).run();
    const cutoff = Date.now() - 300_000;
    for (const [k, v] of lastTouch) if (v < cutoff) lastTouch.delete(k);
    loginGuard.cleanup();
  },
};

/**
 * Sicherheitsrelevante Schritte, mit denen man sich dauerhaft im Konto festsetzen könnte (2FA einrichten,
 * API-Token anlegen), verlangen das aktuelle Passwort – eine übernommene Sitzung allein reicht dafür nicht.
 * Fehlversuche zählen wie bei checkPassword je Konto (reauth:<id>).
 *
 * Ausnahme: SSO-verknüpftes Konto in einer per SSO entstandenen Sitzung. Bei der SSO-Neuanlage ist das lokale
 * Passwort zufällig und dem Benutzer unbekannt (es lässt sich nicht von gesetzten Passwörtern unterscheiden);
 * die Anmeldung hat hier der Anbieter geprüft. Mit Passwort-Sitzung oder API-Token gilt die Pflicht auch für sie.
 */
export async function confirmCurrentPassword(req: FastifyRequest, password: string | undefined): Promise<void> {
  if (req.auth?.type === 'session' && req.user.ssoLinked && sessions.resolveWithId(req)?.sso) return;
  if (!password) throw new AppError(400, 'password_required', 'Bitte zur Bestätigung das aktuelle Passwort angeben');
  if (!(await users.checkPassword(req.user.id, password))) throw new AppError(400, 'invalid_password', 'Aktuelles Passwort ist falsch');
  reauthGuard.reset(req.user.id);
}

/* ───────────────────────────── Schutz vor Passwort-Raten ───────────────────────────── */

/**
 * Schlüssel für Sperren und Limits je E-Mail-Adresse. Die Routen begrenzen die Adresse bereits auf 254 Zeichen;
 * längere Werte (andere Aufrufer) werden zusätzlich auf einen festen Hash verkürzt – Schlüssel in auth_failures
 * und im Speicher bleiben so immer klein.
 */
function emailKey(email: string): string {
  const e = String(email ?? '').trim().toLowerCase();
  return e.length > 254 ? `sha256:${sha256Hex(e)}` : e;
}

/** Ab so vielen Fehlversuchen (Passwort oder 2FA) innerhalb des Fensters wird gesperrt */
const LOCK_THRESHOLD = 10;
const LOCK_WINDOW_MS = 15 * 60_000;
/** Erste Sperre 1 Min., danach jeweils doppelt so lang, höchstens 1 h */
const LOCK_BASE_MS = 60_000;
const LOCK_MAX_MS = 60 * 60_000;
/** Nach so langer Ruhe beginnt die Eskalation wieder von vorn */
const LOCK_RESET_MS = 24 * 3600_000;

interface FailureRow {
  key: string;
  count: number;
  first_at: number;
  last_at: number;
  lockouts: number;
  locked_until: number;
}

/**
 * Fehlversuche je Benutzerkonto (Passwort und zweiter Faktor gemeinsam), in der Datenbank – überlebt Neustarts.
 * Unbekannte E-Mail-Adressen werden genauso gezählt und gesperrt, damit die Sperre nicht verrät, ob es das Konto gibt.
 */
export const loginGuard = {
  keyForUser: (userId: string) => `user:${userId}`,
  keyForEmail: (email: string) => `mail:${emailKey(email)}`,
  /** Anmeldung von einem bekannten Gerät (gültiges Geräte-Cookie) – eigene Sperre je Gerät */
  keyForDevice: (userId: string, deviceId: string) => `device:${userId}:${deviceId}`,
  /** Erneute Passwort-/2FA-Prüfung innerhalb einer Sitzung */
  keyForReauth: (userId: string) => `reauth:${userId}`,

  /** Verbleibende Sperrzeit in Sekunden (0 = nicht gesperrt) */
  lockedFor(key: string): number {
    const r = getDb().prepare('SELECT locked_until FROM auth_failures WHERE key = ?').get(key) as { locked_until: number } | undefined;
    const ms = (r?.locked_until ?? 0) - Date.now();
    return ms > 0 ? Math.ceil(ms / 1000) : 0;
  },

  /** Wirft 429, solange gesperrt */
  assertNotLocked(key: string) {
    const sec = this.lockedFor(key);
    if (sec > 0) throw lockedError(sec);
  },

  /** Zählt einen Fehlversuch; liefert die Sperrdauer in Sekunden, falls dadurch gesperrt wurde (sonst 0) */
  fail(key: string): number {
    const db = getDb();
    const now = Date.now();
    return db.transaction(() => {
      const r = db.prepare('SELECT * FROM auth_failures WHERE key = ?').get(key) as FailureRow | undefined;
      let count = r && r.first_at > now - LOCK_WINDOW_MS ? r.count : 0;
      const firstAt = count > 0 && r ? r.first_at : now;
      let lockouts = r && r.last_at > now - LOCK_RESET_MS ? r.lockouts : 0;
      let lockedUntil = r?.locked_until ?? 0;
      let lockMs = 0;
      count++;
      if (count >= LOCK_THRESHOLD) {
        lockMs = Math.min(LOCK_BASE_MS * 2 ** lockouts, LOCK_MAX_MS);
        lockedUntil = now + lockMs;
        lockouts++;
        count = 0;
      }
      db.prepare(
        `INSERT INTO auth_failures (key, count, first_at, last_at, lockouts, locked_until) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET count = excluded.count, first_at = excluded.first_at, last_at = excluded.last_at,
           lockouts = excluded.lockouts, locked_until = excluded.locked_until`,
      ).run(key, count, firstAt, now, lockouts, lockedUntil);
      return Math.ceil(lockMs / 1000);
    })();
  },

  /** Erfolgreiche Anmeldung: Zähler zurücksetzen */
  reset(key: string) {
    getDb().prepare('DELETE FROM auth_failures WHERE key = ?').run(key);
  },

  /** Administration hebt alle Anmeldesperren eines Kontos auf (Konto, E-Mail, Geräte, erneute Prüfung) */
  unlockUser(userId: string, email: string) {
    getDb()
      .prepare(`DELETE FROM auth_failures WHERE key IN (?, ?, ?) OR key LIKE ? ESCAPE '\\'`)
      .run(this.keyForUser(userId), this.keyForEmail(email), this.keyForReauth(userId), `device:${userId.replace(/[\\%_]/g, '\\$&')}:%`);
    loginMailLimit.clear(email);
  },

  /** Alte Einträge entfernen (stündlich) */
  cleanup() {
    const now = Date.now();
    getDb().prepare('DELETE FROM auth_failures WHERE last_at < ? AND locked_until < ?').run(now - LOCK_RESET_MS, now);
    loginMailLimit.cleanup();
  },
};

/**
 * Erneute Prüfung innerhalb einer Sitzung (Passwort, 2FA-Code): Fehlversuche je Konto unter reauth:<id> –
 * getrennt von der Anmeldesperre, damit weder Fremde über falsche Logins die Passwortänderung blockieren
 * noch eine übernommene Sitzung die Anmeldung des Kontos sperrt.
 */
export const reauthGuard = {
  assertNotLocked(userId: string) {
    const sec = loginGuard.lockedFor(loginGuard.keyForReauth(userId));
    if (sec > 0) throw lockedError(sec, 'falsche Passwort- bzw. Code-Eingaben');
  },
  fail(userId: string) {
    const locked = loginGuard.fail(loginGuard.keyForReauth(userId));
    if (locked) audit.log('auth.reauth_locked', { actorId: userId, userId, details: { seconds: locked } });
  },
  reset(userId: string) {
    loginGuard.reset(loginGuard.keyForReauth(userId));
  },
};

/* ───────────────────────────── Limit je E-Mail-Adresse ───────────────────────────── */

const MAIL_LIMIT = 20;
const MAIL_WINDOW_MS = 15 * 60_000;
const mailAttempts = new Map<string, { count: number; start: number }>();

/**
 * Zusätzliches Limit je E-Mail-Adresse für Anmeldungen OHNE Geräte-Cookie (das Routen-Limit gilt je IP):
 * bremst verteiltes Raten gegen ein Konto. Im Speicher – nach einem Neustart beginnt es von vorn.
 */
export const loginMailLimit = {
  /** Zählt einen Versuch; liefert die Wartezeit in Sekunden, falls das Limit überschritten ist (sonst 0) */
  hit(email: string): number {
    const key = emailKey(email);
    const now = Date.now();
    let e = mailAttempts.get(key);
    if (!e || e.start < now - MAIL_WINDOW_MS) {
      e = { count: 0, start: now };
      mailAttempts.set(key, e);
      // Speicher begrenzen (älteste zuerst)
      while (mailAttempts.size > 50_000) mailAttempts.delete(mailAttempts.keys().next().value!);
    }
    e.count++;
    return e.count > MAIL_LIMIT ? Math.max(1, Math.ceil((e.start + MAIL_WINDOW_MS - now) / 1000)) : 0;
  },
  clear(email: string) {
    mailAttempts.delete(emailKey(email));
  },
  cleanup() {
    const cutoff = Date.now() - MAIL_WINDOW_MS;
    for (const [k, v] of mailAttempts) if (v.start < cutoff) mailAttempts.delete(k);
  },
};

/* ───────────────────────────── Geräte-Cookie (OWASP „Device Cookies“) ───────────────────────────── */

export const DEVICE_COOKIE = 'kuvert_device';
/** Gültigkeit eines Geräte-Eintrags */
const DEVICE_MAX_AGE_S = 365 * 86_400;
/** Höchstens so viele Konten je Browser (gemeinsam genutzte Rechner) */
const DEVICE_MAX_ENTRIES = 5;
/**
 * Pfad des Cookies. Früher /api/auth – dann fehlte es bei Anmeldungen außerhalb davon (Gast-Beitritt
 * /api/chat/join/…), und deren Neuausstellung überschrieb die Einträge der anderen Konten dieses Browsers.
 */
const DEVICE_COOKIE_PATH = '/api';
const DEVICE_COOKIE_OLD_PATH = '/api/auth';

/**
 * Alle mitgeschickten Werte des Geräte-Cookies. Bis zum nächsten Ausstellen kann der Browser zwei gleichnamige
 * Cookies schicken (alter Pfad /api/auth und neuer /api); req.cookies enthielte nur das erste.
 */
function rawDeviceCookies(req: FastifyRequest): string[] {
  const out: string[] = [];
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0 || part.slice(0, i).trim() !== DEVICE_COOKIE) continue;
    let v = part.slice(i + 1).trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    try {
      v = decodeURIComponent(v);
    } catch {
      continue;
    }
    out.push(v);
  }
  return out.slice(0, 4);
}

interface DeviceEntry {
  userId: string;
  deviceId: string;
  issuedSec: number;
  /** Passwort-Stempel beim Ausstellen (siehe devicePasswordStamp); fehlt bei Cookies älterer Versionen */
  stamp: string;
}

/**
 * Stempel des aktuellen Passworts für das Geräte-Cookie: kurzer Hash des (gesalzenen) Passwort-Hashs. Ändert sich
 * das Passwort (selbst oder Zurücksetzen durch die Administration), passt der Stempel bisheriger Geräte-Einträge
 * nicht mehr – sie verlieren ihre Ausnahme von der Konto-Sperre. Das Cookie ist signiert, der Stempel also nicht fälschbar.
 */
function devicePasswordStamp(passwordHash: string): string {
  return sha256Hex(`kuvert-device:${passwordHash}`).slice(0, 16);
}

/**
 * Nach erfolgreicher Anmeldung bekommt der Browser ein langlebiges, signiertes (HMAC mit APP_SECRET), httpOnly-Cookie
 * mit Benutzer-ID + zufälliger Geräte-ID. Anmeldeversuche MIT gültigem Cookie für dieses Konto zählen nur auf das
 * Gerät (eigene Sperre) statt auf das Konto – so kann ein Angreifer ein bekanntes Konto (auch Admins) durch
 * absichtlich falsche Passwörter nicht für dessen bekannte Geräte aussperren. Versuche ohne Cookie zählen wie bisher.
 * Das Cookie ersetzt kein Passwort und keinen zweiten Faktor; es nimmt nur von der Konto-Sperre aus.
 * Nach einem Passwortwechsel gilt es nicht mehr (Passwort-Stempel je Eintrag, siehe forUser).
 */
export const deviceCookie = {
  /** Einträge aller mitgeschickten (gültig signierten) Geräte-Cookies; je Konto gilt der neueste */
  read(req: FastifyRequest): DeviceEntry[] {
    const minIssued = Math.floor(Date.now() / 1000) - DEVICE_MAX_AGE_S;
    const byUser = new Map<string, DeviceEntry>();
    for (const raw of rawDeviceCookies(req)) {
      const unsigned = req.unsignCookie(raw);
      if (!unsigned.valid || !unsigned.value) continue;
      for (const part of unsigned.value.split(',').slice(0, DEVICE_MAX_ENTRIES)) {
        const [userId, deviceId, issued, stamp] = part.split(':');
        const e = { userId: userId ?? '', deviceId: deviceId ?? '', issuedSec: parseInt(issued ?? '', 36), stamp: stamp ?? '' };
        if (!e.userId || !/^[A-Za-z0-9_-]{16,64}$/.test(e.deviceId) || !Number.isFinite(e.issuedSec) || e.issuedSec < minIssued) continue;
        const known = byUser.get(e.userId);
        if (!known || known.issuedSec < e.issuedSec) byUser.set(e.userId, e);
      }
    }
    return [...byUser.values()].sort((a, b) => b.issuedSec - a.issuedSec).slice(0, DEVICE_MAX_ENTRIES);
  },

  /**
   * Geräte-ID, falls der Browser ein gültiges Geräte-Cookie für genau dieses Konto mitschickt – nur, wenn es nach
   * dem letzten Passwortwechsel ausgestellt wurde (Stempel passt). Einträge ohne Stempel (ältere Versionen) gelten
   * nicht mehr; die nächste erfolgreiche Anmeldung stellt sie neu aus.
   */
  forUser(req: FastifyRequest, user: Pick<UserRow, 'id' | 'password_hash'>): string | null {
    const e = this.read(req).find((x) => x.userId === user.id);
    if (!e?.stamp) return null;
    const want = devicePasswordStamp(user.password_hash);
    return e.stamp.length === want.length && crypto.timingSafeEqual(Buffer.from(e.stamp), Buffer.from(want)) ? e.deviceId : null;
  },

  /** Nach erfolgreicher Anmeldung: neuen Eintrag für das Konto (ersetzt einen alten), andere Konten bleiben */
  issue(req: FastifyRequest, reply: FastifyReply, userId: string) {
    const r = row(userId);
    if (!r) return;
    const entries = this.read(req).filter((e) => e.userId !== userId);
    entries.unshift({ userId, deviceId: randomId(18), issuedSec: Math.floor(Date.now() / 1000), stamp: devicePasswordStamp(r.password_hash) });
    const value = entries
      .slice(0, DEVICE_MAX_ENTRIES)
      .map((e) => `${e.userId}:${e.deviceId}:${e.issuedSec.toString(36)}${e.stamp ? `:${e.stamp}` : ''}`)
      .join(',');
    // Altes Cookie (Pfad /api/auth) entfernen – seine Einträge sind oben bereits übernommen
    reply.clearCookie(DEVICE_COOKIE, { path: DEVICE_COOKIE_OLD_PATH, httpOnly: true, sameSite: 'lax', secure: config.secureCookies });
    reply.setCookie(DEVICE_COOKIE, value, {
      // Nur an die API schicken (Anmeldung, SSO-Rückleitung, Gast-Beitritt /api/chat/join/…). Lax statt Strict: Die
      // SSO-Rückleitung kommt als Navigation vom Anbieter – mit Strict fehlte dort das Cookie, und Einträge anderer
      // Konten dieses Browsers gingen verloren.
      path: DEVICE_COOKIE_PATH,
      httpOnly: true,
      sameSite: 'lax',
      secure: config.secureCookies,
      maxAge: DEVICE_MAX_AGE_S,
      signed: true,
    });
  },
};

export function lockedError(seconds: number, what = 'fehlgeschlagene Anmeldeversuche'): AppError {
  const min = Math.ceil(seconds / 60);
  return new AppError(
    429,
    'account_locked',
    `Zu viele ${what} – bitte in ${min === 1 ? 'einer Minute' : `${min} Minuten`} erneut versuchen`,
    { retryAfter: seconds },
  );
}
