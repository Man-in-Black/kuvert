/**
 * Beitrittsseite für Chat-Einladungen (/invite/<token>):
 *  - ohne Anmeldung: Gastkonto anlegen (Name, E-Mail, Passwort) oder mit bestehendem Konto anmelden
 *  - angemeldet: Einladung mit dem eigenen Konto annehmen
 * Danach geht es direkt in den Chat.
 */
import { useState, type FormEvent, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { MessagesSquare } from 'lucide-react';
import type { ChatInviteAccepted, ChatInvitePublic, LoginResult, SsoInfo, User } from '@kuvert/shared';
import { api, errorMessage } from '@/lib/api';
import { Button, Field, Input, Spinner } from '@/components/ui';
import { BrandMark, ErrorBox } from './AuthLayout';
import { LoginPage } from './Login';
import { PasswordStrength } from './PasswordStrength';

export const inviteToken = (pathname: string) => pathname.match(/^\/invite\/([\w-]{20,64})\/?$/)?.[1] ?? null;

function Card({ children }: { children: ReactNode }) {
  return (
    <div className="auth-backdrop flex min-h-full items-center justify-center p-4">
      <div className="w-full max-w-[420px]">
        <div className="mb-6 flex items-center justify-center gap-2.5">
          <BrandMark className="h-9 w-9" />
          <span className="text-lg font-semibold tracking-tight">Kuvert</span>
        </div>
        <div className="rounded-2xl border border-border/80 bg-surface/90 p-6 shadow-pop backdrop-blur-xl sm:p-7">{children}</div>
      </div>
    </div>
  );
}

/** Nach dem Beitritt: Seite neu laden, damit die passende Oberfläche (ggf. nur Chat) startet */
function goToChat(conversationId: string | null) {
  window.location.replace(conversationId ? `/chat/${encodeURIComponent(conversationId)}` : '/chat');
}

export function InvitePage({ token, user, sso }: { token: string; user: User | null; sso: SsoInfo | null }) {
  const [showLogin, setShowLogin] = useState(false);
  const info = useQuery({
    queryKey: ['chat', 'invite', token],
    queryFn: () => api<ChatInvitePublic>(`/chat/join/${encodeURIComponent(token)}`),
    retry: false,
  });

  if (showLogin && !user) {
    // Nach der Anmeldung bleibt die Adresse /invite/<token> → diese Seite erscheint wieder (angemeldet)
    return <LoginPage setup={false} allowRegistration={false} sso={sso} />;
  }

  if (info.isLoading) {
    return (
      <Card>
        <div className="flex justify-center p-6">
          <Spinner />
        </div>
      </Card>
    );
  }

  if (info.error || !info.data) {
    return (
      <Card>
        <h1 className="mb-2 text-lg font-semibold">Einladung nicht verfügbar</h1>
        <p className="text-sm text-muted">{info.error ? errorMessage(info.error) : 'Diese Einladung ist ungültig.'}</p>
        <p className="mt-3 text-sm text-muted">Bitte die Person, die dich eingeladen hat, um einen neuen Link.</p>
        <Button className="mt-5 w-full" onClick={() => window.location.replace('/')}>
          Zur Anmeldung
        </Button>
      </Card>
    );
  }

  const i = info.data;
  const header = (
    <div className="mb-5 flex items-start gap-3">
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
        <MessagesSquare className="h-5 w-5" />
      </span>
      <div className="min-w-0">
        <h1 className="text-lg font-semibold leading-snug">{i.conversationName ? `Einladung in „${i.conversationName}“` : `Chat mit ${i.inviterName}`}</h1>
        <p className="text-sm text-muted">
          {i.inviterName} lädt dich zum Chat bei {i.appName} ein.
        </p>
        {i.note && <p className="mt-1 text-xs text-muted">Einladung für: {i.note}</p>}
      </div>
    </div>
  );

  return (
    <Card>
      {header}
      {user ? (
        <AcceptAsUser token={token} user={user} />
      ) : (
        <>
          {i.canRegister ? (
            <RegisterForm token={token} />
          ) : (
            <p className="text-sm text-muted">Neue Gastkonten sind hier nicht möglich – bitte mit einem bestehenden Konto anmelden.</p>
          )}
          <div className="mt-5 border-t border-border pt-4 text-center text-sm text-muted">
            Schon ein Konto?{' '}
            <button type="button" className="font-medium text-primary hover:underline" onClick={() => setShowLogin(true)}>
              Anmelden
            </button>
          </div>
        </>
      )}
    </Card>
  );
}

function AcceptAsUser({ token, user }: { token: string; user: User }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api<ChatInviteAccepted>(`/chat/join/${encodeURIComponent(token)}/accept`, { method: 'POST', body: {} });
      goToChat(res.conversationId);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };
  return (
    <div className="space-y-4">
      <p className="text-sm">
        Du bist angemeldet als <span className="font-medium">{user.name}</span> ({user.email}).
      </p>
      {error && <ErrorBox>{error}</ErrorBox>}
      <Button variant="primary" className="w-full" loading={busy} onClick={() => void accept()}>
        Einladung annehmen
      </Button>
      <Button variant="ghost" className="w-full" onClick={() => window.location.replace('/')}>
        Abbrechen
      </Button>
    </div>
  );
}

function RegisterForm({ token }: { token: string }) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api<LoginResult & ChatInviteAccepted>(`/chat/join/${encodeURIComponent(token)}/register`, {
        method: 'POST',
        body: { name: name.trim(), email: email.trim(), password },
      });
      goToChat(res.conversationId);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <form className="space-y-3" onSubmit={(e) => void submit(e)}>
      <p className="text-sm text-muted">Lege ein Gastkonto an – damit kannst du jederzeit wieder in den Chat zurückkehren.</p>
      <Field label="Dein Name">
        <Input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" maxLength={200} required autoFocus />
      </Field>
      <Field label="E-Mail-Adresse" hint="Damit meldest du dich künftig an">
        <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" maxLength={200} required />
      </Field>
      <Field label="Passwort" hint="Mindestens 8 Zeichen">
        <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" minLength={8} required />
        <PasswordStrength value={password} />
      </Field>
      {error && <ErrorBox>{error}</ErrorBox>}
      <Button type="submit" variant="primary" className="w-full" loading={busy} disabled={!name.trim() || !email.trim() || password.length < 8}>
        Beitreten
      </Button>
    </form>
  );
}
