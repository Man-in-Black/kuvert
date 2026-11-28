import type { FastifyInstance, FastifyReply } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';
import type { AppInfo, LoginResult, TwoFactorSetup, TwoFactorStatus } from '@kuvert/shared';
import { config } from '../config.js';
import { audit } from '../core/audit.js';
import { randomId } from '../core/crypto.js';
import { AppError, BadRequestError } from '../core/errors.js';
import type { ModuleContext } from '../core/module.js';
import { placesAvailable } from '../core/places.js';
import { policies } from '../core/policies.js';
import { finishSso, passwordLoginAllowed, resolveSsoUser, SSO_COOKIE, SsoError, ssoInfo, ssoLogoutUrl, ssoReady, startSso } from '../core/sso.js';
import { generateRecoveryCodes, generateSecret, otpauthUrl, verifyTotp } from '../core/totp.js';
import { sessions, toUser, users } from '../core/users.js';
import { parse } from './util.js';

const credentials = z.object({ email: z.string().email(), password: z.string().min(1) });
const registration = z.object({ email: z.string().email(), name: z.string().min(1).max(200), password: z.string().min(8) });

/** Kurzlebige Tickets zwischen Passwort- und 2FA-Schritt */
const loginTickets = new Map<string, { userId: string; created: number; attempts: number }>();
/** Noch nicht bestätigte 2FA-Geheimnisse während der Einrichtung */
const pendingSecrets = new Map<string, { secret: string; created: number }>();
setInterval(() => {
  const cutoff = Date.now() - 10 * 60_000;
  for (const [k, v] of loginTickets) if (v.created < cutoff) loginTickets.delete(k);
  for (const [k, v] of pendingSecrets) if (v.created < cutoff) pendingSecrets.delete(k);
}, 60_000).unref();

/** Prüft TOTP-Code oder Wiederherstellungscode */
function checkSecondFactor(userId: string, code: string): 'totp' | 'recovery' | null {
  const t = users.totp(userId);
  if (!t.enabled || !t.secret) return null;
  const counter = verifyTotp(t.secret, code, t.lastCounter);
  if (counter !== null) {
    users.setTotpCounter(userId, counter);
    return 'totp';
  }
  if (/[a-z0-9]{5}-?[a-z0-9]{5}/i.test(code.trim()) && users.consumeRecoveryCode(userId, code)) return 'recovery';
  return null;
}

/** Module, die Gäste nutzen dürfen */
const GUEST_MODULES = new Set(['chat', 'meet', 'notifications']);
/** Verbundene Chat-Dienste und Gast-Links für Anrufe gibt es für Gäste nicht */
const GUEST_HIDDEN_FEATURES = new Set(['chatBridges', 'meetGuests']);

/** Feature-Flags für Gäste: nur die der erlaubten Module, ohne verbundene Chat-Dienste */
function guestFeatures(ctx: ModuleContext): Record<string, boolean> {
  const f: Record<string, boolean> = {};
  for (const m of ctx.registry.listModules()) {
    if (!GUEST_MODULES.has(m.id)) continue;
    for (const feat of m.features ?? []) if (!GUEST_HIDDEN_FEATURES.has(feat)) f[feat] = true;
  }
  return f;
}

export async function authRoutes(app: FastifyInstance, ctx: ModuleContext) {
  app.get('/api/app', { config: { public: true } }, async (req): Promise<AppInfo> => {
    const user = sessions.resolve(req) ?? null;
    const p = policies.get();
    return {
      name: config.appName,
      version: config.version,
      setupRequired: users.count() === 0,
      allowRegistration: p.allowRegistration,
      user,
      // Gäste: nur Chat, Anrufe und Benachrichtigungen (Server sperrt alles andere ohnehin)
      modules: user?.isGuest ? ctx.registry.listModules().filter((m) => GUEST_MODULES.has(m.id)) : ctx.registry.listModules(),
      accountTypes: user && !user.isGuest ? ctx.registry.listAccountTypes().filter((t) => policies.accountTypeAllowed(t.type)) : [],
      features: user?.isGuest ? guestFeatures(ctx) : { ...ctx.registry.features(), ...(user && placesAvailable() ? { places: true } : {}) },
      vapidPublicKey: (ctx.kv.get<string>('push', 'vapidPublicKey') ?? config.vapid.publicKey) || null,
      publicUrl: config.publicUrl,
      policies: {
        require2fa: p.require2fa,
        usersCanCreateApiTokens: p.usersCanCreateApiTokens && !user?.isGuest,
        usersCanInviteGuests: !!user && !user.isGuest && (p.usersCanInviteGuests || user.isAdmin),
      },
      apiDocsUrl: '/api/docs',
      sso: ssoInfo(),
    };
  });

  /** Ersteinrichtung: erster Benutzer wird Administrator */
  app.post('/api/auth/setup', { config: { public: true } }, async (req, reply) => {
    if (users.count() > 0) throw new AppError(409, 'already_setup', 'Kuvert ist bereits eingerichtet');
    const body = parse(registration, req.body);
    const user = await users.create({ ...body, isAdmin: true });
    sessions.create(reply, req, user.id);
    audit.log('auth.setup', { req, actorId: user.id });
    return { user } satisfies LoginResult;
  });

  /** Schritt 1: Passwort. Mit aktiver 2FA folgt Schritt 2 (/api/auth/login/2fa). */
  app.post('/api/auth/login', { config: { public: true, rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply): Promise<LoginResult> => {
    const body = parse(credentials, req.body);
    const row = await users.verify(body.email, body.password);
    if (!row) {
      audit.log('auth.login_failed', { req, actorId: null, details: { email: body.email } });
      throw new AppError(401, 'invalid_credentials', 'E-Mail oder Passwort falsch');
    }
    if (!passwordLoginAllowed(row)) {
      audit.log('auth.login_failed', { req, actorId: row.id, details: { reason: 'sso_only' } });
      throw new AppError(403, 'password_login_disabled', 'Die Anmeldung mit Passwort ist abgeschaltet – bitte per SSO anmelden');
    }
    if (row.totp_enabled) {
      const ticket = randomId(24);
      loginTickets.set(ticket, { userId: row.id, created: Date.now(), attempts: 0 });
      return { twoFactorRequired: true, ticket };
    }
    sessions.create(reply, req, row.id);
    audit.log('auth.login', { req, actorId: row.id });
    return { user: toUser(row) };
  });

  app.post('/api/auth/login/2fa', { config: { public: true, rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply): Promise<LoginResult> => {
    const body = parse(z.object({ ticket: z.string(), code: z.string().min(6).max(20) }), req.body);
    const t = loginTickets.get(body.ticket);
    if (!t || t.created < Date.now() - 5 * 60_000) {
      loginTickets.delete(body.ticket);
      throw new AppError(401, 'ticket_expired', 'Anmeldung abgelaufen – bitte erneut mit Passwort anmelden');
    }
    const method = checkSecondFactor(t.userId, body.code);
    if (!method) {
      if (++t.attempts >= 5) loginTickets.delete(body.ticket);
      audit.log('auth.2fa_failed', { req, actorId: t.userId });
      throw new AppError(401, 'invalid_code', 'Code ungültig');
    }
    loginTickets.delete(body.ticket);
    sessions.create(reply, req, t.userId, { twoFactor: true });
    audit.log('auth.login', { req, actorId: t.userId, details: { twoFactor: method } });
    return { user: users.get(t.userId)! };
  });

  app.post('/api/auth/register', { config: { public: true, rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (!policies.get().allowRegistration || !passwordLoginAllowed(null)) throw new AppError(403, 'registration_disabled', 'Registrierung ist deaktiviert');
    const body = parse(registration, req.body);
    const user = await users.create(body);
    sessions.create(reply, req, user.id);
    audit.log('auth.register', { req, actorId: user.id });
    return { user } satisfies LoginResult;
  });

  /** Abmelden; bei SSO-Sitzungen ggf. mit Adresse zum Abmelden beim Anbieter */
  app.post('/api/auth/logout', { config: { public: true } }, async (req, reply) => {
    const sso = sessions.resolveWithId(req)?.sso ?? false;
    sessions.destroy(req, reply);
    const redirect = sso ? await ssoLogoutUrl() : null;
    return { ok: true, redirect };
  });

  /* ═════════════════════════════ SSO (OIDC) ═════════════════════════════ */

  const ssoFail = (reply: FastifyReply, code: string) => {
    reply.clearCookie(SSO_COOKIE, { path: '/api/auth/sso' });
    return reply.redirect(`/?sso_error=${encodeURIComponent(code)}`);
  };

  /** Leitet zum Anbieter weiter */
  app.get('/api/auth/sso/start', { config: { public: true, rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (!ssoReady()) return ssoFail(reply, 'unavailable');
    try {
      const { url, state } = await startSso();
      reply.setCookie(SSO_COOKIE, state, {
        path: '/api/auth/sso',
        httpOnly: true,
        sameSite: 'lax',
        secure: config.secureCookies,
        maxAge: 600,
        signed: true,
      });
      return reply.redirect(url);
    } catch (err) {
      req.log.error({ err }, 'SSO: Anbieter nicht erreichbar');
      return ssoFail(reply, 'unreachable');
    }
  });

  /** Rückkehr vom Anbieter */
  app.get('/api/auth/sso/callback', { config: { public: true, rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    if (!ssoReady()) return ssoFail(reply, 'unavailable');
    if (q.error) {
      audit.log('auth.sso_failed', { req, actorId: null, details: { reason: q.error, description: q.error_description?.slice(0, 200) } });
      return ssoFail(reply, q.error === 'access_denied' ? 'denied' : 'failed');
    }
    if (!q.code || !q.state) return ssoFail(reply, 'state');
    const raw = req.cookies[SSO_COOKIE];
    const unsigned = raw ? req.unsignCookie(raw) : undefined;
    try {
      const identity = await finishSso({ code: q.code, state: q.state, cookieState: unsigned?.valid ? (unsigned.value ?? undefined) : undefined });
      const { row, created, linked } = await resolveSsoUser(identity);
      reply.clearCookie(SSO_COOKIE, { path: '/api/auth/sso' });
      sessions.create(reply, req, row.id, { sso: true });
      if (created) audit.log('auth.sso_user_created', { req, actorId: row.id });
      if (linked) audit.log('auth.sso_linked', { req, actorId: row.id, details: { emailVerified: identity.emailVerified } });
      audit.log('auth.login', { req, actorId: row.id, details: { sso: true } });
      return reply.redirect('/');
    } catch (err) {
      const code = err instanceof SsoError ? err.code : 'failed';
      if (!(err instanceof SsoError) || code === 'failed') req.log.warn({ err }, 'SSO-Anmeldung fehlgeschlagen');
      audit.log('auth.sso_failed', { req, actorId: null, details: { reason: code, message: (err as Error).message?.slice(0, 200) } });
      return ssoFail(reply, code);
    }
  });

  app.get('/api/auth/me', async (req) => req.user);

  app.post('/api/auth/password', async (req) => {
    const body = parse(z.object({ current: z.string(), next: z.string().min(8) }), req.body);
    if (!(await users.checkPassword(req.user.id, body.current))) throw new AppError(400, 'invalid_password', 'Aktuelles Passwort ist falsch');
    if (body.current === body.next) throw new BadRequestError('Das neue Passwort muss sich vom alten unterscheiden');
    await users.setPassword(req.user.id, body.next, { keepSessionRawId: req.auth.type === 'session' ? req.auth.sessionId : undefined });
    audit.log('auth.password_changed', { req });
    return { ok: true };
  });

  /* ═════════════════════════════ Zwei-Faktor ═════════════════════════════ */

  app.get('/api/auth/2fa', async (req): Promise<TwoFactorStatus> => {
    const t = users.totp(req.user.id);
    return { enabled: t.enabled, recoveryCodesLeft: t.recovery.length, required: policies.get().require2fa };
  });

  /** Neues Geheimnis + QR-Code erzeugen (noch nicht aktiv) */
  app.post('/api/auth/2fa/setup', async (req): Promise<TwoFactorSetup> => {
    if (users.totp(req.user.id).enabled) throw new BadRequestError('2FA ist bereits aktiv – zuerst deaktivieren');
    const secret = generateSecret();
    pendingSecrets.set(req.user.id, { secret, created: Date.now() });
    const url = otpauthUrl(secret, req.user.email, config.appName);
    const qrSvg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    return { secret, otpauthUrl: url, qrSvg };
  });

  /** Einrichtung mit erstem Code bestätigen → Wiederherstellungscodes (einmalig sichtbar) */
  app.post('/api/auth/2fa/enable', async (req) => {
    const body = parse(z.object({ code: z.string() }), req.body);
    const pending = pendingSecrets.get(req.user.id);
    if (!pending) throw new BadRequestError('Bitte die Einrichtung neu starten');
    const counter = verifyTotp(pending.secret, body.code);
    if (counter === null) throw new AppError(400, 'invalid_code', 'Code ungültig – Uhrzeit des Geräts prüfen');
    const codes = generateRecoveryCodes();
    users.enableTotp(req.user.id, pending.secret, codes);
    users.setTotpCounter(req.user.id, counter);
    pendingSecrets.delete(req.user.id);
    audit.log('auth.2fa_enabled', { req });
    return { ok: true, recoveryCodes: codes };
  });

  app.post('/api/auth/2fa/disable', async (req) => {
    const body = parse(z.object({ password: z.string(), code: z.string().optional() }), req.body);
    if (policies.get().require2fa) throw new AppError(403, 'policy', '2FA ist per Richtlinie vorgeschrieben und kann nicht deaktiviert werden');
    if (!(await users.checkPassword(req.user.id, body.password))) throw new AppError(400, 'invalid_password', 'Passwort ist falsch');
    users.disableTotp(req.user.id);
    audit.log('auth.2fa_disabled', { req });
    return { ok: true };
  });

  app.post('/api/auth/2fa/recovery-codes', async (req) => {
    const body = parse(z.object({ code: z.string() }), req.body);
    if (!checkSecondFactor(req.user.id, body.code)) throw new AppError(400, 'invalid_code', 'Code ungültig');
    const codes = generateRecoveryCodes();
    users.setRecoveryCodes(req.user.id, codes);
    audit.log('auth.2fa_recovery_regenerated', { req });
    return { recoveryCodes: codes };
  });
}
