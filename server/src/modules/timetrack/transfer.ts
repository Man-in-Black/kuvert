/**
 * Sichern & Übertragen der Zeiterfassungsdaten:
 *  - System: alle Kunden, Projekte und Tätigkeiten (überschreibt gleiche Datensätze)
 *  - Benutzer: eigene Zeiteinträge samt den Stammdaten, auf die sie verweisen
 *
 * Stammdaten werden über ID, dann Kimai-Herkunft (ext_source/ext_id), dann Name (+ übergeordneter Datensatz)
 * wiedererkannt – so entstehen bei erneutem Import oder auf einer anderen Instanz keine Duplikate. Fehlende
 * Stammdaten aus einer persönlichen Sicherung werden nur angelegt, wenn der Benutzer sie auch sonst anlegen
 * dürfte; vorhandene bleiben dabei unverändert (gemeinsame Daten ändert nur die Systemsicherung).
 *
 * Beim Gesamt-Import laufen die Benutzerabschnitte vor den Systemabschnitten – die Einträge bringen ihre
 * Stammdaten deshalb selbst mit.
 */
import { z } from 'zod';
import { getDb } from '../../core/db.js';
import { uuid } from '../../core/crypto.js';
import { parseSection, type ConfigImportContext, type ConfigSection } from '../../core/config-transfer.js';
import { cleanTagList, ttAdmin } from './store.js';

const MAX_MASTER = 20_000;
const MAX_ENTRIES = 200_000;

const str = (max: number) => z.string().max(max);
const optStr = (max: number) => z.string().max(max).nullable().optional().catch(null);
const optNum = z.number().finite().min(0).max(1e9).nullable().optional().catch(null);
const flag = z.boolean().optional().catch(undefined);
const ext = {
  extSource: optStr(2000),
  extId: z.number().int().nullable().optional().catch(null),
};

const customerSchema = z.object({
  id: str(100).min(1),
  name: str(200).min(1),
  number: optStr(200),
  comment: optStr(5000),
  color: optStr(50),
  currency: z.string().regex(/^[A-Za-z]{3}$/).optional().catch(undefined),
  hourlyRate: optNum,
  visible: flag,
  ...ext,
});

const projectSchema = z.object({
  id: str(100).min(1),
  customerId: str(100).min(1),
  name: str(200).min(1),
  number: optStr(200),
  orderNumber: optStr(200),
  comment: optStr(5000),
  color: optStr(50),
  hourlyRate: optNum,
  billable: flag,
  visible: flag,
  ...ext,
});

const activitySchema = z.object({
  id: str(100).min(1),
  projectId: str(100).min(1).nullable().optional().catch(null),
  name: str(200).min(1),
  comment: optStr(5000),
  color: optStr(50),
  hourlyRate: optNum,
  billable: flag,
  visible: flag,
  ...ext,
});

const linkSchema = z.object({
  type: str(40).min(1),
  id: str(100).min(1),
  label: str(300).min(1),
  url: z.string().max(2000).regex(/^https?:\/\//i).nullable(),
});

const entrySchema = z.object({
  id: str(100).min(1),
  projectId: str(100).min(1),
  activityId: str(100).min(1).nullable().optional().catch(null),
  begin: str(40).min(1),
  end: str(40).nullable().optional().catch(null),
  description: optStr(5000),
  tags: z.array(z.string().max(100)).max(30).optional().catch([]),
  links: z.array(linkSchema).max(20).optional().catch([]),
  billable: flag,
  hourlyRate: optNum,
  hourlyRateManual: flag,
  fixedRate: optNum,
  rate: optNum,
  exported: flag,
  ...ext,
});

/** Liste prüfen; ungültige Einzelzeilen überspringen statt den ganzen Abschnitt abzulehnen */
function rows<T extends z.ZodTypeAny>(schema: T, list: unknown, max: number, what: string, ctx: ConfigImportContext): z.infer<T>[] {
  const arr = parseSection(z.array(z.unknown()).max(max).optional(), list, `Zeiterfassung (${what})`) ?? [];
  const out: z.infer<T>[] = [];
  let bad = 0;
  for (const raw of arr) {
    const r = schema.safeParse(raw);
    if (r.success) out.push(r.data);
    else bad++;
  }
  if (bad) ctx.warn(`${bad} ungültige ${what} übersprungen`);
  return out;
}

type Customer = z.infer<typeof customerSchema>;
type Project = z.infer<typeof projectSchema>;
type Activity = z.infer<typeof activitySchema>;
type Entry = z.infer<typeof entrySchema>;

interface MasterFile {
  customers?: unknown;
  projects?: unknown;
  activities?: unknown;
}

/* ═════════════════════════════ Export ═════════════════════════════ */

interface CustomerRow {
  id: string;
  name: string;
  number: string | null;
  comment: string | null;
  color: string | null;
  currency: string;
  hourly_rate: number | null;
  visible: number;
  ext_source: string | null;
  ext_id: number | null;
}
interface ProjectRow {
  id: string;
  customer_id: string;
  name: string;
  number: string | null;
  order_number: string | null;
  comment: string | null;
  color: string | null;
  hourly_rate: number | null;
  billable: number;
  visible: number;
  ext_source: string | null;
  ext_id: number | null;
}
interface ActivityRow {
  id: string;
  project_id: string | null;
  name: string;
  comment: string | null;
  color: string | null;
  hourly_rate: number | null;
  billable: number;
  visible: number;
  ext_source: string | null;
  ext_id: number | null;
}
interface EntryRow {
  id: string;
  project_id: string;
  activity_id: string | null;
  begin_at: string;
  end_at: string | null;
  description: string | null;
  tags_json: string;
  links_json: string;
  billable: number;
  hourly_rate: number | null;
  rate_manual: number;
  fixed_rate: number | null;
  rate: number | null;
  exported: number;
  ext_source: string | null;
  ext_id: number | null;
}

const customerOut = (r: CustomerRow): Customer => ({
  id: r.id,
  name: r.name,
  number: r.number,
  comment: r.comment,
  color: r.color,
  currency: r.currency,
  hourlyRate: r.hourly_rate,
  visible: !!r.visible,
  extSource: r.ext_source,
  extId: r.ext_id,
});
const projectOut = (r: ProjectRow): Project => ({
  id: r.id,
  customerId: r.customer_id,
  name: r.name,
  number: r.number,
  orderNumber: r.order_number,
  comment: r.comment,
  color: r.color,
  hourlyRate: r.hourly_rate,
  billable: !!r.billable,
  visible: !!r.visible,
  extSource: r.ext_source,
  extId: r.ext_id,
});
const activityOut = (r: ActivityRow): Activity => ({
  id: r.id,
  projectId: r.project_id,
  name: r.name,
  comment: r.comment,
  color: r.color,
  hourlyRate: r.hourly_rate,
  billable: !!r.billable,
  visible: !!r.visible,
  extSource: r.ext_source,
  extId: r.ext_id,
});

const jsonArray = (s: string): unknown[] => {
  try {
    const v = JSON.parse(s || '[]') as unknown;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

const entryOut = (r: EntryRow) => ({
  id: r.id,
  projectId: r.project_id,
  activityId: r.activity_id,
  begin: r.begin_at,
  end: r.end_at,
  description: r.description,
  tags: jsonArray(r.tags_json),
  links: jsonArray(r.links_json),
  billable: !!r.billable,
  hourlyRate: r.hourly_rate,
  hourlyRateManual: !!r.rate_manual,
  fixedRate: r.fixed_rate,
  rate: r.rate,
  exported: !!r.exported,
  extSource: r.ext_source,
  extId: r.ext_id,
});

/* ═════════════════════════════ Import Stammdaten ═════════════════════════════ */

interface IdMaps {
  customers: Map<string, string>;
  projects: Map<string, string>;
  activities: Map<string, string>;
}

/**
 * Stammdaten abgleichen. overwrite: vorhandene mit den Werten der Datei aktualisieren (Systemsicherung);
 * sonst bleiben sie unverändert. create: fehlende anlegen.
 * Liefert alte → hiesige IDs (fehlt eine ID, ließ sich der Datensatz nicht zuordnen).
 */
function importMaster(file: MasterFile, ctx: ConfigImportContext, opts: { overwrite: boolean; create: boolean }): IdMaps & { missing: number } {
  const db = getDb();
  const maps: IdMaps = { customers: new Map(), projects: new Map(), activities: new Map() };
  const customers = rows(customerSchema, file.customers, MAX_MASTER, 'Kunden', ctx);
  const projects = rows(projectSchema, file.projects, MAX_MASTER, 'Projekte', ctx);
  const activities = rows(activitySchema, file.activities, MAX_MASTER, 'Tätigkeiten', ctx);
  let missing = 0;
  const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;

  /** Vorhandenen Datensatz suchen: ID → Kimai-Herkunft → Name (+ übergeordneter Datensatz) */
  const find = (table: string, r: { id: string; name: string; extSource?: string | null; extId?: number | null }, parent?: [string, string | null]) => {
    const byId = db.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(r.id) as { id: string } | undefined;
    if (byId) return byId.id;
    if (r.extSource && r.extId != null) {
      const byExt = db.prepare(`SELECT id FROM ${table} WHERE ext_source = ? AND ext_id = ?`).get(r.extSource, r.extId) as { id: string } | undefined;
      if (byExt) return byExt.id;
    }
    const byName = parent
      ? (db.prepare(`SELECT id FROM ${table} WHERE name = ? COLLATE NOCASE AND ${parent[0]} IS ? ORDER BY created_at LIMIT 1`).get(r.name, parent[1]) as
          | { id: string }
          | undefined)
      : (db.prepare(`SELECT id FROM ${table} WHERE name = ? COLLATE NOCASE ORDER BY created_at LIMIT 1`).get(r.name) as { id: string } | undefined);
    return byName?.id;
  };
  /** Kimai-Herkunft nur übernehmen, wenn sie hier noch frei ist (eindeutiger Index) */
  const extFor = (table: string, r: { extSource?: string | null; extId?: number | null }, selfId: string): [string | null, number | null] => {
    if (!r.extSource || r.extId == null) return [null, null];
    const other = db.prepare(`SELECT id FROM ${table} WHERE ext_source = ? AND ext_id = ? AND id != ?`).get(r.extSource, r.extId, selfId);
    return other ? [null, null] : [r.extSource, r.extId];
  };
  const b = (v: boolean | undefined, def = true) => ((v ?? def) ? 1 : 0);
  const currencyOf = (c: Customer) => (c.currency ?? ttAdmin.get().defaultCurrency).toUpperCase();

  for (const c of customers) {
    const id = find('tt_customers', c);
    const target = id ?? (opts.create ? c.id : null);
    if (!target) continue;
    const [es, ei] = extFor('tt_customers', c, target);
    const vals = [c.name.trim(), c.number ?? null, c.comment ?? null, c.color ?? null, currencyOf(c), c.hourlyRate ?? null, b(c.visible), es, ei];
    if (id && opts.overwrite) {
      db.prepare(
        `UPDATE tt_customers SET name=?, number=?, comment=?, color=?, currency=?, hourly_rate=?, visible=?,
           ext_source=COALESCE(?, ext_source), ext_id=COALESCE(?, ext_id), updated_at=${NOW} WHERE id=?`,
      ).run(...vals, id);
    } else if (!id) {
      db.prepare(
        'INSERT INTO tt_customers (name, number, comment, color, currency, hourly_rate, visible, ext_source, ext_id, id) VALUES (?,?,?,?,?,?,?,?,?,?)',
      ).run(...vals, target);
    }
    maps.customers.set(c.id, target);
  }

  for (const p of projects) {
    const customerId = maps.customers.get(p.customerId);
    if (!customerId) {
      missing++;
      continue;
    }
    const id = find('tt_projects', p, ['customer_id', customerId]);
    const target = id ?? (opts.create ? p.id : null);
    if (!target) {
      missing++;
      continue;
    }
    const [es, ei] = extFor('tt_projects', p, target);
    const vals = [customerId, p.name.trim(), p.number ?? null, p.orderNumber ?? null, p.comment ?? null, p.color ?? null, p.hourlyRate ?? null, b(p.billable), b(p.visible), es, ei];
    if (id && opts.overwrite) {
      db.prepare(
        `UPDATE tt_projects SET customer_id=?, name=?, number=?, order_number=?, comment=?, color=?, hourly_rate=?, billable=?, visible=?,
           ext_source=COALESCE(?, ext_source), ext_id=COALESCE(?, ext_id), updated_at=${NOW} WHERE id=?`,
      ).run(...vals, id);
    } else if (!id) {
      db.prepare(
        `INSERT INTO tt_projects (customer_id, name, number, order_number, comment, color, hourly_rate, billable, visible, ext_source, ext_id, id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(...vals, target);
    }
    maps.projects.set(p.id, target);
  }

  for (const a of activities) {
    const projectId = a.projectId ? maps.projects.get(a.projectId) : null;
    if (a.projectId && !projectId) {
      missing++;
      continue;
    }
    const id = find('tt_activities', a, ['project_id', projectId ?? null]);
    const target = id ?? (opts.create ? a.id : null);
    if (!target) {
      missing++;
      continue;
    }
    const [es, ei] = extFor('tt_activities', a, target);
    const vals = [projectId ?? null, a.name.trim(), a.comment ?? null, a.color ?? null, a.hourlyRate ?? null, b(a.billable), b(a.visible), es, ei];
    if (id && opts.overwrite) {
      db.prepare(
        `UPDATE tt_activities SET project_id=?, name=?, comment=?, color=?, hourly_rate=?, billable=?, visible=?,
           ext_source=COALESCE(?, ext_source), ext_id=COALESCE(?, ext_id), updated_at=${NOW} WHERE id=?`,
      ).run(...vals, id);
    } else if (!id) {
      db.prepare(
        'INSERT INTO tt_activities (project_id, name, comment, color, hourly_rate, billable, visible, ext_source, ext_id, id) VALUES (?,?,?,?,?,?,?,?,?,?)',
      ).run(...vals, target);
    }
    maps.activities.set(a.id, target);
  }

  return { ...maps, missing: missing + customers.filter((c) => !maps.customers.has(c.id)).length };
}

/* ═════════════════════════════ Import Zeiteinträge ═════════════════════════════ */

function importEntries(list: Entry[], maps: IdMaps, ctx: ConfigImportContext) {
  const db = getDb();
  const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;
  const ownerOf = db.prepare('SELECT user_id FROM tt_entries WHERE id = ?');
  const byExt = db.prepare('SELECT id, user_id FROM tt_entries WHERE ext_source = ? AND ext_id = ?');
  const insert = db.prepare(
    `INSERT INTO tt_entries (project_id, activity_id, begin_at, end_at, duration, description, tags_json, links_json, billable,
       hourly_rate, rate_manual, fixed_rate, rate, exported, ext_source, ext_id, id, user_id)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const update = db.prepare(
    `UPDATE tt_entries SET project_id=?, activity_id=?, begin_at=?, end_at=?, duration=?, description=?, tags_json=?, links_json=?, billable=?,
       hourly_rate=?, rate_manual=?, fixed_rate=?, rate=?, exported=?, ext_source=?, ext_id=?, updated_at=${NOW}
     WHERE id=? AND user_id=?`,
  );
  let noMaster = 0;
  let invalid = 0;
  let foreign = 0;
  let added = 0;
  let updated = 0;

  for (const e of list) {
    const projectId = maps.projects.get(e.projectId);
    const activityId = e.activityId ? maps.activities.get(e.activityId) : null;
    if (!projectId || (e.activityId && !activityId)) {
      noMaster++;
      continue;
    }
    const begin = Date.parse(e.begin);
    const end = e.end ? Date.parse(e.end) : null;
    if (Number.isNaN(begin) || (end !== null && (Number.isNaN(end) || end < begin))) {
      invalid++;
      continue;
    }
    // Ziel-ID: eigene gleiche ID → aktualisieren; ID eines anderen Benutzers → neue ID
    let id = e.id;
    const owner = ownerOf.get(id) as { user_id: string } | undefined;
    let exists = owner?.user_id === ctx.userId;
    if (owner && !exists) id = uuid();
    let extSource = e.extSource && e.extId != null ? e.extSource : null;
    const extId = extSource ? e.extId! : null;
    if (!exists && extSource) {
      const hit = byExt.get(extSource, extId) as { id: string; user_id: string } | undefined;
      if (hit && hit.user_id === ctx.userId) {
        id = hit.id;
        exists = true;
      } else if (hit) {
        foreign++;
        extSource = null;
      }
    }
    const tags = cleanTagList(e.tags);
    const vals = [
      projectId,
      activityId ?? null,
      new Date(begin).toISOString(),
      end === null ? null : new Date(end).toISOString(),
      end === null ? null : Math.round((end - begin) / 1000),
      e.description?.trim() || null,
      JSON.stringify(tags),
      JSON.stringify(e.links ?? []),
      (e.billable ?? true) ? 1 : 0,
      e.hourlyRate ?? null,
      e.hourlyRateManual ? 1 : 0,
      e.fixedRate ?? null,
      e.rate ?? null,
      e.exported ? 1 : 0,
      extSource,
      extSource ? extId : null,
    ];
    if (exists) {
      update.run(...vals, id, ctx.userId);
      updated++;
    } else {
      insert.run(...vals, id, ctx.userId);
      added++;
    }
  }
  if (noMaster) ctx.warn(`${noMaster} Zeiteintrag/-einträge übersprungen: Projekt oder Tätigkeit fehlt hier`);
  if (invalid) ctx.warn(`${invalid} Zeiteintrag/-einträge übersprungen: ungültiger Zeitraum`);
  if (foreign) ctx.warn(`${foreign} Zeiteintrag/-einträge ohne Kimai-Verknüpfung übernommen (hier schon einem anderen Benutzer zugeordnet)`);
  if (added || updated) ctx.warn(`${added} Zeiteinträge neu angelegt, ${updated} aktualisiert`);
}

/* ═════════════════════════════ Abschnitte ═════════════════════════════ */

export const transferSections: ConfigSection[] = [
  {
    id: 'timetrack.masterdata',
    label: 'Zeiterfassung: Kunden, Projekte und Tätigkeiten',
    scope: 'system',
    order: 159,
    export() {
      const db = getDb();
      const customers = (db.prepare('SELECT * FROM tt_customers ORDER BY created_at').all() as CustomerRow[]).map(customerOut);
      if (!customers.length) return undefined;
      return {
        data: {
          customers,
          projects: (db.prepare('SELECT * FROM tt_projects ORDER BY created_at').all() as ProjectRow[]).map(projectOut),
          activities: (db.prepare('SELECT * FROM tt_activities ORDER BY created_at').all() as ActivityRow[]).map(activityOut),
        },
      };
    },
    import(payload, ctx) {
      const file = parseSection(z.object({}).passthrough(), payload.data, 'Zeiterfassung') as MasterFile;
      const r = getDb().transaction(() => importMaster(file, ctx, { overwrite: true, create: true }))();
      if (r.missing) ctx.warn(`${r.missing} Datensätze ohne zugehörigen Kunden bzw. zugehöriges Projekt übersprungen`);
      for (const id of ctx.app.bus.onlineUserIds()) ctx.app.bus.publish(id, { type: 'timetrack.changed', scope: 'masterdata' });
    },
  },
  {
    id: 'timetrack.entries',
    label: 'Zeiterfassung: Zeiteinträge',
    scope: 'user',
    order: 162,
    export({ userId }) {
      const db = getDb();
      const list = db.prepare('SELECT * FROM tt_entries WHERE user_id = ? ORDER BY begin_at').all(userId) as EntryRow[];
      if (!list.length) return undefined;
      // Nur die Stammdaten, auf die die Einträge verweisen (Tätigkeiten samt ihrem Projekt)
      const activityIds = [...new Set(list.map((e) => e.activity_id).filter((v): v is string => !!v))];
      const activities = activityIds.length
        ? (db.prepare(`SELECT * FROM tt_activities WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(activityIds)) as ActivityRow[])
        : [];
      const projectIds = [...new Set([...list.map((e) => e.project_id), ...activities.map((a) => a.project_id).filter((v): v is string => !!v)])];
      const projects = db.prepare(`SELECT * FROM tt_projects WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(projectIds)) as ProjectRow[];
      const customerIds = [...new Set(projects.map((p) => p.customer_id))];
      const customers = db.prepare(`SELECT * FROM tt_customers WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(customerIds)) as CustomerRow[];
      return {
        data: {
          customers: customers.map(customerOut),
          projects: projects.map(projectOut),
          activities: activities.map(activityOut),
          entries: list.map(entryOut),
        },
      };
    },
    import(payload, ctx) {
      const file = parseSection(z.object({ entries: z.unknown() }).passthrough(), payload.data, 'Zeiterfassung') as MasterFile & { entries: unknown };
      const list = rows(entrySchema, file.entries, MAX_ENTRIES, 'Zeiteinträge', ctx);
      // Fehlende Stammdaten nur anlegen, wenn der Benutzer das auch sonst dürfte
      const isAdmin = !!(getDb().prepare('SELECT is_admin FROM users WHERE id = ?').get(ctx.userId) as { is_admin: number } | undefined)?.is_admin;
      const create = ctx.byAdmin || isAdmin || !ttAdmin.get().masterDataAdminOnly;
      let createdMaster = false;
      getDb().transaction(() => {
        const before = (getDb().prepare('SELECT (SELECT COUNT(*) FROM tt_customers) + (SELECT COUNT(*) FROM tt_projects) + (SELECT COUNT(*) FROM tt_activities) AS n').get() as { n: number }).n;
        const maps = importMaster(file, ctx, { overwrite: false, create });
        const after = (getDb().prepare('SELECT (SELECT COUNT(*) FROM tt_customers) + (SELECT COUNT(*) FROM tt_projects) + (SELECT COUNT(*) FROM tt_activities) AS n').get() as { n: number }).n;
        createdMaster = after > before;
        if (!create && maps.missing) ctx.warn('Fehlende Kunden, Projekte bzw. Tätigkeiten darf hier nur die Administration anlegen');
        importEntries(list, maps, ctx);
      })();
      ctx.app.bus.publish(ctx.userId, { type: 'timetrack.changed', scope: 'entries' });
      if (createdMaster) for (const id of ctx.app.bus.onlineUserIds()) ctx.app.bus.publish(id, { type: 'timetrack.changed', scope: 'masterdata' });
    },
  },
];
