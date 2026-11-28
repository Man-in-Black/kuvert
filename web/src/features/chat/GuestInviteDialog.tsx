import { useState } from 'react';
import { toast } from 'sonner';
import { Link2, Mail, UserPlus } from 'lucide-react';
import type { ChatInviteCreated, UserGroup } from '@kuvert/shared';
import { Button, Checkbox, CodeBox, Field, Input, Modal, Select, Switch } from '@/components/ui';
import { errorMessage } from '@/lib/api';
import { useAppInfo } from '@/lib/queries';
import { canCompose, openCompose } from '@/features/mail/compose-api';
import { chatApi } from './api';

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/**
 * Person ohne Kuvert-Konto einladen: erzeugt einen einmaligen Link. Wer ihn öffnet, legt ein
 * Gastkonto an und landet im Gruppen-Chat (bzw. in einer Direktnachricht mit mir). Gäste sehen nur
 * Personen aus gemeinsamen Chats und den vom Admin zugeteilten Gruppen.
 */
export function GuestInviteDialog({
  conversationId,
  conversationName,
  adminGroups,
  onCreated,
  onClose,
}: {
  /** Gruppen-Chat, dem der Gast beitritt; ohne = Direktnachricht mit mir */
  conversationId?: string | null;
  conversationName?: string | null;
  /** Admin-Bereich: Gast direkt in diese Sichtbarkeitsgruppen aufnehmen (Auswahl im Dialog) */
  adminGroups?: UserGroup[];
  onCreated?: () => void;
  onClose: () => void;
}) {
  const { data: app } = useAppInfo();
  const [note, setNote] = useState('');
  const [days, setDays] = useState('7');
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<ChatInviteCreated | null>(null);
  const [groupIds, setGroupIds] = useState<string[]>([]);
  /** Admin-Bereich: nach dem Beitritt Direktnachricht mit mir öffnen (sonst ist das immer so) */
  const [direct, setDirect] = useState(true);
  const fromAdmin = !!adminGroups;

  const create = async () => {
    setBusy(true);
    try {
      setCreated(
        await chatApi.createInvite({
          conversationId: conversationId ?? null,
          note: note.trim() || null,
          days: Number(days),
          ...(fromAdmin ? { groupIds, direct } : {}),
        }),
      );
      onCreated?.();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const appName = app?.name ?? 'Kuvert';
  const inviter = app?.user?.name ?? '';
  const subject = conversationName ? `Einladung in den Chat „${conversationName}“` : `Einladung zum Chat mit ${inviter}`;
  const text = (url: string) =>
    `Hallo,\n\n${inviter} lädt dich ${conversationName ? `in den Chat „${conversationName}“` : 'zu einem Chat'} bei ${appName} ein. ` +
    `Über diesen Link legst du ein Gastkonto an und kannst direkt mitschreiben:\n\n${url}\n\nDer Link ist einmalig und ${days === '1' ? 'einen Tag' : `${days} Tage`} gültig.`;

  const sendMail = (url: string) => {
    if (canCompose()) {
      const html = escapeHtml(text(url))
        .replace(escapeHtml(url), `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`)
        .replace(/\n/g, '<br>');
      openCompose({ subject, html });
      onClose();
    } else {
      window.location.href = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text(url))}`;
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="Gast einladen"
      description={
        conversationName
          ? `Externe Person ohne Konto in „${conversationName}“ einladen`
          : fromAdmin
            ? 'Externe Person ohne Konto einladen und Gruppen zuordnen'
            : 'Externe Person ohne Konto zu einer Direktnachricht mit dir einladen'
      }
      size="md"
      footer={
        created ? (
          <Button variant="primary" onClick={onClose}>
            Fertig
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Abbrechen</Button>
            <Button variant="primary" loading={busy} icon={<Link2 className="h-4 w-4" />} onClick={() => void create()}>
              Link erstellen
            </Button>
          </>
        )
      }
    >
      {created ? (
        <div className="space-y-3">
          <p className="text-sm">Schicke diesen Link an die Person. Er funktioniert genau einmal.</p>
          <CodeBox value={created.url} multiline />
          <div className="flex flex-wrap gap-2">
            <Button icon={<Mail className="h-4 w-4" />} onClick={() => sendMail(created.url)}>
              Per E-Mail senden
            </Button>
          </div>
          <p className="text-xs text-muted">
            Gäste sehen nur Personen aus gemeinsamen Chats sowie die Mitglieder der Gruppen, denen der Admin sie zuordnet – nicht alle Benutzer dieser Instanz.
            Mail, Kalender und Kontakte stehen Gästen nicht zur Verfügung.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          <Field label="Für wen? (optional)" hint="Nur zur Übersicht, z. B. Name oder Firma – erscheint auch auf der Beitrittsseite">
            <Input value={note} maxLength={200} placeholder="z. B. Max Muster (Muster GmbH)" onChange={(e) => setNote(e.target.value)} autoFocus />
          </Field>
          <Field label="Gültig für">
            <Select value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="1">1 Tag</option>
              <option value="3">3 Tage</option>
              <option value="7">7 Tage</option>
              <option value="14">14 Tage</option>
              <option value="30">30 Tage</option>
            </Select>
          </Field>
          {adminGroups && (
            <>
              <Field label="Gruppen" hint="Der Gast sieht die Mitglieder dieser Gruppen im Chat (und sie ihn)">
                {adminGroups.length ? (
                  <div className="max-h-48 space-y-1.5 overflow-auto rounded-xl border border-border p-2.5">
                    {adminGroups.map((g) => (
                      <Checkbox
                        key={g.id}
                        checked={groupIds.includes(g.id)}
                        onChange={(on) => setGroupIds((l) => (on ? [...l, g.id] : l.filter((x) => x !== g.id)))}
                        label={`${g.name} (${g.memberIds.length})`}
                      />
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-muted">Noch keine Gruppen angelegt.</p>
                )}
              </Field>
              <Switch checked={direct} onChange={setDirect} label="Nach dem Beitritt Direktnachricht mit mir öffnen" />
            </>
          )}
          <div className="flex items-start gap-2 rounded-xl bg-surface-2 p-3 text-xs text-muted">
            <UserPlus className="mt-0.5 h-4 w-4 shrink-0" />
            <span>Die Person legt mit dem Link selbst ein Gastkonto an (Name, E-Mail, Passwort) und ist danach direkt im Chat.</span>
          </div>
        </div>
      )}
    </Modal>
  );
}
