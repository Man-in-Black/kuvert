/**
 * Konfiguration exportieren und importieren – für Benutzer (eigene Einstellungen) und die Administration
 * (System + alle Benutzer). Zugangsdaten werden nur mit Passphrase exportiert und liegen dann verschlüsselt in der Datei.
 */
import { useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, CheckCircle2, Download, FileJson, KeyRound, Upload, XCircle } from 'lucide-react';
import {
  CONFIG_FILE_FORMAT,
  type ConfigFile,
  type ConfigImportResult,
  type ConfigImportSectionResult,
  type ConfigSectionsView,
} from '@kuvert/shared';
import { api, errorMessage } from '@/lib/api';
import { useAppInfo } from '@/lib/queries';
import { Badge, Button, Card, Checkbox, Field, Input, Spinner, Switch, useConfirm } from '@/components/ui';

type Mode = 'user' | 'admin';

const PASSPHRASE_MIN = 10;

const base = (mode: Mode) => (mode === 'admin' ? '/admin/config' : '/profile/config');

function download(file: ConfigFile, mode: Mode) {
  const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `kuvert-${mode === 'admin' ? 'system' : 'konfiguration'}-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const formatDate = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' });
};

function PasswordHint() {
  const sso = !!useAppInfo().data?.user?.ssoLinked;
  return sso ? <>Bei Anmeldung über SSO leer lassen.</> : <>Zur Bestätigung, dass wirklich du das bist.</>;
}

/* ═════════════════════════════ Export ═════════════════════════════ */

function ExportCard({ mode, view }: { mode: Mode; view: ConfigSectionsView }) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set(view.sections.map((s) => s.id)));
  const [includeUsers, setIncludeUsers] = useState(true);
  const [withSecrets, setWithSecrets] = useState(false);
  const [passphrase, setPassphrase] = useState('');
  const [repeat, setRepeat] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const passphraseError =
    withSecrets && passphrase && passphrase.length < PASSPHRASE_MIN
      ? `Mindestens ${PASSPHRASE_MIN} Zeichen`
      : withSecrets && repeat && repeat !== passphrase
        ? 'Die Passphrasen stimmen nicht überein'
        : undefined;
  const canExport =
    (selected.size > 0 || (mode === 'admin' && includeUsers)) &&
    !busy &&
    (!withSecrets || (passphrase.length >= PASSPHRASE_MIN && passphrase === repeat));

  const run = async () => {
    setBusy(true);
    try {
      const file = await api<ConfigFile>(`${base(mode)}/export`, {
        method: 'POST',
        body: {
          sections: [...selected],
          includeUsers: mode === 'admin' ? includeUsers : undefined,
          passphrase: withSecrets ? passphrase : undefined,
          password: withSecrets ? password : undefined,
        },
      });
      download(file, mode);
      toast.success(withSecrets ? 'Konfiguration mit verschlüsselten Zugangsdaten exportiert' : 'Konfiguration exportiert');
      setPassword('');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      icon={<Download />}
      title="Exportieren"
      description={
        mode === 'admin'
          ? 'Systemkonfiguration und – wenn gewünscht – alle Benutzer mit ihren Einstellungen, Konten und Signaturen als JSON-Datei.'
          : 'Deine Einstellungen, Konten, Signaturen und Vorlagen als JSON-Datei – zum Sichern oder für eine andere Kuvert-Instanz.'
      }
    >
      <div className="space-y-5">
        <div>
          <div className="mb-2 flex items-center justify-between gap-3">
            <span className="text-xs font-medium text-fg/80">{mode === 'admin' ? 'Systembereiche' : 'Bereiche'}</span>
            <div className="flex gap-1">
              <Button size="sm" variant="ghost" onClick={() => setSelected(new Set(view.sections.map((s) => s.id)))}>
                Alle
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
                Keine
              </Button>
            </div>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            {view.sections.map((s) => (
              <Checkbox
                key={s.id}
                checked={selected.has(s.id)}
                onChange={(v) => toggle(s.id, v)}
                label={
                  <span className="inline-flex items-center gap-1.5">
                    {s.label}
                    {s.hasSecrets && <KeyRound className="h-3 w-3 text-subtle" aria-label="enthält Zugangsdaten" />}
                  </span>
                }
              />
            ))}
          </div>
        </div>

        {mode === 'admin' && (
          <div className="rounded-xl border border-border p-3">
            <Switch checked={includeUsers} onChange={setIncludeUsers} label="Alle Benutzer einschließen" />
            <p className="mt-1.5 text-xs text-muted">
              Je Benutzer: {view.userSections?.map((s) => s.label).join(', ')}. Gäste und Nutzdaten (Mails, Chats, Zeiteinträge) sind nicht enthalten.
            </p>
          </div>
        )}

        <div className="rounded-xl border border-border p-3">
          <Switch checked={withSecrets} onChange={setWithSecrets} label="Zugangsdaten einschließen (Passwörter, Tokens, Schlüssel)" />
          <p className="mt-1.5 text-xs text-muted">
            Bereiche mit <KeyRound className="inline h-3 w-3" /> enthalten Zugangsdaten. Sie werden mit deiner Passphrase verschlüsselt (scrypt + AES-256) –
            ohne Passphrase lässt sich die Datei zwar importieren, Konten müssen dann aber neu verbunden werden.
            {mode === 'admin' && ' Bei Benutzern kommen zusätzlich Passwort-Hash und 2FA mit (nur für neu angelegte Benutzer).'}
          </p>
          {withSecrets && (
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <Field label="Passphrase" error={passphraseError}>
                <Input type="password" autoComplete="new-password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
              </Field>
              <Field label="Passphrase wiederholen">
                <Input type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} />
              </Field>
              <Field label="Aktuelles Passwort" hint={<PasswordHint />} className="sm:col-span-2">
                <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </Field>
              <p className="text-xs text-warning sm:col-span-2">Die Passphrase lässt sich nicht wiederherstellen – ohne sie sind die Zugangsdaten verloren.</p>
            </div>
          )}
        </div>

        <div className="flex justify-end">
          <Button variant="primary" icon={busy ? <Spinner /> : <Download className="h-4 w-4" />} disabled={!canExport} onClick={run}>
            Exportieren
          </Button>
        </div>
      </div>
    </Card>
  );
}

/* ═════════════════════════════ Import ═════════════════════════════ */

function SectionResultList({ results }: { results: ConfigImportSectionResult[] }) {
  return (
    <ul className="space-y-1.5">
      {results.map((r) => (
        <li key={r.id} className="text-sm">
          <div className="flex items-start gap-2">
            {r.status === 'ok' ? (
              r.warnings.length ? (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
              ) : (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />
              )
            ) : (
              <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
            )}
            <div className="min-w-0">
              <span className="font-medium">{r.label}</span>
              {r.message && <span className="text-danger"> – {r.message}</span>}
              {r.warnings.map((w, i) => (
                <div key={i} className="text-xs text-muted">
                  {w}
                </div>
              ))}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

function ImportResultView({ result }: { result: ConfigImportResult }) {
  const failedUsers = result.users?.filter((u) => u.action === 'error') ?? [];
  const created = result.users?.filter((u) => u.action === 'created').length ?? 0;
  const updated = result.users?.filter((u) => u.action === 'updated').length ?? 0;
  return (
    <div className="space-y-4 rounded-xl border border-border bg-surface-2/50 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">Ergebnis</span>
        <Badge tone={result.secretsApplied ? 'success' : 'neutral'}>{result.secretsApplied ? 'mit Zugangsdaten' : 'ohne Zugangsdaten'}</Badge>
        {result.restartRequired && <Badge tone="warning">Neustart nötig (Module)</Badge>}
      </div>
      {result.sections.length > 0 && <SectionResultList results={result.sections} />}
      {result.users && (
        <div className="space-y-2">
          <div className="text-sm">
            Benutzer: {created} angelegt, {updated} aktualisiert{failedUsers.length ? `, ${failedUsers.length} fehlgeschlagen` : ''}
          </div>
          <details className="text-sm">
            <summary className="cursor-pointer text-muted">Details je Benutzer</summary>
            <div className="mt-2 space-y-3">
              {result.users.map((u) => (
                <div key={u.email}>
                  <div className="flex items-center gap-2 font-medium">
                    {u.email}
                    <Badge tone={u.action === 'error' ? 'danger' : u.action === 'created' ? 'success' : 'neutral'}>
                      {u.action === 'error' ? 'Fehler' : u.action === 'created' ? 'angelegt' : 'aktualisiert'}
                    </Badge>
                  </div>
                  {u.message && <div className="text-xs text-danger">{u.message}</div>}
                  {u.sections.length > 0 && (
                    <div className="mt-1 pl-2">
                      <SectionResultList results={u.sections} />
                    </div>
                  )}
                </div>
              ))}
            </div>
          </details>
        </div>
      )}
    </div>
  );
}

function ImportCard({ mode }: { mode: Mode }) {
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<ConfigFile | null>(null);
  const [fileName, setFileName] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [includeUsers, setIncludeUsers] = useState(true);
  const [passphrase, setPassphrase] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ConfigImportResult | null>(null);
  const { confirm, dialog } = useConfirm();

  const sectionIds = useMemo(() => (file ? Object.keys(file.sections) : []), [file]);
  const expectedKind = mode === 'admin' ? 'system' : 'user';

  const pick = async (f: File | undefined) => {
    setResult(null);
    setFile(null);
    if (!f) return;
    try {
      const parsed = JSON.parse(await f.text()) as ConfigFile;
      if (parsed?.format !== CONFIG_FILE_FORMAT || typeof parsed.sections !== 'object') throw new Error('Keine Kuvert-Konfigurationsdatei');
      if (parsed.kind !== expectedKind) {
        throw new Error(
          expectedKind === 'user'
            ? 'Das ist eine Systemsicherung – bitte im Admin-Bereich importieren'
            : 'Das ist eine persönliche Sicherung – bitte unter Einstellungen → Sichern & Übertragen importieren',
        );
      }
      setFile(parsed);
      setFileName(f.name);
      setSelected(new Set(Object.keys(parsed.sections)));
      setIncludeUsers(!!parsed.users?.length);
      setPassphrase('');
    } catch (err) {
      toast.error(err instanceof SyntaxError ? 'Die Datei ist kein gültiges JSON' : errorMessage(err));
    } finally {
      if (input.current) input.current.value = '';
    }
  };

  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const run = async () => {
    if (!file) return;
    const users = mode === 'admin' && includeUsers ? (file.users?.length ?? 0) : 0;
    const ok = await confirm(
      <>
        Die ausgewählten Bereiche{users ? ` und ${users} Benutzer` : ''} werden übernommen. Vorhandene Einträge mit gleicher Kennung werden
        überschrieben, nichts wird gelöscht.
        {!passphrase && file.secrets && <p className="mt-2 text-warning">Ohne Passphrase werden keine Zugangsdaten übernommen.</p>}
      </>,
      { danger: true },
    );
    if (!ok) return;
    setBusy(true);
    try {
      const r = await api<ConfigImportResult>(`${base(mode)}/import`, {
        method: 'POST',
        body: {
          file: { ...file, sections: Object.fromEntries(Object.entries(file.sections).filter(([id]) => selected.has(id))) },
          sections: [...selected],
          includeUsers: mode === 'admin' ? includeUsers : undefined,
          passphrase: passphrase || undefined,
          password,
        },
      });
      setResult(r);
      setPassword('');
      // Alles kann sich geändert haben (Konten, Einstellungen, Signaturen …)
      await qc.invalidateQueries();
      const errors = r.sections.filter((s) => s.status === 'error').length + (r.users?.filter((u) => u.action === 'error').length ?? 0);
      if (errors) toast.warning('Import abgeschlossen – einige Bereiche konnten nicht übernommen werden');
      else toast.success('Import abgeschlossen');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const nothingSelected = selected.size === 0 && !(mode === 'admin' && includeUsers && file?.users?.length);

  return (
    <Card
      icon={<Upload />}
      title="Importieren"
      description="Eine zuvor exportierte Datei einspielen. Der Import ergänzt und überschreibt, löscht aber nichts."
      actions={
        <>
          <input ref={input} type="file" accept="application/json,.json" className="hidden" onChange={(e) => void pick(e.target.files?.[0])} />
          <Button icon={<FileJson className="h-4 w-4" />} onClick={() => input.current?.click()}>
            Datei wählen
          </Button>
        </>
      }
    >
      {!file && !result && <p className="text-sm text-muted">Noch keine Datei gewählt.</p>}
      {file && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            <span className="font-medium">{fileName}</span>
            <span className="text-muted">exportiert {formatDate(file.exportedAt)}</span>
            {file.exportedBy && <span className="text-muted">von {file.exportedBy}</span>}
            {file.kuvertVersion && <span className="text-muted">Kuvert {file.kuvertVersion}</span>}
            <Badge tone={file.secrets ? 'success' : 'neutral'}>{file.secrets ? 'mit verschlüsselten Zugangsdaten' : 'ohne Zugangsdaten'}</Badge>
          </div>

          {sectionIds.length > 0 && (
            <div>
              <div className="mb-2 text-xs font-medium text-fg/80">{mode === 'admin' ? 'Systembereiche übernehmen' : 'Bereiche übernehmen'}</div>
              <div className="grid gap-2 sm:grid-cols-2">
                {sectionIds.map((id) => (
                  <Checkbox key={id} checked={selected.has(id)} onChange={(v) => toggle(id, v)} label={file.labels?.[id] ?? id} />
                ))}
              </div>
            </div>
          )}

          {mode === 'admin' && !!file.users?.length && (
            <div className="rounded-xl border border-border p-3">
              <Switch checked={includeUsers} onChange={setIncludeUsers} label={`${file.users.length} Benutzer übernehmen`} />
              <p className="mt-1.5 text-xs text-muted">
                Zuordnung über die E-Mail-Adresse. Fehlende Benutzer werden angelegt (mit Passwort und 2FA aus der Datei, sofern Zugangsdaten enthalten sind),
                vorhandene behalten ihre Anmeldedaten. Dein eigenes Konto wird nie gesperrt oder herabgestuft.
              </p>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            {file.secrets && (
              <Field label="Passphrase der Datei" hint="Leer lassen, um ohne Zugangsdaten zu importieren.">
                <Input type="password" autoComplete="off" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
              </Field>
            )}
            <Field label="Aktuelles Passwort" hint={<PasswordHint />}>
              <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
          </div>

          <div className="flex justify-end gap-2">
            <Button
              onClick={() => {
                setFile(null);
                setResult(null);
              }}
            >
              Abbrechen
            </Button>
            <Button variant="primary" icon={busy ? <Spinner /> : <Upload className="h-4 w-4" />} disabled={busy || nothingSelected} onClick={run}>
              Importieren
            </Button>
          </div>
        </div>
      )}
      {result && <div className={file ? 'mt-5' : ''}>{<ImportResultView result={result} />}</div>}
      {dialog}
    </Card>
  );
}

/* ═════════════════════════════ Einstieg ═════════════════════════════ */

export function ConfigTransfer({ mode }: { mode: Mode }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['config-transfer', mode],
    queryFn: () => api<ConfigSectionsView>(`${base(mode)}/sections`),
  });
  if (isLoading) return <Spinner />;
  if (error || !data) return <p className="text-sm text-danger">{errorMessage(error)}</p>;
  return (
    <div className="space-y-5">
      <ExportCard mode={mode} view={data} />
      <ImportCard mode={mode} />
    </div>
  );
}
