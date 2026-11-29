/**
 * Abschnitte des Kerns für Export/Import der Konfiguration (siehe core/config-transfer.ts).
 * Benutzer: Konten, Profil, Einstellungen, Signaturen, Vorlagen, Webhooks.
 * System: Dienste, Richtlinien, Module, Gruppen.
 */
import { z } from 'zod';
import { WEBHOOK_EVENTS, type ServiceKey, type ServiceSettingsPatch, type UserSettings } from '@kuvert/shared';
import { ACCOUNT_SETTINGS_MAX_BYTES } from '../core/accounts.js';
import { parseSection, tryDecrypt, userTableSection, type ConfigSection } from '../core/config-transfer.js';
import { uuid } from '../core/crypto.js';
import { getDb, kv } from '../core/db.js';
import { userGroups } from '../core/groups.js';
import { moduleSettings } from '../core/module-settings.js';
import { policies } from '../core/policies.js';
import { SERVICE_FIELDS, systemSettings } from '../core/system-settings.js';
import { users } from '../core/users.js';
import { checkWebhookTarget, MAX_WEBHOOKS_PER_USER } from '../core/webhooks.js';
import { allModules } from '../modules/index.js';
import { policiesSchema } from './admin.js';
import { AVATAR_TYPES, profileSchema } from './profile.js';
import { MAX_PER_USER } from './settings.js';

/** IDs, die beim Import ersetzt werden mussten, auch in Einstellungen (z. B. Standardkonto) nachziehen */
function remapIds<T>(value: T, idMap: Map<string, string>): T {
  if (!idMap.size) return value;
  let json = JSON.stringify(value);
  for (const [from, to] of idMap) json = json.split(JSON.stringify(from).slice(1, -1)).join(JSON.stringify(to).slice(1, -1));
  return JSON.parse(json) as T;
}

const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v ?? null));

/* ═════════════════════════════ Benutzer ═════════════════════════════ */

/** Konfigurationsschlüssel, die das Ziel der Zugangsdaten bestimmen (wie bei /api/accounts/:id/credentials) */
const TARGET_KEY = /host|url|server|port|security|selfsigned|instance|tenant|endpoint|domain/i;
const cmp = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim().toLowerCase().replace(/(?<!\/)\/+$/, ''));

const accountRow = z.object({
  id: z.string().min(1).max(100),
  type: z.string().min(1).max(100),
  name: z.string().max(200),
  email: z.string().max(254),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .catch('#2563eb'),
  config: z.record(z.string().max(100), z.unknown()),
  settings: z.record(z.string().max(100), z.unknown()),
  enabled: z.boolean(),
  sort: z.number().int().min(0).max(100_000),
});

const accountsSection: ConfigSection = {
  id: 'accounts',
  label: 'Konten',
  scope: 'user',
  order: 10,
  hasSecrets: true,
  export({ userId, app }) {
    const list = app.accounts.list(userId);
    if (!list.length) return undefined;
    return {
      data: list.map((a) => ({ id: a.id, type: a.type, name: a.name, email: a.email, color: a.color, config: a.config, settings: a.settings, enabled: a.enabled, sort: a.sort })),
      secrets: list.map((a) => a.secrets),
    };
  },
  import(payload, ctx) {
    const rows = parseSection(z.array(accountRow).max(500), payload.data, 'Konten');
    const secrets = Array.isArray(payload.secrets) ? payload.secrets : [];
    const accounts = ctx.app.accounts;
    rows.forEach((row, i) => {
      const label = `${row.name || row.email} (${row.type})`;
      if (!ctx.app.registry.getAccountType(row.type)) return ctx.warn(`${label}: Kontotyp hier nicht verfügbar – übersprungen`);
      if (!ctx.byAdmin && !policies.accountTypeAllowed(row.type)) return ctx.warn(`${label}: Kontotyp vom Administrator nicht freigegeben – übersprungen`);
      if (jsonBytes(row.config) > 64 * 1024 || jsonBytes(row.settings) > ACCOUNT_SETTINGS_MAX_BYTES) return ctx.warn(`${label}: Daten zu groß – übersprungen`);
      const sec = secrets[i] && typeof secrets[i] === 'object' && !Array.isArray(secrets[i]) ? (secrets[i] as Record<string, unknown>) : null;
      const own = accounts.list(ctx.userId);
      const match =
        own.find((a) => a.id === row.id) ?? own.find((a) => a.type === row.type && a.email.toLowerCase() === row.email.toLowerCase());
      const settings = remapIds(row.settings, ctx.idMap);

      if (match) {
        const patch: Parameters<typeof accounts.update>[2] = { name: row.name || match.name, color: row.color, enabled: row.enabled, sort: row.sort, settings };
        if (sec) {
          Object.assign(patch, { email: row.email, config: row.config, secrets: sec, status: 'ok', statusMessage: null });
        } else {
          const keys = new Set([...Object.keys(match.config), ...Object.keys(row.config)]);
          const targetChanged = [...keys].some((k) => TARGET_KEY.test(k) && cmp(match.config[k]) !== cmp(row.config[k]));
          // Gespeicherte Passwörter/Tokens nie an einen anderen Server schicken
          if (targetChanged) ctx.warn(`${label}: Server-Einstellungen nicht übernommen – dafür werden die Zugangsdaten benötigt`);
          else patch.config = row.config;
        }
        accounts.update(ctx.userId, match.id, patch);
        if (match.id !== row.id) ctx.idMap.set(row.id, match.id);
        return;
      }

      if (!ctx.byAdmin) {
        const max = policies.get().maxAccountsPerUser;
        if (max > 0 && own.length >= max) return ctx.warn(`${label}: höchstens ${max} Konten erlaubt – übersprungen`);
      }
      const id = accounts.findById(row.id) ? uuid() : row.id;
      if (id !== row.id) ctx.idMap.set(row.id, id);
      accounts.create(
        ctx.userId,
        row.type,
        { email: row.email, name: row.name, config: row.config, secrets: sec ?? {}, settings, color: row.color },
        {
          id,
          sort: row.sort,
          // Ohne Zugangsdaten abgeschaltet anlegen – sonst liefen Abrufe mit leeren Anmeldedaten gegen den Server
          enabled: sec ? row.enabled : false,
          status: sec ? 'ok' : 'reauth',
          statusMessage: sec ? null : 'Zugangsdaten nicht in der Sicherung enthalten – bitte neu verbinden',
        },
      );
      if (!sec) ctx.warn(`${label}: ohne Zugangsdaten deaktiviert angelegt – bitte neu verbinden und wieder einschalten`);
    });
  },
};

const profileSection: ConfigSection = {
  id: 'profile',
  label: 'Profil',
  scope: 'user',
  order: 20,
  export({ userId }) {
    const r = users.require(userId);
    const avatar = users.getAvatar(userId);
    return {
      data: {
        name: r.name,
        profile: users.getProfile(userId),
        avatar: avatar ? { type: avatar.type, data: avatar.data.toString('base64') } : null,
      },
    };
  },
  import(payload, ctx) {
    const v = parseSection(
      z.object({
        name: z.string().min(1).max(200).optional(),
        profile: profileSchema.optional(),
        avatar: z.object({ type: z.string().max(50), data: z.string().max(1_500_000) }).nullable().optional(),
      }),
      payload.data,
      'Profil',
    );
    if (v.name) users.update(ctx.userId, { name: v.name });
    if (v.profile) users.saveProfile(ctx.userId, { ...users.getProfile(ctx.userId), ...v.profile });
    if (v.avatar) {
      const data = Buffer.from(v.avatar.data, 'base64');
      if (!AVATAR_TYPES.includes(v.avatar.type) || data.length > 1024 * 1024) ctx.warn('Profilbild nicht übernommen (Format oder Größe)');
      else users.setAvatar(ctx.userId, data, v.avatar.type);
    }
  },
};

const settingsSection: ConfigSection = {
  id: 'settings',
  label: 'Allgemeine Einstellungen',
  scope: 'user',
  order: 30,
  export({ userId }) {
    const r = getDb().prepare('SELECT settings_json FROM users WHERE id = ?').get(userId) as { settings_json: string } | undefined;
    const stored = JSON.parse(r?.settings_json || '{}') as Record<string, unknown>;
    return Object.keys(stored).length ? { data: stored } : undefined;
  },
  import(payload, ctx) {
    const v = parseSection(z.record(z.string().max(200), z.unknown()), payload.data, 'Einstellungen');
    // Größenprüfung (413) übernimmt saveSettings
    users.saveSettings(ctx.userId, remapIds(v, ctx.idMap) as Partial<UserSettings>);
  },
};

const str = (v: unknown, max: number, min = 0) => typeof v === 'string' && v.length >= min && v.length <= max;

const signaturesSection = userTableSection({
  id: 'signatures',
  label: 'Signaturen',
  order: 40,
  table: 'signatures',
  conflict: ['id'],
  columns: ['id', 'name', 'mode', 'content', 'account_id', 'identity_address', 'default_new', 'default_reply'],
  naturalKey: ['name'],
  maxRows: MAX_PER_USER,
  prepare(row, ctx) {
    if (!str(row.name, 200, 1) || !['html', 'raw'].includes(String(row.mode)) || !str(row.content, 500_000)) return 'Ungültige Signatur übersprungen';
    if (row.account_id) row.account_id = ctx.idMap.get(String(row.account_id)) ?? row.account_id;
    if (row.identity_address !== null && !str(row.identity_address, 254)) row.identity_address = null;
    row.default_new = row.default_new ? 1 : 0;
    row.default_reply = row.default_reply ? 1 : 0;
  },
  afterImport(userId) {
    // Je Konto (bzw. global) nur eine Standard-Signatur je Art – bei Doppelungen gewinnt die zuletzt angelegte
    const db = getDb();
    for (const col of ['default_new', 'default_reply'] as const) {
      const rows = db.prepare(`SELECT id, account_id FROM signatures WHERE user_id = ? AND ${col} = 1 ORDER BY created_at DESC`).all(userId) as {
        id: string;
        account_id: string | null;
      }[];
      const seen = new Set<string>();
      for (const r of rows) {
        const scope = r.account_id ?? '';
        if (seen.has(scope)) db.prepare(`UPDATE signatures SET ${col} = 0 WHERE id = ?`).run(r.id);
        seen.add(scope);
      }
    }
  },
});

const templatesSection = userTableSection({
  id: 'templates',
  label: 'Vorlagen',
  order: 50,
  table: 'templates',
  conflict: ['id'],
  columns: ['id', 'name', 'subject', 'html'],
  naturalKey: ['name'],
  maxRows: MAX_PER_USER,
  prepare(row) {
    if (!str(row.name, 200, 1) || !str(row.html, 500_000) || (row.subject !== null && !str(row.subject, 1000))) return 'Ungültige Vorlage übersprungen';
  },
});

const webhooksSection = userTableSection({
  id: 'webhooks',
  label: 'Webhooks',
  order: 60,
  table: 'webhooks',
  conflict: ['id'],
  columns: ['id', 'name', 'url', 'events_json', 'active'],
  secretColumns: ['secret_enc'],
  naturalKey: ['name', 'url'],
  maxRows: MAX_WEBHOOKS_PER_USER,
  prepare(row) {
    if (!str(row.name, 100, 1) || !str(row.url, 2000) || !/^https?:\/\/[^\s]+$/.test(String(row.url))) return 'Ungültiger Webhook übersprungen';
    try {
      checkWebhookTarget(String(row.url));
    } catch (err) {
      return `Webhook „${String(row.name)}“ übersprungen: ${(err as Error).message}`;
    }
    let events: unknown;
    try {
      events = JSON.parse(String(row.events_json));
    } catch {
      events = [];
    }
    const valid = Array.isArray(events) ? events.filter((e): e is string => (WEBHOOK_EVENTS as string[]).includes(e as string)) : [];
    if (!valid.length) return `Webhook „${String(row.name)}“ übersprungen: keine gültigen Ereignisse`;
    row.events_json = JSON.stringify([...new Set(valid)]);
    row.active = row.active ? 1 : 0;
  },
});

/* ═════════════════════════════ System ═════════════════════════════ */

const servicesSection: ConfigSection = {
  id: 'services',
  label: 'Dienste & Anmeldung',
  scope: 'system',
  order: 10,
  hasSecrets: true,
  export() {
    const stored = kv.get<Record<string, Record<string, unknown>>>('system', 'services');
    if (!stored) return undefined;
    const data: Record<string, Record<string, unknown>> = {};
    const secrets: Record<string, Record<string, string>> = {};
    for (const [key, section] of Object.entries(stored)) {
      const fields = SERVICE_FIELDS[key as ServiceKey] as Record<string, { type: string }> | undefined;
      if (!fields || !section) continue;
      for (const [field, value] of Object.entries(section)) {
        if (!fields[field]) continue;
        if (fields[field].type === 'secret') {
          const plain = tryDecrypt(String(value));
          if (plain) (secrets[key] ??= {})[field] = plain;
        } else (data[key] ??= {})[field] = value;
      }
    }
    return { data, secrets };
  },
  async import(payload, ctx) {
    const section = z.record(z.string().max(50), z.record(z.string().max(100), z.union([z.string().max(20_000), z.number(), z.boolean(), z.null()])));
    const data = parseSection(section, payload.data, 'Dienste');
    const secrets = payload.secrets ? parseSection(section, payload.secrets, 'Dienste (Zugangsdaten)') : {};
    const patch: Record<string, Record<string, string | number | boolean | null>> = {};
    for (const source of [data, secrets]) {
      for (const [key, fields] of Object.entries(source)) {
        const known = SERVICE_FIELDS[key as ServiceKey] as Record<string, unknown> | undefined;
        if (!known) {
          ctx.warn(`Unbekannter Bereich „${key}“ übersprungen`);
          continue;
        }
        for (const [field, value] of Object.entries(fields)) {
          if (!(field in known)) ctx.warn(`Unbekanntes Feld „${key}.${field}“ übersprungen`);
          else (patch[key] ??= {})[field] = value;
        }
      }
    }
    // Prüft wie im Admin-Bereich: Adresse und Geheimnis gehören zusammen (checkSecretTargets)
    const changed = systemSettings.update(patch as ServiceSettingsPatch);
    if (changed.some((c) => c.startsWith('microsoft.') || c.startsWith('google.'))) {
      for (const acc of ctx.app.accounts.listAllEnabled({ includeDisabledUsers: true })) {
        if (acc.type === 'microsoft' || acc.type === 'google') await ctx.app.accounts.invalidate(acc.id);
      }
    }
  },
};

const policiesSection: ConfigSection = {
  id: 'policies',
  label: 'Richtlinien',
  scope: 'system',
  order: 20,
  export() {
    const stored = kv.get<Record<string, unknown>>('system', 'policies');
    return stored ? { data: stored } : undefined;
  },
  import(payload) {
    policies.set(parseSection(policiesSchema, payload.data, 'Richtlinien'));
  },
};

const modulesSection: ConfigSection = {
  id: 'modules',
  label: 'Module (ein/aus)',
  scope: 'system',
  order: 30,
  export() {
    return { data: { disabled: moduleSettings.disabled() } };
  },
  import(payload, ctx) {
    const v = parseSection(z.object({ disabled: z.array(z.string().max(100)).max(500) }), payload.data, 'Module');
    const want = new Set(v.disabled);
    const current = new Set(moduleSettings.disabled());
    for (const mod of allModules) {
      if (want.has(mod.id) === current.has(mod.id)) continue;
      moduleSettings.setEnabled(mod.id, !want.has(mod.id));
      ctx.restartRequired();
    }
  },
};

const groupsSection: ConfigSection = {
  id: 'groups',
  label: 'Benutzergruppen',
  scope: 'system',
  order: 40,
  export({ emailOf }) {
    const list = userGroups.list();
    if (!list.length) return undefined;
    return {
      data: list.map((g) => ({ id: g.id, name: g.name, description: g.description, members: g.memberIds.map(emailOf).filter(Boolean) })),
    };
  },
  import(payload, ctx) {
    const rows = parseSection(
      z
        .array(
          z.object({
            id: z.string().max(100),
            name: z.string().min(1).max(200),
            description: z.string().max(2000).nullable().optional(),
            members: z.array(z.string().max(254)).max(10_000),
          }),
        )
        .max(1000),
      payload.data,
      'Benutzergruppen',
    );
    const existing = userGroups.list();
    let missing = 0;
    for (const g of rows) {
      const memberIds = g.members.map((e) => ctx.userIdByEmail(e)).filter((x): x is string => !!x);
      missing += g.members.length - memberIds.length;
      const match = existing.find((x) => x.id === g.id) ?? existing.find((x) => x.name.toLowerCase() === g.name.toLowerCase());
      if (match) userGroups.update(match.id, { name: g.name, description: g.description ?? null, memberIds });
      else userGroups.create({ name: g.name, description: g.description ?? null, memberIds });
    }
    if (missing) ctx.warn(`${missing} Mitgliedschaft(en) übersprungen – Benutzer hier nicht vorhanden`);
  },
};

export const coreConfigSections: ConfigSection[] = [
  accountsSection,
  profileSection,
  settingsSection,
  signaturesSection,
  templatesSection,
  webhooksSection,
  servicesSection,
  policiesSection,
  modulesSection,
  groupsSection,
];
