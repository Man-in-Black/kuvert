/**
 * Einstellungen für BookStack: persönlicher API-Token (Benutzer) und Standard-URL/Aktivierung (Admin).
 */
import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { BookOpen, CheckCircle2, KeyRound, Link2, PlugZap, Trash2 } from 'lucide-react';
import type { BookStackAdminConfig, BookStackUserConfig } from '@kuvert/shared';
import { api, errorMessage } from '@/lib/api';
import { qk } from '@/lib/queries';
import { Badge, Button, Card, Field, Input, PageHeader, Skeleton, Switch, useConfirm } from '@/components/ui';
import { bk, useBookStackAdminConfig, useBookStackBooks, useBookStackConfig } from './api';

/* ───────────────────────────── Token-Formular ───────────────────────────── */

function TokenForm({ config, onSaved, compact }: { config: BookStackUserConfig; onSaved?: () => void; compact?: boolean }) {
  const qc = useQueryClient();
  const [tokenId, setTokenId] = useState(config.tokenId ?? '');
  const [secret, setSecret] = useState('');
  const [url, setUrl] = useState(config.overrideUrl ?? '');
  const [showUrl, setShowUrl] = useState(!config.defaultBaseUrl || !!config.overrideUrl);

  const save = useMutation({
    mutationFn: () =>
      api<BookStackUserConfig>('/bookstack/me/config', {
        method: 'PUT',
        body: { tokenId: tokenId.trim(), ...(secret ? { secret } : {}), baseUrl: showUrl ? url || null : null },
      }),
    onSuccess: (cfg) => {
      qc.setQueryData(bk.config, cfg);
      qc.invalidateQueries({ queryKey: bk.all });
      qc.invalidateQueries({ queryKey: ['ai', 'knowledge-sources'] });
      setSecret('');
      toast.success('Verbindung zu BookStack hergestellt');
      onSaved?.();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const secretNeeded = !config.configured || tokenId.trim() !== (config.tokenId ?? '');

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <Field label="Token-ID" hint={config.configured ? undefined : 'In BookStack unter „Mein Konto“ → „Zugriff & Sicherheit“ → „API-Token“ einen Token erstellen.'}>
        <Input value={tokenId} onChange={(e) => setTokenId(e.target.value)} placeholder="Token-ID" autoComplete="off" className="font-mono" />
      </Field>
      <Field label="Token-Secret" hint={config.configured ? 'Hinterlegt – leer lassen, um es zu behalten.' : 'Wird nur einmal beim Erstellen angezeigt.'}>
        <Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="Secret" autoComplete="off" className="font-mono" />
      </Field>
      {showUrl ? (
        <Field label="Adresse von BookStack" hint={config.defaultBaseUrl ? `Leer = Standard (${config.defaultBaseUrl})` : undefined}>
          <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://wiki.example.com" />
        </Field>
      ) : (
        <button type="button" className="inline-flex items-center gap-1.5 text-xs text-muted hover:text-fg" onClick={() => setShowUrl(true)}>
          <Link2 className="h-3.5 w-3.5" /> Anderen Server verwenden (Standard: {config.defaultBaseUrl})
        </button>
      )}
      <Button
        type="submit"
        variant="primary"
        icon={<PlugZap className="h-4 w-4" />}
        loading={save.isPending}
        disabled={!tokenId.trim() || (secretNeeded && !secret) || (!config.defaultBaseUrl && !url)}
        className={compact ? 'w-full justify-center' : undefined}
      >
        {config.configured ? 'Speichern & prüfen' : 'Verbinden'}
      </Button>
    </form>
  );
}

/** Einstieg (z. B. im Wiki-Bereich oder im Auswahldialog), solange kein Token hinterlegt ist */
export function BookStackSetup() {
  const { data: config } = useBookStackConfig();
  if (!config) return <Skeleton className="h-56 w-full rounded-2xl" />;
  return (
    <div className="mx-auto max-w-md py-4">
      <div className="mb-6 flex flex-col items-center text-center">
        <span className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-primary-soft text-primary ring-1 ring-primary/10">
          <BookOpen className="h-7 w-7" />
        </span>
        <h2 className="text-lg font-semibold tracking-tight">BookStack verbinden</h2>
        <p className="mt-2 max-w-sm text-sm leading-relaxed text-muted">
          Durchsuche das Wiki, füge Seitenlinks in Mails ein und lege Mails als Wiki-Seite ab. Dein persönlicher Token sorgt dafür, dass du nur siehst, was
          du in BookStack sehen darfst.
        </p>
      </div>
      <TokenForm config={config} compact />
    </div>
  );
}

/* ───────────────────────────── Benutzer-Einstellungen ───────────────────────────── */

export function BookStackSettingsSection() {
  const { data: config, isLoading } = useBookStackConfig();
  const books = useBookStackBooks(!!config?.configured);
  const qc = useQueryClient();
  const { confirm, dialog } = useConfirm();

  const remove = async () => {
    if (!(await confirm('Verbindung zu BookStack trennen? Der gespeicherte Token wird gelöscht.', { danger: true }))) return;
    try {
      await api('/bookstack/me/config', { method: 'DELETE' });
      await qc.invalidateQueries({ queryKey: bk.all });
      qc.invalidateQueries({ queryKey: ['ai', 'knowledge-sources'] });
      toast.success('Verbindung getrennt');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader icon={<BookOpen />} title="BookStack" description="Wiki durchsuchen, Seitenlinks in Mails einfügen, Mails als Wiki-Seite ablegen und das Wiki im KI-Chat nutzen." />
      {isLoading || !config ? (
        <Skeleton className="h-40 w-full rounded-2xl" />
      ) : !config.enabled ? (
        <Card>
          <p className="text-sm text-muted">Die BookStack-Anbindung ist vom Administrator deaktiviert.</p>
        </Card>
      ) : (
        <>
          <Card
            title="Zugang"
            icon={<KeyRound />}
            description={config.baseUrl ? `Server: ${config.baseUrl}` : undefined}
            actions={
              config.configured ? (
                <div className="flex items-center gap-2">
                  {books.error ? <Badge tone="danger">Fehler</Badge> : <Badge tone="success">{books.data ? `${books.data.length} ${books.data.length === 1 ? 'Buch' : 'Bücher'}` : 'Verbunden'}</Badge>}
                  <Button size="sm" variant="ghost" className="text-danger" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={remove}>
                    Trennen
                  </Button>
                </div>
              ) : null
            }
          >
            {books.error && <p className="mb-4 text-sm text-danger">{errorMessage(books.error)}</p>}
            <TokenForm config={config} />
          </Card>
          <Card title="So funktioniert's" icon={<BookOpen />}>
            <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted">
              <li>
                Im Bereich <strong className="text-fg">Wiki</strong> Bücher durchblättern, suchen und Seiten lesen – oder direkt in der Befehlspalette (Strg/⌘+K)
                suchen.
              </li>
              <li>
                Im Editor unter <strong className="text-fg">Anhängen → Aus BookStack …</strong> und im Chat unter{' '}
                <strong className="text-fg">Anhängen → Wiki-Seite verlinken …</strong> Links auf Wiki-Seiten einfügen.
              </li>
              <li>
                In einer Mail über das Buch-Symbol die Mail als <strong className="text-fg">Wiki-Seite ablegen</strong> – auf Wunsch mit Anhängen.
              </li>
              <li>
                Im KI-Chat <strong className="text-fg">Wiki durchsuchen</strong> einschalten: Die KI beantwortet Fragen dann mit Seiten aus BookStack als Quellen.
              </li>
              <li>Für den API-Zugriff braucht deine Rolle in BookStack die Berechtigung „Auf System-API zugreifen“.</li>
            </ul>
          </Card>
        </>
      )}
      {dialog}
    </div>
  );
}

/* ───────────────────────────── Admin ───────────────────────────── */

export function BookStackAdminSection() {
  const { data, isLoading } = useBookStackAdminConfig();
  const qc = useQueryClient();
  const [enabled, setEnabled] = useState(false);
  const [baseUrl, setBaseUrl] = useState('');
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string; books?: number } | null>(null);

  useEffect(() => {
    if (data) {
      setEnabled(data.enabled);
      setBaseUrl(data.baseUrl);
    }
  }, [data]);

  const save = useMutation({
    mutationFn: () => api<BookStackAdminConfig>('/bookstack/admin/config', { method: 'PUT', body: { enabled, baseUrl } }),
    onSuccess: (cfg) => {
      qc.setQueryData(bk.adminConfig, cfg);
      qc.invalidateQueries({ queryKey: bk.config });
      qc.invalidateQueries({ queryKey: qk.app }); // Feature-Flag aktualisieren
      toast.success('Gespeichert');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const test = useMutation({
    mutationFn: () => api<{ ok: boolean; message: string; books?: number }>('/bookstack/admin/test', { method: 'POST', body: { baseUrl } }),
    onSuccess: setTestResult,
    onError: (err) => setTestResult({ ok: false, message: errorMessage(err) }),
  });

  return (
    <div className="space-y-6">
      <PageHeader
        icon={<BookOpen />}
        title="BookStack"
        description="Anbindung an das Wiki BookStack (bookstackapp.com). Jeder Benutzer hinterlegt seinen eigenen API-Token – so gelten die Berechtigungen aus BookStack."
      />
      {isLoading ? (
        <Skeleton className="h-40 w-full rounded-2xl" />
      ) : (
        <Card title="Verbindung" icon={<PlugZap />}>
          <div className="space-y-4">
            <Switch checked={enabled} onChange={setEnabled} label="BookStack für alle Benutzer anbieten" />
            <Field label="Standard-Adresse" hint="Adresse der BookStack-Oberfläche, ohne /api">
              <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://wiki.example.com" />
            </Field>
            {testResult && (
              <div
                className={`flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-sm ${
                  testResult.ok ? 'border-success/30 bg-success/5' : 'border-danger/30 bg-danger/5 text-danger'
                }`}
              >
                {testResult.ok && <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />}
                <span>
                  {testResult.message}
                  {testResult.books != null && <> – {testResult.books.toLocaleString('de-DE')} Bücher sichtbar</>}
                </span>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
                Speichern
              </Button>
              <Button loading={test.isPending} disabled={!baseUrl} onClick={() => test.mutate()}>
                Verbindung testen
              </Button>
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}
