import { lazy, Suspense, useEffect } from 'react';
import { BrowserRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { Toaster } from 'sonner';
import '@fontsource-variable/inter';
import type { AppInfo, UserSettings } from '@kuvert/shared';
import { ApiError, setUnauthorizedHandler } from '@/lib/api';
import { announceLogin, connectEvents, disconnectEvents, installCrossWindowSync, installQueryInvalidation, onLoginElsewhere, onLogoutElsewhere } from '@/lib/events';
import { clearUserStorage, hadUser, logoutFromElsewhere, pageUser, userSwitched } from '@/lib/logout-cleanup';
import { qk, useAppInfo, useSettings } from '@/lib/queries';
import { useApplyTheme } from '@/lib/theme';
import { ModulesProvider } from '@/modules/context';
import { AppShell } from '@/layout/AppShell';
import { StandaloneWindow, WINDOW_PREFIX } from '@/layout/StandaloneWindow';
import { LoginPage } from '@/pages/Login';
import { ForcedPasswordPage, ForcedTwoFactorPage } from '@/pages/ForcedSteps';
import { BrandMark } from '@/pages/AuthLayout';
import { InvitePage, inviteToken } from '@/pages/InvitePage';

/** Gastseite für Einladungslinks (/join/<token>) – erst bei Bedarf laden */
const GuestJoinPage = lazy(() => import('@/features/meet/JoinPages'));
const joinToken = (pathname: string) => pathname.match(/^\/join\/([\w-]{16,64})\/?$/)?.[1] ?? null;

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
    },
  },
});

const THEME_KEY = 'kuvert.theme';

function storedTheme(): UserSettings['theme'] {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'dark' || v === 'light' ? v : 'system';
  } catch {
    return 'system';
  }
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AuthGate />
      </BrowserRouter>
    </QueryClientProvider>
  );
}

/** Theme für Seiten ohne Anmeldung (zuletzt verwendetes Theme des Benutzers) */
function PublicTheme() {
  useApplyTheme(storedTheme(), 'comfortable');
  return null;
}

function AuthGate() {
  const qc = useQueryClient();
  const location = useLocation();
  const { data: app, isLoading, error } = useAppInfo();

  useEffect(() => {
    // Sitzung beendet (abgemeldet, widerrufen, gesperrt): Inhalte der bisherigen Person nicht im Cache bzw. Speicher
    // stehen lassen – nur die App-Info bleibt (sie entscheidet, ob die Anmeldeseite erscheint) und wird neu geladen.
    // Modul-Zustände (offene Entwürfe) bleiben bewusst im Speicher, solange sich DIESELBE Person wieder anmeldet;
    // meldet sich eine andere an, lädt der Tab neu (userSwitched unten).
    setUnauthorizedHandler(() => {
      clearUserStorage();
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== qk.app[0] });
      void qc.invalidateQueries({ queryKey: qk.app });
    });
  }, [qc]);

  // Abmelden in einem anderen Tab/Fenster (gleiche Sitzung): hier ebenfalls Speicher leeren und neu laden
  useEffect(() => onLogoutElsewhere(() => logoutFromElsewhere(qc)), [qc]);

  // Anmeldung (Passwort, 2FA, SSO, Einladung …) an andere Tabs/Fenster melden: Das Sitzungs-Cookie gilt für alle Tabs –
  // zeigt ein Tab noch Daten eines ANDEREN Benutzers, lädt er neu; ohne bzw. mit abgelaufener Anmeldung lädt er die App-Info
  const userId = app?.user?.id ?? null;
  useEffect(() => {
    if (userId) announceLogin(userId);
  }, [userId]);
  useEffect(
    () =>
      onLoginElsewhere((id) => {
        const shown = pageUser();
        if (shown && shown !== id) return window.location.reload();
        if (qc.getQueryData<AppInfo>(qk.app)?.user?.id !== id) void qc.invalidateQueries({ queryKey: qk.app });
      }),
    [qc],
  );

  // Aus dem Back-Forward-Cache zurückgeholte Seite (z. B. „Zurück“ nach dem Abmelden) zeigte sonst den eingefrorenen
  // Stand der vorherigen Sitzung samt Modul-Zuständen → neu laden, sobald hier schon jemand angemeldet war
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted && hadUser()) window.location.reload();
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  if (isLoading) {
    return (
      <>
        <PublicTheme />
        <div className="flex h-full flex-col items-center justify-center gap-4">
          <BrandMark className="h-12 w-12 animate-pulse" />
        </div>
      </>
    );
  }
  if (error || !app) {
    return (
      <>
        <PublicTheme />
        <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
          <BrandMark className="h-10 w-10 opacity-60" />
          <div className="font-medium">Server nicht erreichbar</div>
          <button className="text-sm text-primary hover:underline" onClick={() => qc.invalidateQueries({ queryKey: qk.app })}>
            Erneut versuchen
          </button>
        </div>
      </>
    );
  }
  // Einladungslink ohne Anmeldung: als Gast beitreten (Anmelden ist dort auch möglich)
  const guestToken = !app.setupRequired && !app.user ? joinToken(location.pathname) : null;
  if (guestToken) {
    return (
      <>
        <PublicTheme />
        <Suspense fallback={null}>
          <GuestJoinPage token={guestToken} />
        </Suspense>
      </>
    );
  }
  // Chat-Einladung (/invite/<token>): Gastkonto anlegen, anmelden oder mit eigenem Konto annehmen
  const chatInvite = !app.setupRequired ? inviteToken(location.pathname) : null;
  if (chatInvite && !app.user) {
    return (
      <>
        <PublicTheme />
        <InvitePage token={chatInvite} user={null} sso={app.sso} />
      </>
    );
  }
  if (app.setupRequired || !app.user) {
    return (
      <>
        <PublicTheme />
        <LoginPage setup={app.setupRequired} allowRegistration={app.allowRegistration} sso={app.sso} />
      </>
    );
  }
  // Anderer Benutzer als bisher in diesem Tab (z. B. Anmeldung nach abgelaufener Sitzung, Einladungs-/Gast-Anmeldung):
  // hart neu laden, damit keine Modul-Zustände der vorherigen Person (Verfassen-Fenster, KI-Chat …) sichtbar werden
  if (userSwitched(app.user.id)) return <Reloading />;
  if (app.user.mustChangePassword) {
    return (
      <>
        <PublicTheme />
        <ForcedPasswordPage />
      </>
    );
  }
  if (app.user.mustSetup2fa) {
    return (
      <>
        <PublicTheme />
        <ForcedTwoFactorPage />
      </>
    );
  }
  if (chatInvite) {
    return (
      <>
        <PublicTheme />
        <InvitePage token={chatInvite} user={app.user} sso={app.sso} />
      </>
    );
  }
  return <LoggedIn />;
}

/** Platzhalter, während der Tab neu lädt */
function Reloading() {
  useEffect(() => window.location.reload(), []);
  return (
    <>
      <PublicTheme />
      <div className="flex h-full flex-col items-center justify-center gap-4">
        <BrandMark className="h-12 w-12 animate-pulse" />
      </div>
    </>
  );
}

function LoggedIn() {
  const qc = useQueryClient();
  const { settings } = useSettings();
  useApplyTheme(settings.theme, settings.density);
  // Eigenständige Fenster (z. B. Verfassen-Popup): ohne Navigation und Live-Ereignisse
  const standalone = useLocation().pathname.startsWith(WINDOW_PREFIX);

  useEffect(() => {
    try {
      localStorage.setItem(THEME_KEY, settings.theme);
    } catch {
      /* egal */
    }
  }, [settings.theme]);

  // Änderungen aus anderen Fenstern (z. B. Lesefenster) übernehmen – auch in eigenständigen Fenstern
  useEffect(() => installCrossWindowSync(qc), [qc]);

  useEffect(() => {
    if (standalone) return;
    connectEvents();
    const off = installQueryInvalidation(qc);
    return () => {
      off();
      disconnectEvents();
    };
  }, [qc, standalone]);

  return (
    <ModulesProvider>
      {standalone ? <StandaloneWindow /> : <AppShell />}
      <Toaster
        richColors
        closeButton
        position="bottom-right"
        theme={settings.theme === 'system' ? 'system' : settings.theme}
        toastOptions={{ className: 'rounded-xl! shadow-pop! font-sans!' }}
      />
    </ModulesProvider>
  );
}
