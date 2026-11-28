import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  DEFAULT_USER_SETTINGS,
  type AdminUser,
  type ApiScope,
  type SessionInfo,
  type User,
  type UserProfile,
  type UserSettings,
} from '@kuvert/shared';
import { config } from '../config.js';
import { getDb } from './db.js';
import { decrypt, encrypt, hashPassword, randomId, uuid, verifyPassword } from './crypto.js';
import { AppError, BadRequestError, NotFoundError } from './errors.js';
import { policies } from './policies.js';
import { hashCode } from './totp.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Angemeldeter Benutzer – auf allen nicht-öffentlichen /api-Routen gesetzt */
    user: User;
    /** Art der Anmeldung: Sitzung (Browser) oder API-Token */
    auth: { type: 'session'; sessionId: string } | { type: 'token'; tokenId: string; scopes: ApiScope[] };
  }
  interface FastifyContextConfig {
    /** Route ohne Login erreichbar */
    public?: boolean;
  }
}

export const SESSION_COOKIE = 'kuvert_session';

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
           (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')) AS session_count
         FROM users u ORDER BY u.created_at`,
      )
      .all() as (UserRow & { account_count: number; session_count: number })[];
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
  }): Promise<User> {
    if (!input.email || !input.password) throw new BadRequestError('E-Mail und Passwort erforderlich');
    if (input.password.length < 8) throw new BadRequestError('Das Passwort muss mindestens 8 Zeichen haben');
    const exists = getDb().prepare('SELECT 1 FROM users WHERE email = ?').get(input.email.trim());
    if (exists) throw new AppError(409, 'exists', 'Ein Benutzer mit dieser E-Mail existiert bereits');
    const id = uuid();
    getDb()
      .prepare('INSERT INTO users (id, email, name, password_hash, is_admin, must_change_password, is_guest, invited_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        id,
        input.email.trim(),
        input.name?.trim() || input.email,
        await hashPassword(input.password),
        input.isAdmin && !input.isGuest ? 1 : 0,
        input.mustChangePassword ? 1 : 0,
        input.isGuest ? 1 : 0,
        input.isGuest ? (input.invitedBy ?? null) : null,
      );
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

  /** Legt einen Benutzer für eine SSO-Anmeldung an – mit zufälligem, unbekanntem Passwort */
  async createSso(input: { email: string; name: string; subject: string; isAdmin: boolean }): Promise<UserRow> {
    const user = await this.create({ email: input.email, name: input.name, password: randomId(32), isAdmin: input.isAdmin });
    this.linkSso(user.id, input.subject);
    return this.require(user.id);
  },

  setAdmin(id: string, isAdmin: boolean) {
    getDb().prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(isAdmin ? 1 : 0, id);
  },

  /** Prüft E-Mail + Passwort. Deaktivierte Benutzer werden mit Fehler abgewiesen. */
  async verify(email: string, password: string): Promise<UserRow | undefined> {
    const r = getDb().prepare('SELECT * FROM users WHERE email = ?').get(email?.trim()) as UserRow | undefined;
    if (!r) {
      await hashPassword(password || 'x'); // Timing angleichen
      return undefined;
    }
    if (!(await verifyPassword(password, r.password_hash))) return undefined;
    if (r.disabled) throw new AppError(403, 'user_disabled', 'Dieses Benutzerkonto ist deaktiviert');
    return r;
  },

  async checkPassword(id: string, password: string): Promise<boolean> {
    const r = row(id);
    return !!r && (await verifyPassword(password, r.password_hash));
  },

  async setPassword(id: string, password: string, opts: { mustChange?: boolean; keepSessionRawId?: string } = {}) {
    if (password.length < 8) throw new BadRequestError('Das Passwort muss mindestens 8 Zeichen haben');
    getDb()
      .prepare('UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?')
      .run(await hashPassword(password), opts.mustChange ? 1 : 0, id);
    // Alle anderen Sitzungen beenden
    getDb().prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(id, opts.keepSessionRawId ?? '');
  },

  update(id: string, patch: { name?: string; email?: string; isAdmin?: boolean; disabled?: boolean; isGuest?: boolean }) {
    const r = this.require(id);
    if (patch.email && patch.email.trim().toLowerCase() !== r.email.toLowerCase()) {
      const exists = getDb().prepare('SELECT 1 FROM users WHERE email = ? AND id != ?').get(patch.email.trim(), id);
      if (exists) throw new AppError(409, 'exists', 'Diese E-Mail wird bereits verwendet');
    }
    // Gast und Admin schließen sich aus: wer zum Gast wird, verliert Adminrechte und umgekehrt
    const guest = patch.isGuest === undefined ? (patch.isAdmin ? 0 : r.is_guest) : patch.isGuest ? 1 : 0;
    const admin = guest ? 0 : patch.isAdmin === undefined ? r.is_admin : patch.isAdmin ? 1 : 0;
    getDb()
      .prepare('UPDATE users SET name = ?, email = ?, is_admin = ?, disabled = ?, is_guest = ? WHERE id = ?')
      .run(
        patch.name?.trim() || r.name,
        patch.email?.trim() || r.email,
        admin,
        patch.disabled === undefined ? r.disabled : patch.disabled ? 1 : 0,
        guest,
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
    getDb().prepare('UPDATE users SET settings_json = ? WHERE id = ?').run(JSON.stringify(next), id);
    return next;
  },
};

/* ───────────────────────────── Sessions ───────────────────────────── */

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

const publicSessionId = (raw: string) => crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
const lastTouch = new Map<string, number>();

export const sessions = {
  create(reply: FastifyReply, req: FastifyRequest, userId: string, opts: { twoFactor?: boolean; sso?: boolean } = {}) {
    const id = randomId(32);
    const days = policies.get().sessionDays || config.sessionDays;
    const expires = new Date(Date.now() + days * 86_400_000);
    getDb()
      .prepare('INSERT INTO sessions (id, user_id, expires_at, user_agent, ip, last_seen, two_factor, sso) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        id,
        userId,
        expires.toISOString(),
        req.headers['user-agent'] ?? null,
        req.ip ?? null,
        new Date().toISOString(),
        opts.twoFactor ? 1 : 0,
        opts.sso ? 1 : 0,
      );
    users.touchLogin(userId);
    reply.setCookie(SESSION_COOKIE, id, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: config.secureCookies,
      expires,
      signed: true,
    });
    return id;
  },

  rawId(req: FastifyRequest): string | undefined {
    const raw = req.cookies[SESSION_COOKIE];
    if (!raw) return undefined;
    const unsigned = req.unsignCookie(raw);
    return unsigned.valid && unsigned.value ? unsigned.value : undefined;
  },

  /** Benutzer + Sitzungs-ID aus dem Cookie (aktualisiert "zuletzt gesehen" höchstens alle 5 Min.) */
  resolveWithId(req: FastifyRequest): { user: User; sessionId: string; sso: boolean } | undefined {
    const id = this.rawId(req);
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

  list(userId: string, currentRawId?: string): SessionInfo[] {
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
      current: s.id === currentRawId,
      twoFactor: !!s.two_factor,
    }));
  },

  revoke(userId: string, publicId: string): boolean {
    const rows = getDb().prepare('SELECT id FROM sessions WHERE user_id = ?').all(userId) as { id: string }[];
    const match = rows.find((r) => publicSessionId(r.id) === publicId);
    if (!match) return false;
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run(match.id);
    return true;
  },

  /** Beendet alle per SSO entstandenen Sitzungen eines Benutzers */
  revokeSso(userId: string) {
    getDb().prepare('DELETE FROM sessions WHERE user_id = ? AND sso = 1').run(userId);
  },

  revokeAll(userId: string, exceptRawId?: string) {
    getDb().prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(userId, exceptRawId ?? '');
  },

  activeCount(): number {
    return (getDb().prepare(`SELECT COUNT(*) AS n FROM sessions WHERE expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')`).get() as { n: number }).n;
  },

  destroy(req: FastifyRequest, reply: FastifyReply) {
    const id = this.rawId(req);
    if (id) getDb().prepare('DELETE FROM sessions WHERE id = ?').run(id);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
  },

  cleanup() {
    getDb().prepare(`DELETE FROM sessions WHERE expires_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`).run();
  },
};
