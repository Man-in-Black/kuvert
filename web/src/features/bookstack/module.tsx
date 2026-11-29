/**
 * BookStack: eigener Bereich „Wiki“ (Bücher durchblättern, suchen, Seiten lesen und per Mail senden),
 * Seitenlinks im Editor („Anhängen → Aus BookStack …“) und im Chat („Anhängen → Wiki-Seite verlinken …“) einfügen, Mails als Wiki-Seite ablegen
 * (Buch-Symbol in der Nachrichtenansicht) und Benutzer-Einstellungen (persönlicher API-Token).
 * Die Admin-Einstellungen stecken in einem eigenen Modul, da sie auch bei deaktiviertem Feature
 * erreichbar sein müssen. Den KI-Chat erweitert das Wiki über den Schalter „Wiki durchsuchen“.
 */
import { lazy, Suspense } from 'react';
import { BookOpen } from 'lucide-react';
import type { LinkSourceDialogProps, WebModule } from '@/modules/types';
import { Skeleton } from '@/components/ui';
import type { AttachSourceDialogProps, MessageExtensionProps } from '@/features/mail/extension-types';

const PageLazy = lazy(() => import('./BookStackPage').then((m) => ({ default: m.BookStackPage })));
const SettingsLazy = lazy(() => import('./BookStackSettings').then((m) => ({ default: m.BookStackSettingsSection })));
const AdminLazy = lazy(() => import('./BookStackSettings').then((m) => ({ default: m.BookStackAdminSection })));
const PickerLazy = lazy(() => import('./BookStackPicker').then((m) => ({ default: m.BookStackPicker })));
const SaveLazy = lazy(() => import('./SaveToBookStack').then((m) => ({ default: m.SaveToBookStackAction })));

const Fallback = () => <Skeleton className="h-40 w-full rounded-2xl" />;

function WikiRoute() {
  return (
    <Suspense fallback={<div className="p-6"><Fallback /></div>}>
      <PageLazy />
    </Suspense>
  );
}

function BookStackSettings() {
  return (
    <Suspense fallback={<Fallback />}>
      <SettingsLazy />
    </Suspense>
  );
}

function BookStackAdmin() {
  return (
    <Suspense fallback={<Fallback />}>
      <AdminLazy />
    </Suspense>
  );
}

/** Dialog erst beim Öffnen nachladen */
function BookStackPickerDialog(props: AttachSourceDialogProps | LinkSourceDialogProps) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <PickerLazy {...props} />
    </Suspense>
  );
}

function SaveToBookStack(props: MessageExtensionProps) {
  return (
    <Suspense fallback={null}>
      <SaveLazy {...props} />
    </Suspense>
  );
}

export const bookstackAdminModule: WebModule = {
  id: 'bookstack-admin',
  isActive: ({ app }) => !!app.user?.isAdmin && app.modules.some((m) => m.id === 'bookstack'),
  admin: [{ id: 'bookstack', label: 'BookStack', icon: BookOpen, order: 65, component: BookStackAdmin }],
};

const mod: WebModule = {
  id: 'bookstack',
  feature: 'bookstack',
  nav: [{ path: 'wiki', label: 'Wiki', icon: BookOpen, order: 45.6 }],
  routes: [{ path: 'wiki/*', element: <WikiRoute /> }],
  settings: [{ id: 'bookstack', label: 'BookStack', icon: BookOpen, order: 67, component: BookStackSettings }],
  composerAttachSources: [{ id: 'bookstack', label: 'Aus BookStack …', icon: <BookOpen />, dialog: BookStackPickerDialog }],
  chatLinkSources: [{ id: 'bookstack', label: 'Wiki-Seite verlinken …', icon: <BookOpen />, dialog: BookStackPickerDialog }],
  messageActions: [SaveToBookStack],
};

export default mod;
