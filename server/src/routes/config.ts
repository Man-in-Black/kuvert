/**
 * Export/Import der Konfiguration:
 *  - /api/profile/config/…  eigene Konfiguration (jeder Benutzer),
 *  - /api/admin/config/…    Systemkonfiguration und alle Benutzer (Administration).
 *
 * Nur mit Browser-Sitzung: Ein Import legt Konten und Webhooks an, ein Export mit Passphrase enthält Zugangsdaten –
 * beides verlangt zusätzlich das aktuelle Passwort (wie API-Tokens), eine übernommene Sitzung allein reicht nicht.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ConfigExportRequest, ConfigFile, ConfigImportResult, ConfigSectionsView } from '@kuvert/shared';
import { audit } from '../core/audit.js';
import { ConfigTransfer } from '../core/config-transfer.js';
import { AppError } from '../core/errors.js';
import type { ModuleContext } from '../core/module.js';
import { apiTokens } from '../core/tokens.js';
import { confirmCurrentPassword } from '../core/users.js';
import { webhooks } from '../core/webhooks.js';
import { syncUserBridges } from '../modules/chat/bridges/manager.js';
import { requireAdmin } from './admin.js';
import { coreConfigSections } from './config-sections.js';
import { parse } from './util.js';

const exportSchema = z.object({
  sections: z.array(z.string().max(100)).max(500).optional(),
  includeUsers: z.boolean().optional(),
  passphrase: z.string().max(1024).optional(),
  password: z.string().max(1024).optional(),
});

const importSchema = exportSchema.extend({ file: z.unknown() });

/** Export/Import kosten Rechenzeit (scrypt) und schreiben viel – je IP begrenzen */
const LIMIT = { rateLimit: { max: 10, timeWindow: '1 minute' } };

function sessionOnly(req: FastifyRequest) {
  if (req.auth?.type !== 'session') throw new AppError(403, 'session_required', 'Nur mit Browser-Anmeldung möglich');
}

/** Zusammenfassung für das Audit-Log (ohne Inhalte) */
function summary(r: ConfigImportResult) {
  return {
    sections: r.sections.map((s) => `${s.id}:${s.status}`),
    users: r.users?.map((u) => `${u.email}:${u.action}`),
    secretsApplied: r.secretsApplied,
  };
}

export async function configTransferRoutes(app: FastifyInstance, ctx: ModuleContext) {
  const transfer = new ConfigTransfer(
    ctx,
    () => [...coreConfigSections, ...ctx.registry.modules.flatMap((m) => m.configSections ?? [])],
    // Wie beim Sperren im Admin-Bereich: API-Zugang entziehen, Verbindungen und Chat-Brücken stoppen
    async (userId) => {
      apiTokens.deleteAllForUser(userId);
      webhooks.deactivateAllForUser(userId);
      for (const acc of ctx.accounts.list(userId)) await ctx.accounts.invalidate(acc.id);
      syncUserBridges(userId);
    },
  );

  /* ───────────── Eigene Konfiguration ───────────── */

  app.get('/api/profile/config/sections', async (): Promise<ConfigSectionsView> => ({ sections: transfer.sections('user') }));

  app.post('/api/profile/config/export', { config: LIMIT }, async (req): Promise<ConfigFile> => {
    sessionOnly(req);
    const body = parse(exportSchema, req.body) as ConfigExportRequest;
    if (body.passphrase) await confirmCurrentPassword(req, body.password);
    const file = await transfer.export({ kind: 'user', actor: req.user, sections: body.sections, passphrase: body.passphrase || undefined });
    audit.log('config.exported', { req, details: { sections: Object.keys(file.sections), withSecrets: !!file.secrets } });
    return file;
  });

  app.post('/api/profile/config/import', { config: LIMIT, bodyLimit: 30 * 1024 * 1024 }, async (req): Promise<ConfigImportResult> => {
    sessionOnly(req);
    const body = parse(importSchema, req.body);
    await confirmCurrentPassword(req, body.password);
    const result = await transfer.import(body.file, { kind: 'user', actor: req.user, sections: body.sections, passphrase: body.passphrase || undefined });
    audit.log('config.imported', { req, details: summary(result) });
    return result;
  });

  /* ───────────── Administration: System und alle Benutzer ───────────── */

  app.get('/api/admin/config/sections', async (req): Promise<ConfigSectionsView> => {
    requireAdmin(req);
    return { sections: transfer.sections('system'), userSections: transfer.sections('user', true) };
  });

  app.post('/api/admin/config/export', { config: LIMIT }, async (req): Promise<ConfigFile> => {
    requireAdmin(req);
    sessionOnly(req);
    const body = parse(exportSchema, req.body);
    if (body.passphrase) await confirmCurrentPassword(req, body.password);
    const file = await transfer.export({
      kind: 'system',
      actor: req.user,
      sections: body.sections,
      includeUsers: body.includeUsers,
      passphrase: body.passphrase || undefined,
    });
    audit.log('admin.config_exported', {
      req,
      details: { sections: Object.keys(file.sections), users: file.users?.length ?? 0, withSecrets: !!file.secrets },
    });
    return file;
  });

  app.post('/api/admin/config/import', { config: LIMIT, bodyLimit: 200 * 1024 * 1024 }, async (req): Promise<ConfigImportResult> => {
    requireAdmin(req);
    sessionOnly(req);
    const body = parse(importSchema, req.body);
    await confirmCurrentPassword(req, body.password);
    const result = await transfer.import(body.file, {
      kind: 'system',
      actor: req.user,
      sections: body.sections,
      includeUsers: body.includeUsers,
      passphrase: body.passphrase || undefined,
    });
    audit.log('admin.config_imported', { req, details: summary(result) });
    return result;
  });
}
