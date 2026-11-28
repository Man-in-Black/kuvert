/**
 * Vom Admin gepflegte Benutzergruppen. Mitglieder einer Gruppe sehen sich gegenseitig
 * im Chat-Verzeichnis – so lassen sich Gäste (die sonst niemanden sehen) gezielt
 * mit Kolleginnen, Kollegen oder anderen Gästen zusammenbringen.
 */
import type { UserGroup } from '@kuvert/shared';
import { uuid } from './crypto.js';
import { getDb } from './db.js';
import { BadRequestError, NotFoundError } from './errors.js';

interface GroupRow {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
}

const db = () => getDb();

function existingUserIds(ids: string[]): string[] {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  const rows = db()
    .prepare(`SELECT id FROM users WHERE id IN (${unique.map(() => '?').join(',')})`)
    .all(...unique) as { id: string }[];
  return rows.map((r) => r.id);
}

export const userGroups = {
  list(): UserGroup[] {
    const rows = db().prepare('SELECT * FROM user_groups ORDER BY name COLLATE NOCASE').all() as GroupRow[];
    const members = new Map<string, string[]>();
    for (const m of db().prepare('SELECT group_id, user_id FROM user_group_members').all() as { group_id: string; user_id: string }[]) {
      members.set(m.group_id, [...(members.get(m.group_id) ?? []), m.user_id]);
    }
    return rows.map((r) => ({ id: r.id, name: r.name, description: r.description, memberIds: members.get(r.id) ?? [], createdAt: r.created_at }));
  },

  get(id: string): UserGroup {
    const g = this.list().find((x) => x.id === id);
    if (!g) throw new NotFoundError('Gruppe');
    return g;
  },

  /** Nur vorhandene Gruppen-IDs aus einer Liste */
  existingIds(ids: string[]): string[] {
    const unique = [...new Set(ids)];
    if (!unique.length) return [];
    const rows = db()
      .prepare(`SELECT id FROM user_groups WHERE id IN (${unique.map(() => '?').join(',')})`)
      .all(...unique) as { id: string }[];
    return rows.map((r) => r.id);
  },

  create(input: { name: string; description?: string | null; memberIds?: string[] }): UserGroup {
    const name = input.name.trim();
    if (!name) throw new BadRequestError('Bitte einen Namen angeben');
    const id = uuid();
    db().transaction(() => {
      db().prepare('INSERT INTO user_groups (id, name, description) VALUES (?, ?, ?)').run(id, name, input.description?.trim() || null);
      this.setMembers(id, input.memberIds ?? []);
    })();
    return this.get(id);
  },

  update(id: string, patch: { name?: string; description?: string | null; memberIds?: string[] }): UserGroup {
    const g = this.get(id);
    db().transaction(() => {
      const name = patch.name === undefined ? g.name : patch.name.trim();
      if (!name) throw new BadRequestError('Bitte einen Namen angeben');
      const description = patch.description === undefined ? g.description : patch.description?.trim() || null;
      db().prepare('UPDATE user_groups SET name = ?, description = ? WHERE id = ?').run(name, description, id);
      if (patch.memberIds) this.setMembers(id, patch.memberIds);
    })();
    return this.get(id);
  },

  setMembers(id: string, userIds: string[]) {
    db().prepare('DELETE FROM user_group_members WHERE group_id = ?').run(id);
    const ins = db().prepare('INSERT INTO user_group_members (group_id, user_id) VALUES (?, ?)');
    for (const u of existingUserIds(userIds)) ins.run(id, u);
  },

  /** Benutzer in Gruppen aufnehmen (z. B. Gast nach dem Beitritt über einen Einladungslink) */
  addUser(userId: string, groupIds: string[]) {
    const ins = db().prepare('INSERT OR IGNORE INTO user_group_members (group_id, user_id) VALUES (?, ?)');
    for (const g of this.existingIds(groupIds)) ins.run(g, userId);
  },

  delete(id: string) {
    this.get(id);
    db().prepare('DELETE FROM user_groups WHERE id = ?').run(id);
  },
};
