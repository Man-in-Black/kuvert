import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { KeyRound, Network, Plug, ShieldCheck, SlidersHorizontal, UserPlus } from 'lucide-react';
import type { AccountTypeInfo, SystemPolicies } from '@kuvert/shared';
import { api, errorMessage } from '@/lib/api';
import { qk } from '@/lib/queries';
import { cn } from '@/lib/utils';
import { Badge, Button, Card, Checkbox, Input, PageHeader, Skeleton, Switch, Textarea } from '@/components/ui';
import { HelpBox, SettingRow } from '@/features/settings/ui';

const policiesKey = ['admin', 'policies'] as const;

export function PoliciesSection() {
  const qc = useQueryClient();
  const { data: policies, isLoading } = useQuery({ queryKey: policiesKey, queryFn: () => api<SystemPolicies>('/admin/policies') });
  const { data: types } = useQuery({ queryKey: ['admin', 'account-types'], queryFn: () => api<AccountTypeInfo[]>('/admin/account-types') });
  const [draft, setDraft] = useState<SystemPolicies | null>(null);
  // Rohtext der internen Ziele, damit beim Tippen Leerzeilen erhalten bleiben
  const [targetsText, setTargetsText] = useState('');

  useEffect(() => {
    if (policies) {
      setDraft({ ...policies, internalTargets: policies.internalTargets ?? [] });
      setTargetsText((policies.internalTargets ?? []).join('\n'));
    }
  }, [policies]);

  const save = useMutation({
    mutationFn: (p: SystemPolicies) => api<SystemPolicies>('/admin/policies', { method: 'PUT', body: p }),
    onSuccess: (res) => {
      qc.setQueryData(policiesKey, res);
      qc.invalidateQueries({ queryKey: qk.app });
      toast.success('Richtlinien gespeichert');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  if (isLoading || !draft || !policies) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-10 w-64" />
        <Skeleton className="h-60 rounded-2xl" />
      </div>
    );
  }

  const set = <K extends keyof SystemPolicies>(k: K, v: SystemPolicies[K]) => setDraft((d) => (d ? { ...d, [k]: v } : d));
  const dirty = JSON.stringify(draft) !== JSON.stringify({ ...policies, internalTargets: policies.internalTargets ?? [] });
  const changeTargets = (text: string) => {
    setTargetsText(text);
    set(
      'internalTargets',
      text
        .split(/[\n,]+/)
        .map((x) => x.trim())
        .filter(Boolean),
    );
  };
  const allowAll = draft.allowedAccountTypes.length === 0;
  const toggleType = (t: string, on: boolean) => {
    const current = allowAll ? (types ?? []).map((x) => x.type) : draft.allowedAccountTypes;
    const next = on ? [...new Set([...current, t])] : current.filter((x) => x !== t);
    // Alle ausgewählt = keine Einschränkung
    set('allowedAccountTypes', types && next.length === types.length ? [] : next);
  };

  return (
    <div className="space-y-5">
      <PageHeader
        icon={<SlidersHorizontal />}
        title="Richtlinien"
        description="Systemweite Vorgaben für Anmeldung, Sicherheit und Konten."
        actions={
          <Button variant="primary" disabled={!dirty} loading={save.isPending} onClick={() => save.mutate(draft)}>
            Speichern
          </Button>
        }
      />

      <Card icon={<ShieldCheck />} title="Anmeldung & Sicherheit">
        <SettingRow
          label="Zwei-Faktor-Authentifizierung vorschreiben"
          hint="Benutzer ohne 2FA müssen sie bei der nächsten Anmeldung einrichten, bevor sie Kuvert nutzen können."
        >
          <Switch checked={draft.require2fa} onChange={(v) => set('require2fa', v)} />
        </SettingRow>
        {draft.require2fa && !policies.require2fa && (
          <div className="pb-3">
            <HelpBox tone="warning">Nach dem Speichern werden alle Benutzer ohne 2FA (auch Administratoren) zur Einrichtung aufgefordert.</HelpBox>
          </div>
        )}
        <SettingRow label="Sitzungsdauer" hint="Nach dieser Zeit ist eine erneute Anmeldung nötig (gilt für neue Sitzungen).">
          <div className="flex items-center gap-2">
            <Input type="number" min={1} max={365} value={draft.sessionDays} onChange={(e) => set('sessionDays', Math.max(1, Number(e.target.value) || 1))} />
            <span className="text-sm text-muted">Tage</span>
          </div>
        </SettingRow>
      </Card>

      <Card icon={<UserPlus />} title="Benutzer">
        <SettingRow label="Selbstregistrierung erlauben" hint="Jeder mit Zugriff auf die Anmeldeseite kann ein Konto anlegen.">
          <Switch checked={draft.allowRegistration} onChange={(v) => set('allowRegistration', v)} />
        </SettingRow>
        <SettingRow label="Benutzer dürfen API-Tokens erstellen" hint="Administratoren können immer Tokens erstellen.">
          <Switch checked={draft.usersCanCreateApiTokens} onChange={(v) => set('usersCanCreateApiTokens', v)} />
        </SettingRow>
        <SettingRow label="Benutzer dürfen Gäste in Chats einladen" hint="Per Einladungslink; Gäste sehen nur gemeinsame Kontakte. Administratoren können immer einladen.">
          <Switch checked={draft.usersCanInviteGuests} onChange={(v) => set('usersCanInviteGuests', v)} />
        </SettingRow>
      </Card>

      <Card icon={<Plug />} title="Konten" description="Welche Anbieter Benutzer verbinden dürfen und wie viele Konten erlaubt sind.">
        <SettingRow label="Maximale Konten pro Benutzer" hint="0 = unbegrenzt">
          <Input type="number" min={0} max={1000} value={draft.maxAccountsPerUser} onChange={(e) => set('maxAccountsPerUser', Math.max(0, Number(e.target.value) || 0))} />
        </SettingRow>
        <div className="pt-3">
          <div className="mb-2 flex items-center justify-between">
            <div className="text-sm font-medium">Erlaubte Kontotypen</div>
            {allowAll ? <Badge tone="success">Alle erlaubt</Badge> : <Badge tone="warning">{draft.allowedAccountTypes.length} erlaubt</Badge>}
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            {(types ?? []).map((t) => {
              const on = allowAll || draft.allowedAccountTypes.includes(t.type);
              return (
                <div key={t.type} className={cn('rounded-xl border p-3 transition-colors', on ? 'border-primary/30 bg-primary-soft/40' : 'border-border')}>
                  <Checkbox checked={on} onChange={(v) => toggleType(t.type, v)} label={<span className="font-medium">{t.label}</span>} />
                  <div className="ml-7 mt-1 flex flex-wrap gap-1">
                    {t.capabilities.map((c) => (
                      <Badge key={c}>{c}</Badge>
                    ))}
                    {t.auth === 'oauth' && !t.configured && <Badge tone="warning">nicht konfiguriert</Badge>}
                  </div>
                </div>
              );
            })}
          </div>
          <p className="mt-2 flex items-center gap-1.5 text-xs text-muted">
            <KeyRound className="h-3 w-3" /> Bereits verbundene Konten bleiben erhalten; die Einschränkung gilt für neue Verbindungen.
          </p>
        </div>
      </Card>

      <Card
        icon={<Network />}
        title="Interne Ziele"
        description="Server, die Benutzer selbst eintragen (IMAP/SMTP, CalDAV/CardDAV, WebDAV, Chat-Dienste, Webhooks …), dürfen standardmäßig keine privaten, Loopback- oder Link-Local-Adressen erreichen."
      >
        <div className="space-y-2 pt-1">
          <div className="text-sm font-medium">Trotzdem erlaubte interne Ziele</div>
          <Textarea
            value={targetsText}
            rows={4}
            spellCheck={false}
            placeholder={'mail.firma.lan\n*.firma.lan\n10.0.5.20\n192.168.10.0/24'}
            className="font-mono text-xs"
            onChange={(e) => changeTargets(e.target.value)}
          />
          <p className="text-xs text-muted">
            Ein Eintrag pro Zeile: Hostname (auch <code>*.firma.lan</code>), IP-Adresse oder Netz in CIDR-Schreibweise. Leer = interne Adressen gesperrt (Schutz vor
            SSRF); <code>*</code> erlaubt alle Ziele.
          </p>
          {draft.internalTargets.includes('*') && (
            <HelpBox tone="warning">Mit „*“ können Benutzer beliebige interne Dienste dieses Servers und Netzes ansprechen.</HelpBox>
          )}
        </div>
      </Card>
    </div>
  );
}
