/** Export/Import der mailcow-Instanzen (API-Schlüssel nur zusammen mit ihrer Adresse) und Postfach-Verknüpfungen */
import { z } from 'zod';
import { parseSection, tryDecrypt, type ConfigSection } from '../../core/config-transfer.js';
import { encrypt } from '../../core/crypto.js';
import { getDb } from '../../core/db.js';
import { hostnameOf, instances, links, normalizeBaseUrl } from './store.js';

interface InstanceRow {
  id: string;
  name: string;
  base_url: string;
  api_key_enc: string;
}

export const mailcowConfigSection: ConfigSection = {
  id: 'mailcow',
  label: 'mailcow: Instanzen & Verknüpfungen',
  scope: 'system',
  order: 110,
  hasSecrets: true,
  export({ emailOf }) {
    const rows = getDb().prepare('SELECT id, name, base_url, api_key_enc FROM mailcow_instances ORDER BY created_at').all() as InstanceRow[];
    if (!rows.length) return undefined;
    const linkRows = getDb().prepare('SELECT user_id, instance_id, mailbox, auto FROM mailcow_links').all() as {
      user_id: string;
      instance_id: string;
      mailbox: string;
      auto: number;
    }[];
    const secrets: Record<string, string> = {};
    for (const r of rows) {
      const key = tryDecrypt(r.api_key_enc);
      if (key) secrets[r.id] = key;
    }
    return {
      data: {
        instances: rows.map((r) => ({ id: r.id, name: r.name, baseUrl: r.base_url })),
        links: linkRows
          .map((l) => ({ user: emailOf(l.user_id), instanceId: l.instance_id, mailbox: l.mailbox, auto: !!l.auto }))
          .filter((l) => !!l.user),
      },
      secrets,
    };
  },
  import(payload, ctx) {
    const v = parseSection(
      z.object({
        instances: z.array(z.object({ id: z.string().max(100), name: z.string().max(200), baseUrl: z.string().max(2000) })).max(100),
        links: z
          .array(z.object({ user: z.string().max(254), instanceId: z.string().max(100), mailbox: z.string().max(254), auto: z.boolean().optional() }))
          .max(100_000),
      }),
      payload.data,
      'mailcow',
    );
    const secrets = (payload.secrets && typeof payload.secrets === 'object' ? payload.secrets : {}) as Record<string, unknown>;
    const db = getDb();
    const existing = db.prepare('SELECT id, name, base_url FROM mailcow_instances').all() as Omit<InstanceRow, 'api_key_enc'>[];
    const idMap = new Map<string, string>();
    for (const inst of v.instances) {
      const baseUrl = normalizeBaseUrl(inst.baseUrl);
      const apiKey = typeof secrets[inst.id] === 'string' ? (secrets[inst.id] as string).trim() : '';
      const match = existing.find((e) => e.id === inst.id) ?? existing.find((e) => e.base_url === baseUrl);
      if (match) {
        // Adresse ändern nur mit Schlüssel – instances.update prüft das ebenfalls
        if (match.base_url !== baseUrl && !apiKey) {
          ctx.warn(`${inst.name || hostnameOf(baseUrl)}: andere Adresse – ohne API-Schlüssel nicht übernommen`);
        } else instances.update(match.id, { name: inst.name, baseUrl, apiKey: apiKey || undefined });
        idMap.set(inst.id, match.id);
        continue;
      }
      if (!apiKey) {
        ctx.warn(`${inst.name || hostnameOf(baseUrl)}: ohne API-Schlüssel nicht angelegt`);
        continue;
      }
      const idFree = !db.prepare('SELECT 1 FROM mailcow_instances WHERE id = ?').get(inst.id);
      if (idFree) {
        db.prepare('INSERT INTO mailcow_instances (id, name, base_url, api_key_enc) VALUES (?, ?, ?, ?)').run(
          inst.id,
          inst.name.trim() || hostnameOf(baseUrl),
          baseUrl,
          encrypt(apiKey),
        );
        idMap.set(inst.id, inst.id);
      } else idMap.set(inst.id, instances.create({ name: inst.name, baseUrl, apiKey }).id);
    }
    let skipped = 0;
    for (const l of v.links) {
      const userId = ctx.userIdByEmail(l.user);
      const instanceId = idMap.get(l.instanceId);
      if (!userId || !instanceId) {
        skipped++;
        continue;
      }
      links.add(userId, instanceId, l.mailbox, { auto: l.auto });
    }
    if (skipped) ctx.warn(`${skipped} Verknüpfung(en) übersprungen – Benutzer oder Instanz hier nicht vorhanden`);
  },
};
