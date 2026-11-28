import { useEffect, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Fingerprint, KeyRound, LogIn, ShieldCheck, UserPlus } from 'lucide-react';
import type { LoginResult, SsoInfo } from '@kuvert/shared';
import { api, errorMessage } from '@/lib/api';
import { qk } from '@/lib/queries';
import { Button, Field, Input } from '@/components/ui';
import { AuthHeading, AuthLayout, ErrorBox } from './AuthLayout';
import { CodeInput } from './CodeInput';

const SSO_ERRORS: Record<string, string> = {
  state: 'Die Anmeldung ist abgelaufen – bitte erneut versuchen.',
  denied: 'Die Anmeldung wurde beim Anmeldedienst abgebrochen.',
  no_email: 'Der Anmeldedienst liefert keine E-Mail-Adresse.',
  not_allowed: 'Dein Konto ist für Kuvert nicht freigeschaltet.',
  no_account: 'Für deine E-Mail-Adresse gibt es kein Kuvert-Konto. Bitte wende dich an die Administration.',
  disabled: 'Dieses Benutzerkonto ist deaktiviert.',
  unavailable: 'Die Anmeldung per SSO ist nicht eingerichtet.',
  unreachable: 'Der Anmeldedienst ist gerade nicht erreichbar.',
  link_denied: 'Dein Kuvert-Konto konnte nicht automatisch verknüpft werden – bitte wende dich an die Administration.',
};

/** Fehler aus der SSO-Rückleitung (?sso_error=…) einmalig lesen und aus der Adresse entfernen */
function useSsoError(): string | null {
  const [error] = useState(() => {
    const code = new URLSearchParams(window.location.search).get('sso_error');
    // Object.hasOwn: Werte wie „constructor“ oder „__proto__“ aus der Adresse nicht als Eintrag lesen
    return code ? (Object.hasOwn(SSO_ERRORS, code) ? SSO_ERRORS[code]! : 'Die Anmeldung per SSO ist fehlgeschlagen.') : null;
  });
  useEffect(() => {
    if (!error) return;
    const url = new URL(window.location.href);
    url.searchParams.delete('sso_error');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  }, [error]);
  return error;
}

/** Anmeldung (inkl. zweitem Faktor und SSO), Registrierung bzw. Ersteinrichtung (erster Benutzer = Administrator). */
export function LoginPage({ setup, allowRegistration, sso }: { setup: boolean; allowRegistration: boolean; sso: SsoInfo | null }) {
  const qc = useQueryClient();
  const [mode, setMode] = useState<'login' | 'register'>(setup ? 'register' : 'login');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [ticket, setTicket] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const ssoError = useSsoError();
  const [error, setError] = useState<string | null>(ssoError);
  const [ssoBusy, setSsoBusy] = useState(false);
  /** Nur SSO: Passwortformular als Notzugang für Administratoren aufklappen */
  const [showPassword, setShowPassword] = useState(false);

  const finish = async () => {
    // Nichts aus einer früheren Sitzung (anderer Benutzer im selben Tab) weiterverwenden. Wie qc.clear(), aber die
    // App-Info bleibt im Cache: Die Anmeldeweiche (AuthGate) beobachtet sie – nach clear() fände invalidateQueries
    // keine Abfrage mehr, und die Oberfläche bliebe bis zum nächsten Rendern auf der Anmeldeseite stehen.
    qc.removeQueries({ predicate: (q) => q.queryKey[0] !== qk.app[0] });
    await qc.invalidateQueries({ queryKey: qk.app });
  };

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === 'login') {
        const res = await api<LoginResult>('/auth/login', { method: 'POST', body: { email, password } });
        if (res.twoFactorRequired) {
          setTicket(res.ticket);
          setCode('');
          return;
        }
      } else {
        await api(setup ? '/auth/setup' : '/auth/register', { method: 'POST', body: { email, name, password } });
      }
      await finish();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const submitCode = async (value = code) => {
    if (!ticket || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api('/auth/login/2fa', { method: 'POST', body: { ticket, code: value } });
      await finish();
    } catch (err) {
      const msg = errorMessage(err);
      setError(msg);
      setCode('');
      if (/abgelaufen/i.test(msg)) setTicket(null);
    } finally {
      setBusy(false);
    }
  };

  /* ───────────── Schritt 2: zweiter Faktor ───────────── */
  if (ticket) {
    return (
      <AuthLayout>
        <AuthHeading
          icon={<ShieldCheck />}
          title="Bestätigung erforderlich"
          subtitle={
            useRecovery
              ? 'Gib einen deiner Wiederherstellungscodes ein. Jeder Code ist nur einmal gültig.'
              : 'Gib den 6-stelligen Code aus deiner Authenticator-App ein.'
          }
        />
        <form
          className="space-y-5"
          onSubmit={(e) => {
            e.preventDefault();
            void submitCode();
          }}
        >
          {useRecovery ? (
            <Field label="Wiederherstellungscode">
              <Input
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="xxxxx-xxxxx"
                autoFocus
                autoComplete="off"
                className="h-11 font-mono tracking-wider"
              />
            </Field>
          ) : (
            <CodeInput value={code} onChange={setCode} onComplete={(v) => void submitCode(v)} disabled={busy} />
          )}
          {error && <ErrorBox>{error}</ErrorBox>}
          <Button type="submit" variant="primary" size="lg" className="w-full justify-center" loading={busy} disabled={useRecovery ? code.trim().length < 10 : code.length < 6}>
            Bestätigen
          </Button>
          <div className="flex items-center justify-between text-xs">
            <button
              type="button"
              className="inline-flex items-center gap-1 text-muted transition-colors hover:text-fg"
              onClick={() => {
                setTicket(null);
                setError(null);
                setCode('');
              }}
            >
              <ArrowLeft className="h-3.5 w-3.5" /> Zurück
            </button>
            <button
              type="button"
              className="font-medium text-primary hover:underline"
              onClick={() => {
                setUseRecovery((v) => !v);
                setCode('');
                setError(null);
              }}
            >
              {useRecovery ? 'Authenticator-Code verwenden' : 'Wiederherstellungscode verwenden'}
            </button>
          </div>
        </form>
      </AuthLayout>
    );
  }

  /* ───────────── Schritt 1: Zugangsdaten ───────────── */
  const isRegister = mode === 'register';
  const ssoButton = !setup && !isRegister && sso;
  const passwordForm = setup || !sso || sso.passwordLogin || showPassword;
  const startSso = () => {
    setSsoBusy(true);
    window.location.href = '/api/auth/sso/start';
  };
  return (
    <AuthLayout>
      <AuthHeading
        icon={setup ? <KeyRound /> : isRegister ? <UserPlus /> : <LogIn />}
        title={setup ? 'Willkommen bei Kuvert' : isRegister ? 'Konto erstellen' : 'Willkommen zurück'}
        subtitle={
          setup
            ? 'Lege das Administrator-Konto an. Weitere Benutzer verwaltest du anschließend im Admin-Bereich.'
            : isRegister
              ? 'Erstelle ein neues Benutzerkonto.'
              : sso && !sso.passwordLogin
                ? 'Melde dich über den Anmeldedienst deiner Organisation an.'
                : 'Melde dich mit deiner E-Mail-Adresse an.'
        }
      />
      {ssoButton && (
        <div className="space-y-4">
          <Button variant={sso.passwordLogin ? 'secondary' : 'primary'} size="lg" className="w-full justify-center" loading={ssoBusy} onClick={startSso} icon={<Fingerprint />}>
            {sso.label}
          </Button>
          {error && !passwordForm && <ErrorBox>{error}</ErrorBox>}
          {passwordForm ? (
            <div className="flex items-center gap-3 text-xs text-subtle">
              <div className="h-px flex-1 bg-border" />
              oder mit Passwort
              <div className="h-px flex-1 bg-border" />
            </div>
          ) : (
            <p className="pt-1 text-center text-xs">
              <button type="button" className="text-muted transition-colors hover:text-fg" onClick={() => setShowPassword(true)}>
                Notzugang für Administratoren
              </button>
            </p>
          )}
        </div>
      )}
      {passwordForm && <form onSubmit={submit} className={ssoButton ? 'mt-4 space-y-4' : 'space-y-4'}>
        {isRegister && (
          <Field label="Name">
            <Input value={name} onChange={(e) => setName(e.target.value)} required autoComplete="name" className="h-10" placeholder="Max Mustermann" />
          </Field>
        )}
        <Field label="E-Mail">
          <Input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            autoFocus
            autoComplete="username"
            className="h-10"
            placeholder="name@firma.de"
          />
        </Field>
        <Field label="Passwort" hint={isRegister ? 'Mindestens 8 Zeichen' : undefined}>
          <Input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            minLength={isRegister ? 8 : undefined}
            autoComplete={isRegister ? 'new-password' : 'current-password'}
            className="h-10"
          />
        </Field>
        {error && <ErrorBox>{error}</ErrorBox>}
        <Button type="submit" variant="primary" size="lg" className="mt-2 w-full justify-center" loading={busy}>
          {setup ? 'Einrichten & loslegen' : isRegister ? 'Registrieren' : 'Anmelden'}
        </Button>
        {!setup && allowRegistration && (!sso || sso.passwordLogin) && (
          <p className="pt-1 text-center text-xs text-muted">
            {isRegister ? 'Bereits registriert? ' : 'Noch kein Konto? '}
            <button
              type="button"
              className="font-medium text-primary hover:underline"
              onClick={() => {
                setMode(isRegister ? 'login' : 'register');
                setError(null);
              }}
            >
              {isRegister ? 'Anmelden' : 'Jetzt registrieren'}
            </button>
          </p>
        )}
      </form>}
    </AuthLayout>
  );
}
