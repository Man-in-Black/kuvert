import { lazy, Suspense } from 'react';
import { Mail } from 'lucide-react';
import type { WebModule } from '@/modules/types';
import { Spinner } from '@/components/ui';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { ComposerHost } from './compose/ComposerHost';
import { MailDock } from './MailDock';
import { useUnifiedUnread } from './hooks';
import { mailSearch } from './search';
import { lastMailView } from './last-view';

const MailPage = lazy(() => import('./MailPage').then((m) => ({ default: m.MailPage })));
const ComposeWindowPage = lazy(() => import('./compose/ComposeWindow').then((m) => ({ default: m.ComposeWindowPage })));
const MessageWindowPage = lazy(() => import('./MessageWindow').then((m) => ({ default: m.MessageWindowPage })));

const fallback = (
  <div className="flex h-full items-center justify-center">
    <Spinner />
  </div>
);

/**
 * Mail-Modul: Posteingang, Ordner, Lesen, Verfassen.
 * Der ComposerHost läuft als Dienst, damit openCompose() aus allen Bereichen funktioniert.
 * Verfassen und Lesen im eigenen Browserfenster laufen als eigenständige Fenster (window/compose, window/mail).
 */
const mod: WebModule = {
  id: 'mail',
  search: [mailSearch],
  nav: [{ path: 'mail', label: 'Mail', icon: Mail, order: 10, useBadge: useUnifiedUnread, lastPath: lastMailView }],
  routes: [
    {
      path: 'mail/*',
      element: (
        <ErrorBoundary label="Mail">
          <Suspense fallback={fallback}>
            <MailPage />
          </Suspense>
        </ErrorBoundary>
      ),
    },
  ],
  windows: [
    {
      path: 'window/compose',
      element: (
        <Suspense fallback={fallback}>
          <ComposeWindowPage />
        </Suspense>
      ),
    },
    {
      path: 'window/mail',
      element: (
        <ErrorBoundary label="Nachricht">
          <Suspense fallback={fallback}>
            <MessageWindowPage />
          </Suspense>
        </ErrorBoundary>
      ),
    },
  ],
  services: [ComposerHost, MailDock],
};

export default mod;
