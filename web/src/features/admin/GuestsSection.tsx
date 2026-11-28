/**
 * Admin: Gäste & Gruppen. Gäste (per Einladungslink) sehen im Chat nur Personen aus gemeinsamen
 * Unterhaltungen – über Gruppen bringt der Admin sie gezielt mit anderen zusammen: Mitglieder einer
 * Gruppe sehen sich gegenseitig. Außerdem: offene Einladungslinks einsehen und widerrufen.
 */
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Link2, MoreHorizontal, Pencil, Plus, Search, Trash2, UserRoundPlus, UsersRound } from 'lucide-react';
import type { AdminUser, ChatInvite, UserGroup } from '@kuvert/shared';
import { api, errorMessage } from '@/lib/api';
import { useFeature } from '@/lib/queries';
import { Avatar, Badge, Button, Card, Checkbox, Dropdown, EmptyState, Field, Input, Modal, PageHeader, Skeleton, Textarea, useConfirm } from '@/components/ui';
import { relativeTime } from '@/features/profile/format';
import { GuestInviteDialog } from '@/features/chat/GuestInviteDialog';
import { chatApi } from '@/features/chat/api';
import { cn } from '@/lib/utils';

const groupsKey = ['admin', 'groups'] as const;
const usersKey = ['admin', 'users'] as const;
const invitesKey = ['admin', 'invites'] as const;

export function GuestsSection() {
  const qc = useQueryClient();
  const chatOn = useFeature('chat');
  const { confirm, dialog } = useConfirm();
  const { data: groups, isLoading } = useQuery({ queryKey: groupsKey, queryFn: () => api<UserGroup[]>('/admin/groups') });
  const { data: users } = useQuery({ queryKey: usersKey, queryFn: () => api<AdminUser[]>('/admin/users') });
  const { data: invites } = useQuery({ queryKey: invitesKey, queryFn: () => chatApi.invites(true), enabled: chatOn });
  const [editing, setEditing] = useState<UserGroup | 'new' | null>(null);
  const [inviting, setInviting] = useState(false);

  const userMap = useMemo(() => new Map((users ?? []).map((u) => [u.id, u])), [users]);
  const guests = (users ?? []).filter((u) => u.isGuest);

  const remove = useMutation({
    mutationFn: (id: string) => api(`/admin/groups/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: groupsKey });
      void qc.invalidateQueries({ queryKey: usersKey });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const revoke = useMutation({
    mutationFn: (id: string) => chatApi.revokeInvite(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: invitesKey }),
    onError: (err) => toast.error(errorMessage(err)),
  });

  const now = new Date().toISOString();
  const openInvites = (invites ?? []).filter((i) => !i.usedAt && i.expiresAt > now);
  const pastInvites = (invites ?? []).filter((i) => i.usedAt || i.expiresAt <= now).slice(0, 20);

  return (
    <div className="space-y-5">
      <PageHeader
        icon={<UsersRound />}
        title="Gäste & Gruppen"
        description="Gäste sehen im Chat nur Personen aus gemeinsamen Unterhaltungen. Mitglieder einer Gruppe sehen sich gegenseitig – so bringst du Gäste gezielt mit Kolleginnen, Kollegen oder anderen Gästen zusammen."
        actions={
          <>
            {chatOn && (
              <Button icon={<Link2 className="h-4 w-4" />} onClick={() => setInviting(true)}>
                Gast einladen
              </Button>
            )}
            <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setEditing('new')}>
              Neue Gruppe
            </Button>
          </>
        }
      />

      <Card icon={<UsersRound />} title="Gruppen" bodyClassName="p-0">
        {isLoading ? (
          <div className="space-y-2 p-5">
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
          </div>
        ) : !groups?.length ? (
          <div className="p-5">
            <EmptyState title="Noch keine Gruppen">Lege eine Gruppe an, z. B. „Kunde Muster GmbH“, und nimm Gäste und die zuständigen Mitarbeitenden auf.</EmptyState>
          </div>
        ) : (
          <div className="divide-y divide-border">
            {groups.map((g) => {
              const members = g.memberIds.map((id) => userMap.get(id)).filter((u): u is AdminUser => !!u);
              const guestCount = members.filter((u) => u.isGuest).length;
              return (
                <div key={g.id} className="flex items-center gap-3 px-5 py-3">
                  <button type="button" className="min-w-0 flex-1 text-left" onClick={() => setEditing(g)}>
                    <div className="truncate text-sm font-medium">{g.name}</div>
                    <div className="truncate text-xs text-muted">
                      {g.memberIds.length} Mitglieder{guestCount ? ` · davon ${guestCount} ${guestCount === 1 ? 'Gast' : 'Gäste'}` : ''}
                      {g.description ? ` · ${g.description}` : ''}
                    </div>
                  </button>
                  <div className="hidden -space-x-2 sm:flex">
                    {members.slice(0, 6).map((u) => (
                      <Avatar key={u.id} name={u.name} email={u.email} src={u.avatarUrl} size={28} className="ring-2 ring-surface" />
                    ))}
                  </div>
                  <Dropdown
                    align="right"
                    trigger={
                      <button type="button" className="rounded-md p-1.5 text-muted hover:bg-hover hover:text-fg" aria-label="Aktionen">
                        <MoreHorizontal className="h-4 w-4" />
                      </button>
                    }
                    items={[
                      { label: 'Bearbeiten', icon: <Pencil />, onClick: () => setEditing(g) },
                      {
                        label: 'Löschen',
                        icon: <Trash2 />,
                        danger: true,
                        onClick: async () => {
                          if (await confirm(<>Gruppe <b>{g.name}</b> löschen? Die Mitglieder sehen sich danach nur noch über gemeinsame Chats.</>, { danger: true }))
                            remove.mutate(g.id);
                        },
                      },
                    ]}
                  />
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <Card
        icon={<UserRoundPlus />}
        title={`Gäste${guests.length ? ` (${guests.length})` : ''}`}
        description="Gastkonten verwaltest du wie alle Benutzer unter „Benutzer“ (sperren, löschen, zum Mitarbeiter machen)."
        bodyClassName="p-0"
      >
        {!guests.length ? (
          <p className="px-5 pb-5 text-sm text-muted">Noch keine Gäste.</p>
        ) : (
          <div className="divide-y divide-border">
            {guests.map((u) => (
              <div key={u.id} className="flex items-center gap-3 px-5 py-2.5">
                <Avatar name={u.name} email={u.email} src={u.avatarUrl} size={32} className={u.disabled ? 'opacity-50 grayscale' : ''} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{u.name}</span>
                  <span className="block truncate text-xs text-muted">
                    {u.email}
                    {u.invitedBy && ` · eingeladen von ${userMap.get(u.invitedBy)?.name ?? 'Unbekannt'}`}
                  </span>
                </span>
                <div className="hidden flex-wrap justify-end gap-1 sm:flex">
                  {u.groupIds.map((id) => {
                    const g = groups?.find((x) => x.id === id);
                    return g ? <Badge key={id}>{g.name}</Badge> : null;
                  })}
                  {u.disabled && <Badge tone="danger">Gesperrt</Badge>}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {chatOn && (
        <Card icon={<Link2 />} title="Einladungslinks" description="Einmalige Links aller Benutzer der letzten 30 Tage." bodyClassName="p-0">
          {!openInvites.length && !pastInvites.length ? (
            <p className="px-5 pb-5 text-sm text-muted">Keine Einladungen.</p>
          ) : (
            <div className="divide-y divide-border">
              {[...openInvites, ...pastInvites].map((i) => (
                <InviteRow key={i.id} invite={i} open={!i.usedAt && i.expiresAt > now} groups={groups ?? []} onRevoke={() => revoke.mutate(i.id)} />
              ))}
            </div>
          )}
        </Card>
      )}

      {editing && (
        <GroupDialog
          group={editing === 'new' ? null : editing}
          users={users ?? []}
          onClose={() => setEditing(null)}
          onSaved={() => {
            void qc.invalidateQueries({ queryKey: groupsKey });
            void qc.invalidateQueries({ queryKey: usersKey });
          }}
        />
      )}
      {inviting && (
        <GuestInviteDialog adminGroups={groups ?? []} onCreated={() => void qc.invalidateQueries({ queryKey: invitesKey })} onClose={() => setInviting(false)} />
      )}
      {dialog}
    </div>
  );
}

function InviteRow({ invite: i, open, groups, onRevoke }: { invite: ChatInvite; open: boolean; groups: UserGroup[]; onRevoke: () => void }) {
  const target = [
    i.conversationName ? `Chat „${i.conversationName}“` : null,
    i.direct ? 'Direktnachricht' : null,
    ...i.groupIds.map((id) => groups.find((g) => g.id === id)?.name).filter(Boolean),
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <div className="flex items-center gap-3 px-5 py-2.5">
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{i.note || (i.usedByName ? i.usedByName : 'Einladung')}</span>
        <span className="block truncate text-xs text-muted">
          von {i.createdByName} · {relativeTime(i.createdAt)}
          {target && ` · ${target}`}
        </span>
      </span>
      {i.usedAt ? (
        <Badge tone="success">{i.usedByName ? `Angenommen: ${i.usedByName}` : 'Angenommen'}</Badge>
      ) : open ? (
        <>
          <Badge tone="info">Offen</Badge>
          <Button size="sm" variant="ghost" onClick={onRevoke}>
            Widerrufen
          </Button>
        </>
      ) : (
        <Badge>Abgelaufen</Badge>
      )}
    </div>
  );
}

function GroupDialog({ group, users, onClose, onSaved }: { group: UserGroup | null; users: AdminUser[]; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(group?.name ?? '');
  const [description, setDescription] = useState(group?.description ?? '');
  const [members, setMembers] = useState<string[]>(group?.memberIds ?? []);
  const [q, setQ] = useState('');
  const save = useMutation({
    mutationFn: () => {
      const body = { name: name.trim(), description: description.trim() || null, memberIds: members };
      return group ? api(`/admin/groups/${group.id}`, { method: 'PATCH', body }) : api('/admin/groups', { method: 'POST', body });
    },
    onSuccess: () => {
      toast.success('Gespeichert');
      onSaved();
      onClose();
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  const list = useMemo(() => {
    const term = q.trim().toLocaleLowerCase('de');
    return [...users]
      .filter((u) => !term || `${u.name} ${u.email}`.toLocaleLowerCase('de').includes(term))
      .sort((a, b) => Number(members.includes(b.id)) - Number(members.includes(a.id)) || a.name.localeCompare(b.name, 'de'));
    // Sortierung nur beim Öffnen/Suchen neu – sonst springen Einträge beim Anhaken
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [users, q]);

  return (
    <Modal
      open
      onClose={onClose}
      title={group ? 'Gruppe bearbeiten' : 'Neue Gruppe'}
      size="md"
      footer={
        <>
          <Button onClick={onClose}>Abbrechen</Button>
          <Button variant="primary" loading={save.isPending} disabled={!name.trim()} onClick={() => save.mutate()}>
            Speichern
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="Name">
          <Input value={name} maxLength={80} placeholder="z. B. Kunde Muster GmbH" onChange={(e) => setName(e.target.value)} autoFocus />
        </Field>
        <Field label="Beschreibung (optional)">
          <Textarea value={description} maxLength={500} rows={2} className="min-h-0" onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <Field label={`Mitglieder (${members.length})`} hint="Alle Mitglieder sehen sich gegenseitig im Chat">
          <div className="space-y-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
              <Input className="pl-8" placeholder="Name oder E-Mail" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <div className="max-h-[min(45vh,320px)] overflow-auto rounded-xl border border-border">
              {list.map((u) => {
                const on = members.includes(u.id);
                return (
                  <Checkbox
                    key={u.id}
                    checked={on}
                    onChange={(v) => setMembers((l) => (v ? [...l, u.id] : l.filter((x) => x !== u.id)))}
                    className={cn('flex w-full gap-3 border-b border-border/60 px-3 py-2 last:border-b-0 hover:bg-hover', on && 'bg-primary-soft hover:bg-primary-soft')}
                    label={
                      <>
                        <Avatar name={u.name} email={u.email} src={u.avatarUrl} size={28} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">{u.name}</span>
                          <span className="block truncate text-xs text-muted">{u.email}</span>
                        </span>
                        {u.isGuest && <Badge tone="warning">Gast</Badge>}
                        {u.disabled && <Badge tone="danger">Gesperrt</Badge>}
                      </>
                    }
                  />
                );
              })}
            </div>
          </div>
        </Field>
      </div>
    </Modal>
  );
}
