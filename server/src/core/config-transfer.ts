/**
 * Export und Import der Konfiguration.
 *
 *  - Benutzer sichern ihre eigenen Einstellungen, Konten, Signaturen … (scope "user"),
 *  - Administratoren zusätzlich die Systemkonfiguration (scope "system") und alle Benutzer mit deren Abschnitten.
 *
 * Abschnitte stellen der Kern (routes/config-sections.ts) und die Module (`configSections`) bereit. Jeder Abschnitt
 * liefert lesbare Daten und getrennt davon seine Zugangsdaten (Passwörter, Tokens, Schlüssel). Zugangsdaten landen nur
 * mit Passphrase in der Datei – verschlüsselt (scrypt + AES-256-GCM) in einem gemeinsamen Block `secrets`.
 *
 * Import-Grundsätze:
 *  - ergänzt und überschreibt, löscht aber nie etwas,
 *  - ein Geheimnis wird nur zusammen mit dem Ziel übernommen, für das es exportiert wurde; fehlen die Zugangsdaten,
 *    bleiben vorhandene unverändert und Einträge, die ohne sie nicht funktionieren, werden übersprungen,
 *  - fremde Datensätze (anderer Benutzer, gleiche ID) werden nie überschrieben – der Eintrag bekommt eine neue ID.
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import {
  cleanDisplayName,
  CONFIG_FILE_FORMAT,
  CONFIG_FILE_VERSION,
  type ConfigFile,
  type ConfigFileUser,
  type ConfigImportResult,
  type ConfigImportSectionResult,
  type ConfigImportUserResult,
  type ConfigKind,
  type ConfigSecretsBlock,
  type ConfigSectionInfo,
  type User,
} from '@kuvert/shared';
import { config } from '../config.js';
import { getDb, kv } from './db.js';
import { decrypt, encrypt, hashPassword, uuid } from './crypto.js';
import { AppError, BadRequestError } from './errors.js';
import type { ModuleContext } from './module.js';
import { users } from './users.js';

/* ═════════════════════════════ Abschnitte ═════════════════════════════ */

export interface SectionPayload {
  /** Lesbarer Teil (landet unverschlüsselt in der Datei) */
  data: unknown;
  /** Zugangsdaten (nur mit Passphrase, verschlüsselt) */
  secrets?: unknown;
}

export interface ConfigExportContext {
  /** Benutzerabschnitte: Benutzer, dessen Konfiguration exportiert wird */
  userId: string;
  /** Benutzer-ID → E-Mail (Systemabschnitte, die auf Benutzer verweisen) */
  emailOf(userId: string): string | undefined;
  app: ModuleContext;
}

export interface ConfigImportContext {
  /** Benutzerabschnitte: Zielbenutzer; Systemabschnitte: importierender Admin */
  userId: string;
  /** Gesamtimport durch die Administration (Benutzer-Richtlinien wie Kontotypen gelten dann nicht) */
  byAdmin: boolean;
  /** Zugangsdaten aus der Datei liegen vor */
  withSecrets: boolean;
  app: ModuleContext;
  warn(message: string): void;
  /** Alte → neue IDs (Konten, Signaturen …) für Verweise in später importierten Abschnitten */
  idMap: Map<string, string>;
  /** E-Mail → Benutzer-ID auf dieser Instanz */
  userIdByEmail(email: string): string | undefined;
  /** Einstellung wirkt erst nach einem Neustart */
  restartRequired(): void;
}

export interface ConfigSection {
  /** Eindeutig, z. B. "signatures" oder "paperless.admin" */
  id: string;
  label: string;
  scope: 'system' | 'user';
  /** Benutzerabschnitt, den nur die Administration setzt (z. B. 3CX-Nebenstelle) – nur im Gesamt-Export */
  adminOnly?: boolean;
  /** Reihenfolge beim Import (Konten vor Signaturen …) */
  order: number;
  hasSecrets?: boolean;
  /** undefined = nichts zu exportieren */
  export(ctx: ConfigExportContext): SectionPayload | undefined;
  import(payload: SectionPayload, ctx: ConfigImportContext): void | Promise<void>;
}

/* ═════════════════════════════ Hilfen für Abschnitte ═════════════════════════════ */

/** Entschlüsseln, ohne bei geändertem APP_SECRET abzubrechen */
export function tryDecrypt(enc: string | null | undefined): string | null {
  if (!enc) return null;
  try {
    return decrypt(enc);
  } catch {
    return null;
  }
}

/** Daten eines Abschnitts prüfen; Fehler mit verständlicher Meldung */
export function parseSection<T extends z.ZodTypeAny>(schema: T, data: unknown, label: string): z.infer<T> {
  const r = schema.safeParse(data);
  if (!r.success) {
    const issue = r.error.issues[0];
    throw new BadRequestError(`${label}: ungültige Daten (${issue?.path.join('.') || 'Wurzel'}: ${issue?.message ?? 'unbekannt'})`);
  }
  return r.data;
}

const scalar = z.union([z.string().max(2_000_000), z.number(), z.boolean(), z.null()]);

/** Gleiche Origin (Schema, Host, Port)? Ungültige Adressen gelten als verschieden. */
export function sameOriginUrl(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  try {
    return new URL(a.replace(/^ws(s?):/i, 'http$1:')).origin === new URL(b.replace(/^ws(s?):/i, 'http$1:')).origin;
  } catch {
    return false;
  }
}

export interface UserTableSpec {
  id: string;
  label: string;
  order: number;
  adminOnly?: boolean;
  /** Fester Tabellenname (nie aus der Datei) */
  table: string;
  /** Konfliktziel des Upserts: ["user_id"] (eine Zeile je Benutzer), ["id"] (eigene ID) oder zusammengesetzt */
  conflict: string[];
  /** Klartext-Spalten (ohne user_id) */
  columns: string[];
  /** Verschlüsselte Spalten (*_enc) – landen entschlüsselt im Secrets-Block */
  secretColumns?: string[];
  /**
   * true: Zeilen lassen sich auch ohne Zugangsdaten importieren (neue Zeilen ohne, bestehende behalten ihre).
   * Standard false: ohne Zugangsdaten wird die Zeile übersprungen – sonst ließe sich ein gespeichertes Geheimnis
   * über eine geänderte Adresse an einen anderen Server lenken.
   */
  secretsOptional?: boolean;
  maxRows?: number;
  /**
   * Bei eigener ID: Spalten, über die ein vorhandener eigener Eintrag erkannt wird, wenn die ID hier einem anderen
   * Benutzer gehört (z. B. Name einer Signatur) – sonst entstünde bei jedem erneuten Import ein Duplikat.
   */
  naturalKey?: string[];
  /** Zeile prüfen/anpassen; Rückgabe Text = Zeile überspringen (Warnung) */
  prepare?(row: Record<string, unknown>, ctx: ConfigImportContext): string | null | void;
  afterImport?(userId: string, ctx: ConfigImportContext): void;
}

/**
 * Abschnitt für eine modul-eigene Tabelle mit Spalte user_id. Spalten stehen fest im Code; aus der Datei werden
 * nur diese gelesen und nur skalare Werte übernommen.
 */
export function userTableSection(spec: UserTableSpec): ConfigSection {
  const secretCols = spec.secretColumns ?? [];
  const cols = spec.columns;
  const hasId = spec.conflict.includes('id');
  return {
    id: spec.id,
    label: spec.label,
    scope: 'user',
    adminOnly: spec.adminOnly,
    order: spec.order,
    hasSecrets: secretCols.length > 0,
    export({ userId }) {
      const rows = getDb()
        .prepare(`SELECT ${[...cols, ...secretCols].join(', ')} FROM ${spec.table} WHERE user_id = ?`)
        .all(userId) as Record<string, unknown>[];
      if (!rows.length) return undefined;
      const data = rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null])));
      if (!secretCols.length) return { data };
      const secrets = rows.map((r) => {
        const out: Record<string, string | null> = {};
        for (const c of secretCols) {
          const enc = r[c] as string | null;
          const plain = tryDecrypt(enc);
          if (enc && plain === null) return null; // nicht entschlüsselbar → Zeile gilt als ohne Zugangsdaten
          out[c] = plain;
        }
        return out;
      });
      return { data, secrets };
    },
    import(payload, ctx) {
      const rows = parseSection(z.array(z.record(z.string(), scalar)).max(spec.maxRows ?? 1000), payload.data, spec.label);
      const secrets = Array.isArray(payload.secrets) ? (payload.secrets as unknown[]) : [];
      const db = getDb();
      let skippedSecrets = 0;
      let skippedLimit = 0;
      const conflictCols = spec.conflict;
      const existsSql = `SELECT user_id FROM ${spec.table} WHERE ${conflictCols.map((c) => `${c} = ?`).join(' AND ')}`;
      db.transaction(() => {
        rows.forEach((raw, i) => {
          const row: Record<string, unknown> = {};
          for (const c of cols) row[c] = raw[c] ?? null;
          const sec = secrets[i] && typeof secrets[i] === 'object' ? (secrets[i] as Record<string, unknown>) : null;
          const secretValues = sec && secretCols.every((c) => sec[c] === null || typeof sec[c] === 'string') ? sec : null;
          if (secretCols.length && !secretValues && !spec.secretsOptional) {
            skippedSecrets++;
            return;
          }
          const problem = spec.prepare?.(row, ctx);
          if (typeof problem === 'string') {
            ctx.warn(problem);
            return;
          }
          // Gleiche ID bei einem anderen Benutzer → nie überschreiben, sondern neue ID
          if (hasId) {
            const oldId = String(row.id ?? '');
            const owner = oldId ? (db.prepare(`SELECT user_id FROM ${spec.table} WHERE id = ?`).get(oldId) as { user_id: string } | undefined) : undefined;
            if (!oldId || (owner && owner.user_id !== ctx.userId)) {
              const nk = spec.naturalKey;
              const own = nk?.length
                ? (db
                    .prepare(`SELECT id FROM ${spec.table} WHERE user_id = ? AND ${nk.map((c) => `${c} IS ?`).join(' AND ')}`)
                    .get(ctx.userId, ...nk.map((c) => normalizeScalar(row[c]))) as { id: string } | undefined)
                : undefined;
              row.id = own?.id ?? uuid();
              if (oldId) ctx.idMap.set(oldId, row.id as string);
            }
          }
          const keyValues = conflictCols.map((c) => (c === 'user_id' ? ctx.userId : row[c]));
          const exists = !!db.prepare(existsSql).get(...keyValues);
          if (!exists && spec.maxRows) {
            const { n } = db.prepare(`SELECT COUNT(*) AS n FROM ${spec.table} WHERE user_id = ?`).get(ctx.userId) as { n: number };
            if (n >= spec.maxRows) {
              skippedLimit++;
              return;
            }
          }
          const writeSecrets = secretValues ? secretCols : [];
          const insertCols = ['user_id', ...cols, ...writeSecrets];
          const values = [
            ctx.userId,
            ...cols.map((c) => normalizeScalar(row[c])),
            ...writeSecrets.map((c) => (secretValues![c] ? encrypt(String(secretValues![c])) : null)),
          ];
          const updates = [...cols, ...writeSecrets].filter((c) => !conflictCols.includes(c));
          const sql =
            `INSERT INTO ${spec.table} (${insertCols.join(', ')}) VALUES (${insertCols.map(() => '?').join(', ')}) ` +
            `ON CONFLICT(${conflictCols.join(', ')}) DO ` +
            (updates.length
              ? `UPDATE SET ${updates.map((c) => `${c} = excluded.${c}`).join(', ')} WHERE ${spec.table}.user_id = excluded.user_id`
              : 'NOTHING');
          try {
            db.prepare(sql).run(...values);
          } catch (err) {
            ctx.warn(`Eintrag übersprungen: ${(err as Error).message}`);
          }
        });
      })();
      if (skippedSecrets) ctx.warn(`${skippedSecrets} Eintrag/Einträge ohne Zugangsdaten übersprungen (Export ohne Passphrase)`);
      if (skippedLimit) ctx.warn(`${skippedLimit} Eintrag/Einträge übersprungen: Höchstzahl (${spec.maxRows}) erreicht`);
      spec.afterImport?.(ctx.userId, ctx);
    },
  };
}

const normalizeScalar = (v: unknown) => (typeof v === 'boolean' ? (v ? 1 : 0) : (v ?? null));

/** Abschnitt für einen Eintrag im KV-Speicher (Admin-Konfiguration eines Moduls ohne Geheimnisse) */
export function kvSection<T extends z.ZodTypeAny>(spec: {
  id: string;
  label: string;
  order: number;
  kvScope: string;
  key: string;
  schema: T;
  /** Statt kv.set (z. B. mit Normalisierung) */
  apply?(value: z.infer<T>, ctx: ConfigImportContext): void;
}): ConfigSection {
  return {
    id: spec.id,
    label: spec.label,
    scope: 'system',
    order: spec.order,
    export() {
      const v = kv.get<unknown>(spec.kvScope, spec.key);
      return v === undefined ? undefined : { data: v };
    },
    import(payload, ctx) {
      const v = parseSection(spec.schema, payload.data, spec.label);
      if (spec.apply) spec.apply(v, ctx);
      else kv.set(spec.kvScope, spec.key, v);
    },
  };
}

/* ═════════════════════════════ Verschlüsselung der Zugangsdaten ═════════════════════════════ */

const SCRYPT_N = 1 << 15;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
export const PASSPHRASE_MIN = 10;

function deriveKey(passphrase: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    crypto.scrypt(passphrase.normalize('NFC'), salt, 32, { N: n, r, p, maxmem: 256 * n * r }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

const aad = (kind: ConfigKind) => Buffer.from(`${CONFIG_FILE_FORMAT}:${CONFIG_FILE_VERSION}:${kind}`);

async function seal(value: unknown, passphrase: string, kind: ConfigKind): Promise<ConfigSecretsBlock> {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = await deriveKey(passphrase, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(kind));
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return {
    alg: 'scrypt-aes-256-gcm',
    n: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

const secretsBlockSchema = z.object({
  alg: z.literal('scrypt-aes-256-gcm'),
  // Obergrenzen, damit eine präparierte Datei den Server nicht mit scrypt lahmlegt
  n: z.number().int().min(1 << 14).max(1 << 17),
  r: z.number().int().min(1).max(16),
  p: z.number().int().min(1).max(4),
  salt: z.string().max(200),
  iv: z.string().max(100),
  tag: z.string().max(100),
  data: z.string(),
});

async function open(block: ConfigSecretsBlock, passphrase: string, kind: ConfigKind): Promise<SecretsPayload> {
  const b = parseSection(secretsBlockSchema, block, 'Zugangsdaten');
  if (b.n & (b.n - 1)) throw new BadRequestError('Zugangsdaten: ungültige Parameter');
  const key = await deriveKey(passphrase, Buffer.from(b.salt, 'base64'), b.n, b.r, b.p);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(b.iv, 'base64'));
    decipher.setAAD(aad(kind));
    decipher.setAuthTag(Buffer.from(b.tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(b.data, 'base64')), decipher.final()]).toString('utf8');
    return JSON.parse(plain) as SecretsPayload;
  } catch {
    throw new AppError(400, 'invalid_passphrase', 'Die Passphrase ist falsch oder die Datei wurde verändert');
  }
}

/* ═════════════════════════════ Benutzer (Gesamt-Export) ═════════════════════════════ */

interface UserLoginSecrets {
  passwordHash?: string;
  totpSecret?: string | null;
  totpEnabled?: boolean;
  recoveryCodes?: string[];
  ssoSubject?: string | null;
}

/**
 * Passwort-Hash aus der Datei nur im eigenen Format mit üblichen Kostenparametern – verifyPassword übernimmt N/r/p
 * aus dem Hash, ein präparierter Wert könnte sonst jede Anmeldung extrem teuer machen.
 */
const PASSWORD_HASH = /^scrypt\$(16384|32768|65536)\$8\$1\$[A-Za-z0-9+/]{2,64}={0,2}\$[A-Za-z0-9+/]{2,200}={0,2}$/;

interface SecretsPayload {
  sections?: Record<string, unknown>;
  /** Schlüssel: Benutzer-ID der Quell-Instanz */
  users?: Record<string, { login?: UserLoginSecrets; sections?: Record<string, unknown> }>;
}

interface UserRowLite {
  id: string;
  email: string;
  name: string;
  is_admin: number;
  disabled: number;
  must_change_password: number;
  email_self_set: number;
  password_hash: string;
  totp_secret_enc: string | null;
  totp_enabled: number;
  recovery_codes_json: string;
  sso_subject: string | null;
}

/* ═════════════════════════════ Ablauf ═════════════════════════════ */

const fileSchema = z.object({
  format: z.literal(CONFIG_FILE_FORMAT),
  version: z.number().int().min(1),
  kind: z.enum(['user', 'system']),
  exportedAt: z.string().max(100),
  kuvertVersion: z.string().max(100).optional(),
  exportedBy: z.string().max(300).optional(),
  labels: z.record(z.string(), z.string().max(300)).optional(),
  sections: z.record(z.string().max(100), z.unknown()),
  users: z
    .array(
      z.object({
        id: z.string().min(1).max(100),
        email: z.string().max(254).email(),
        name: z.string().max(200),
        isAdmin: z.boolean(),
        disabled: z.boolean(),
        mustChangePassword: z.boolean().optional(),
        emailSelfSet: z.boolean().optional(),
        sections: z.record(z.string().max(100), z.unknown()),
      }),
    )
    .max(10_000)
    .optional(),
  secrets: z.unknown().optional(),
});

export class ConfigTransfer {
  constructor(
    private app: ModuleContext,
    private all: () => ConfigSection[],
    /** Benutzer wurde durch den Import gesperrt – Zugang wie im Admin-Bereich entziehen (Tokens, Webhooks, Verbindungen) */
    private onUserDisabled: (userId: string) => Promise<void>,
  ) {}

  private sorted(scope: 'system' | 'user', opts: { includeAdminOnly: boolean }): ConfigSection[] {
    return this.all()
      .filter((s) => s.scope === scope && (opts.includeAdminOnly || !s.adminOnly))
      .sort((a, b) => a.order - b.order);
  }

  sections(scope: 'system' | 'user', includeAdminOnly = false): ConfigSectionInfo[] {
    return this.sorted(scope, { includeAdminOnly }).map((s) => ({ id: s.id, label: s.label, hasSecrets: !!s.hasSecrets }));
  }

  /* ───────────── Export ───────────── */

  async export(opts: { kind: ConfigKind; actor: User; sections?: string[]; includeUsers?: boolean; passphrase?: string }): Promise<ConfigFile> {
    const withSecrets = !!opts.passphrase;
    if (withSecrets && opts.passphrase!.length < PASSPHRASE_MIN) {
      throw new BadRequestError(`Die Passphrase muss mindestens ${PASSPHRASE_MIN} Zeichen haben`);
    }
    const wanted = opts.sections?.length ? new Set(opts.sections) : null;
    const emails = new Map((getDb().prepare('SELECT id, email FROM users').all() as { id: string; email: string }[]).map((r) => [r.id, r.email]));
    const emailOf = (id: string) => emails.get(id);
    const labels: Record<string, string> = {};
    const secrets: SecretsPayload = { sections: {} };

    const run = (s: ConfigSection, userId: string, target: Record<string, unknown>, secretTarget: Record<string, unknown>) => {
      const p = s.export({ userId, emailOf, app: this.app });
      if (!p || p.data === undefined) return;
      target[s.id] = p.data;
      labels[s.id] = s.label;
      if (withSecrets && p.secrets !== undefined) secretTarget[s.id] = p.secrets;
    };

    const sections: Record<string, unknown> = {};
    const scope = opts.kind === 'user' ? 'user' : 'system';
    for (const s of this.sorted(scope, { includeAdminOnly: false })) {
      if (wanted && !wanted.has(s.id)) continue;
      run(s, opts.actor.id, sections, secrets.sections!);
    }

    let users: ConfigFileUser[] | undefined;
    if (opts.kind === 'system' && opts.includeUsers) {
      users = [];
      secrets.users = {};
      const userSections = this.sorted('user', { includeAdminOnly: true });
      const rows = getDb().prepare('SELECT * FROM users WHERE is_guest = 0 ORDER BY created_at').all() as UserRowLite[];
      for (const r of rows) {
        const u: ConfigFileUser = {
          id: r.id,
          email: r.email,
          name: r.name,
          isAdmin: !!r.is_admin,
          disabled: !!r.disabled,
          mustChangePassword: !!r.must_change_password,
          emailSelfSet: !!r.email_self_set,
          sections: {},
        };
        const userSecrets: Record<string, unknown> = {};
        for (const s of userSections) run(s, r.id, u.sections, userSecrets);
        users.push(u);
        if (withSecrets) {
          secrets.users[r.id] = {
            login: {
              passwordHash: r.password_hash,
              totpSecret: tryDecrypt(r.totp_secret_enc),
              totpEnabled: !!r.totp_enabled,
              recoveryCodes: JSON.parse(r.recovery_codes_json || '[]') as string[],
              ssoSubject: r.sso_subject,
            },
            sections: userSecrets,
          };
        }
      }
    }

    return {
      format: CONFIG_FILE_FORMAT,
      version: CONFIG_FILE_VERSION,
      kind: opts.kind,
      exportedAt: new Date().toISOString(),
      kuvertVersion: config.version,
      exportedBy: opts.actor.email,
      labels,
      sections,
      ...(users ? { users } : {}),
      secrets: withSecrets ? await seal(secrets, opts.passphrase!, opts.kind) : null,
    };
  }

  /* ───────────── Import ───────────── */

  async import(
    rawFile: unknown,
    opts: { kind: ConfigKind; actor: User; sections?: string[]; includeUsers?: boolean; passphrase?: string },
  ): Promise<ConfigImportResult> {
    const file = parseSection(fileSchema, rawFile, 'Datei');
    if (file.version > CONFIG_FILE_VERSION) {
      throw new BadRequestError(`Die Datei stammt aus einer neueren Kuvert-Version (Format ${file.version}) – bitte Kuvert aktualisieren`);
    }
    if (file.kind !== opts.kind) {
      throw new BadRequestError(
        opts.kind === 'user'
          ? 'Das ist eine Systemsicherung – sie lässt sich nur im Admin-Bereich importieren'
          : 'Das ist eine persönliche Sicherung – sie lässt sich nur unter Einstellungen → Sichern & Übertragen importieren',
      );
    }
    let secrets: SecretsPayload = {};
    if (file.secrets && opts.passphrase) secrets = await open(file.secrets as ConfigSecretsBlock, opts.passphrase, file.kind);
    const withSecrets = !!(file.secrets && opts.passphrase);
    const wanted = opts.sections?.length ? new Set(opts.sections) : null;
    let restart = false;

    const byEmail = () =>
      new Map((getDb().prepare('SELECT id, email FROM users').all() as { id: string; email: string }[]).map((r) => [r.email.toLowerCase(), r.id]));
    let emailIndex = byEmail();

    const runSections = async (
      scope: 'system' | 'user',
      userId: string,
      data: Record<string, unknown>,
      secretData: Record<string, unknown> | undefined,
      byAdmin: boolean,
      filter: Set<string> | null,
    ): Promise<ConfigImportSectionResult[]> => {
      const results: ConfigImportSectionResult[] = [];
      const known = this.sorted(scope, { includeAdminOnly: byAdmin });
      const idMap = new Map<string, string>();
      for (const id of Object.keys(data)) {
        if (filter && !filter.has(id)) continue;
        if (!known.some((s) => s.id === id)) {
          const label = file.labels?.[id] ?? id;
          results.push({ id, label, status: 'error', message: 'Wird hier nicht unterstützt (Modul nicht aktiv?) – übersprungen', warnings: [] });
        }
      }
      for (const s of known) {
        if (!(s.id in data) || (filter && !filter.has(s.id))) continue;
        const warnings: string[] = [];
        const ctx: ConfigImportContext = {
          userId,
          byAdmin,
          withSecrets,
          app: this.app,
          warn: (m) => warnings.push(m),
          idMap,
          userIdByEmail: (e) => emailIndex.get(e.trim().toLowerCase()),
          restartRequired: () => {
            restart = true;
          },
        };
        try {
          const payload: SectionPayload = { data: data[s.id], secrets: withSecrets ? secretData?.[s.id] : undefined };
          if (s.hasSecrets && !withSecrets) {
            warnings.push(file.secrets ? 'Zugangsdaten nicht übernommen (keine Passphrase angegeben)' : 'Datei enthält keine Zugangsdaten');
          }
          await s.import(payload, ctx);
          results.push({ id: s.id, label: s.label, status: 'ok', warnings });
        } catch (err) {
          const message = err instanceof AppError ? err.message : 'Interner Fehler beim Import';
          if (!(err instanceof AppError)) this.app.log.error({ err, section: s.id }, 'Konfigurationsimport fehlgeschlagen');
          results.push({ id: s.id, label: s.label, status: 'error', message, warnings });
        }
      }
      return results;
    };

    // Benutzer zuerst – Systemabschnitte (Gruppen, Verknüpfungen) verweisen per E-Mail auf sie
    let userResults: ConfigImportUserResult[] | undefined;
    if (opts.kind === 'system' && opts.includeUsers && file.users?.length) {
      userResults = [];
      for (const u of file.users) {
        try {
          const { id, created, warnings } = await this.importUser(u, withSecrets ? secrets.users?.[u.id]?.login : undefined, opts.actor);
          emailIndex = byEmail();
          const sectionResults = await runSections('user', id, u.sections, secrets.users?.[u.id]?.sections, true, null);
          if (warnings.length) sectionResults.unshift({ id: 'user', label: 'Benutzerkonto', status: 'ok', warnings });
          userResults.push({ email: u.email, action: created ? 'created' : 'updated', sections: sectionResults });
        } catch (err) {
          const message = err instanceof AppError ? err.message : 'Interner Fehler beim Import';
          if (!(err instanceof AppError)) this.app.log.error({ err }, 'Import eines Benutzers fehlgeschlagen');
          userResults.push({ email: u.email, action: 'error', message, sections: [] });
        }
      }
    }

    const sectionResults = await runSections(
      opts.kind === 'user' ? 'user' : 'system',
      opts.actor.id,
      file.sections,
      secrets.sections,
      false,
      wanted,
    );

    return { sections: sectionResults, ...(userResults ? { users: userResults } : {}), secretsApplied: withSecrets, restartRequired: restart };
  }

  /**
   * Benutzer anlegen oder abgleichen (über die E-Mail-Adresse). Anmeldedaten (Passwort-Hash, 2FA, SSO-Verknüpfung)
   * werden nur bei neu angelegten Benutzern übernommen – bestehende behalten ihre. Das eigene Konto des
   * importierenden Admins wird nie gesperrt oder herabgestuft.
   */
  private async importUser(
    u: NonNullable<z.infer<typeof fileSchema>['users']>[number],
    login: UserLoginSecrets | undefined,
    actor: User,
  ): Promise<{ id: string; created: boolean; warnings: string[] }> {
    const db = getDb();
    const warnings: string[] = [];
    const existing = db.prepare('SELECT * FROM users WHERE email = ?').get(u.email.trim()) as (UserRowLite & { is_guest: number }) | undefined;

    if (existing) {
      if (existing.is_guest) throw new BadRequestError('Hier als Gastkonto vorhanden – nicht verändert');
      if (existing.id !== actor.id) {
        const wasDisabled = !!existing.disabled;
        users.update(existing.id, { name: u.name, isAdmin: u.isAdmin, disabled: u.disabled });
        if (u.disabled && !wasDisabled) await this.onUserDisabled(existing.id);
      } else if (u.disabled || !u.isAdmin) {
        warnings.push('Eigenes Konto: Sperre bzw. Entzug der Adminrechte nicht übernommen');
      }
      return { id: existing.id, created: false, warnings };
    }

    const idTaken = !!db.prepare('SELECT 1 FROM users WHERE id = ?').get(u.id);
    const id = idTaken ? uuid() : u.id;
    const validHash = typeof login?.passwordHash === 'string' && PASSWORD_HASH.test(login.passwordHash) ? login.passwordHash : null;
    const passwordHash = validHash ?? (await hashPassword(crypto.randomBytes(24).toString('base64url')));
    if (!validHash) warnings.push('Ohne Passwort angelegt – bitte ein Passwort setzen oder per SSO anmelden lassen');
    let ssoSubject = typeof login?.ssoSubject === 'string' && login.ssoSubject ? login.ssoSubject.slice(0, 500) : null;
    if (ssoSubject && db.prepare('SELECT 1 FROM users WHERE sso_subject = ?').get(ssoSubject)) {
      warnings.push('SSO-Verknüpfung nicht übernommen (hier bereits einem anderen Benutzer zugeordnet)');
      ssoSubject = null;
    }
    const totpSecret = login?.totpEnabled && typeof login.totpSecret === 'string' && login.totpSecret ? login.totpSecret : null;
    const recovery = Array.isArray(login?.recoveryCodes) ? login!.recoveryCodes.filter((c) => typeof c === 'string').slice(0, 50) : [];
    db.prepare(
      `INSERT INTO users (id, email, name, password_hash, is_admin, disabled, must_change_password, email_self_set,
         totp_secret_enc, totp_enabled, recovery_codes_json, sso_subject)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      u.email.trim(),
      cleanDisplayName(u.name) || u.email,
      passwordHash,
      u.isAdmin ? 1 : 0,
      u.disabled ? 1 : 0,
      validHash ? (u.mustChangePassword ? 1 : 0) : 1,
      u.emailSelfSet ? 1 : 0,
      totpSecret ? encrypt(totpSecret) : null,
      totpSecret ? 1 : 0,
      JSON.stringify(totpSecret ? recovery : []),
      ssoSubject,
    );
    return { id, created: true, warnings };
  }
}
