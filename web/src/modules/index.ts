/**
 * Registry aller Frontend-Module. Reihenfolge = Priorität bei Erweiterungspunkten.
 */
import type { ModuleActivationContext, WebModule } from './types';
import mail from '@/features/mail/module';
import calendar from '@/features/calendar/module';
import contacts from '@/features/contacts/module';
import tasks from '@/features/tasks/module';
import notes from '@/features/notes/module';
import files from '@/features/files/module';
import settings from '@/features/settings/module';
import ai from '@/features/ai/module';
import smime from '@/features/smime/module';
import meetings from '@/features/meetings/module';
import notifications from '@/features/notifications/module';
import admin from '@/features/admin/module';
import profile from '@/features/profile/module';
import mailcow from '@/features/mailcow/module';
import archive from '@/features/archive/module';
import search from '@/features/search/module';
import chat from '@/features/chat/module';
import triage from '@/features/triage/module';
import threecx, { phoneModule } from '@/features/threecx/module';
import timetrack from '@/features/timetrack/module';
import meet, { meetAdhocModule, meetAdminModule } from '@/features/meet/module';
import paperless, { paperlessAdminModule } from '@/features/paperless/module';
import bookstack, { bookstackAdminModule } from '@/features/bookstack/module';

export const allModules: WebModule[] = [
  mail,
  chat,
  calendar,
  contacts,
  phoneModule,
  tasks,
  notes,
  timetrack,
  files,
  archive,
  settings,
  search,
  profile,
  admin,
  ai,
  triage,
  smime,
  meetings,
  notifications,
  mailcow,
  threecx,
  meet,
  meetAdminModule,
  meetAdhocModule,
  paperless,
  paperlessAdminModule,
  bookstack,
  bookstackAdminModule,
];

/** Gäste (per Einladung): nur Chat, Anrufe, Benachrichtigungen und die passenden Einstellungen */
const GUEST_MODULES = new Set(['chat', 'meet', 'notifications', 'settings', 'profile']);
const GUEST_SETTINGS = new Set(['general', 'info', 'profile', 'security', 'chat', 'notifications']);

export function activeModules(ctx: ModuleActivationContext): WebModule[] {
  const active = allModules.filter((m) => (!m.feature || ctx.app.features[m.feature]) && (!m.isActive || m.isActive(ctx)));
  if (!ctx.app.user?.isGuest) return active;
  return active
    .filter((m) => GUEST_MODULES.has(m.id))
    .map((m) => (m.settings ? { ...m, settings: m.settings.filter((s) => GUEST_SETTINGS.has(s.id)) } : m));
}
