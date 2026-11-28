import { useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  CalendarDays,
  Check,
  CircleHelp,
  Clock,
  ExternalLink,
  HelpCircle,
  MapPin,
  Pencil,
  Repeat,
  Trash2,
  User,
  Users,
  Video,
  X,
} from 'lucide-react';
import type { AccountInfo, Attendee, CalendarEvent, CalendarInfo, EventResponse } from '@kuvert/shared';
import { Avatar, Badge, Button, IconButton, useConfirm } from '@/components/ui';
import { errorMessage } from '@/lib/api';
import { cn, safeHttpUrl } from '@/lib/utils';
import { deleteEvent, getEvent, invalidateEvents, respondToEvent } from './api';
import { mapsSearchUrl } from './LocationInput';
import { describeRRule } from './rrule';
import { deleteFollowing, followingRule, isFirstOccurrence, isOccurrence, isRecurring as isRecurringEvent, useSeriesScope, type SplitContext } from './series';
import { SHOW_AS_LABELS, eventColor, eventDescription, eventMeeting, formatEventRange, kuvertJoinPath, meetingLabel } from './utils';

const STATUS_LABEL: Record<NonNullable<Attendee['status']>, string> = {
  accepted: 'Zugesagt',
  declined: 'Abgesagt',
  tentative: 'Mit Vorbehalt',
  needsAction: 'Keine Antwort',
  none: 'Keine Antwort',
};

function StatusIcon({ status }: { status?: Attendee['status'] }) {
  if (status === 'accepted') return <Check className="h-3.5 w-3.5 text-success" />;
  if (status === 'declined') return <X className="h-3.5 w-3.5 text-danger" />;
  if (status === 'tentative') return <HelpCircle className="h-3.5 w-3.5 text-warning" />;
  return <CircleHelp className="h-3.5 w-3.5 text-muted" />;
}

/** Text mit klickbaren Links */
export function Linkified({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s<>"]+)/g);
  return (
    <>
      {parts.map((p, i) =>
        /^https?:\/\//.test(p) ? (
          <a key={i} href={p} target="_blank" rel="noopener noreferrer" className="break-all text-primary hover:underline">
            {p}
          </a>
        ) : (
          <span key={i}>{p}</span>
        ),
      )}
    </>
  );
}

function Row({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex gap-3 text-sm">
      <span className="mt-0.5 shrink-0 text-muted [&_svg]:h-4 [&_svg]:w-4">{icon}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/** Seitliches Detail-Panel eines Termins. */
export function EventDetails({
  event,
  calendar,
  account,
  onClose,
  onEdit,
}: {
  event: CalendarEvent;
  calendar?: CalendarInfo;
  account?: AccountInfo;
  onClose: () => void;
  /**
   * Bearbeiten – mit der Instanz, dem Serienmaster (ganze Serie) oder, bei „dieser und
   * alle folgenden“, einem Entwurf des neuen Serienteils samt `split`
   */
  onEdit: (event: CalendarEvent, split?: SplitContext) => void;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { confirm, dialog } = useConfirm();
  const { askScope, dialog: scopeDialog } = useSeriesScope();
  const [busy, setBusy] = useState<string | null>(null);
  const color = eventColor(event, calendar, account);
  const description = eventDescription(event);
  const meeting = eventMeeting(event);
  const readOnly = !!calendar?.readOnly;
  const canRespond = !event.isOrganizer && (!!event.myResponse || (event.attendees?.length ?? 0) > 0);
  const isRecurring = isRecurringEvent(event);
  const occurrence = isOccurrence(event);

  // Serienregel nachladen, wenn die Instanz sie nicht mitbringt (Microsoft, Google)
  const { data: series } = useQuery({
    queryKey: ['calendar', 'events', 'series', event.accountId, event.calendarId, event.recurringEventId],
    queryFn: () => getEvent(event.accountId, event.calendarId, event.recurringEventId!),
    enabled: occurrence && !event.recurrence,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const rule = event.recurrence ?? series?.recurrence;

  const edit = async () => {
    if (!occurrence) return onEdit(event);
    const scope = await askScope('edit', event);
    if (!scope) return;
    if (scope === 'occurrence') return onEdit(event);
    setBusy('edit');
    try {
      const master = series ?? (await getEvent(event.accountId, event.calendarId, event.recurringEventId!));
      if (scope === 'series' || isFirstOccurrence(master, event)) return onEdit(master);
      // Entwurf des neuen Serienteils: Inhalte der Serie, Zeiten dieses Termins
      const rule = await followingRule(master, event);
      onEdit({ ...master, start: event.start, end: event.end, allDay: event.allDay, recurrence: rule }, { master, occurrence: event });
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    let targetId = event.id;
    let done = 'Termin gelöscht';
    let following = false;
    if (occurrence) {
      const scope = await askScope('delete', event);
      if (!scope) return;
      if (scope === 'series') {
        targetId = event.recurringEventId!;
        done = 'Serie gelöscht';
      } else if (scope === 'following') {
        following = true;
        done = 'Dieser und alle folgenden Termine gelöscht';
      } else done = 'Termin gelöscht – die übrige Serie bleibt bestehen';
    } else {
      const msg = isRecurring
        ? `„${event.title || 'Ohne Titel'}“ ist eine Terminserie. Alle Termine der Serie löschen?`
        : `Termin „${event.title || 'Ohne Titel'}“ wirklich löschen?`;
      if (!(await confirm(msg, { danger: true }))) return;
    }
    setBusy('delete');
    try {
      if (following) {
        const master = series ?? (await getEvent(event.accountId, event.calendarId, event.recurringEventId!));
        await deleteFollowing({ master, occurrence: event });
      } else await deleteEvent(event.accountId, event.calendarId, targetId);
      toast.success(done);
      await invalidateEvents(qc);
      onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const respond = async (response: EventResponse) => {
    setBusy(response);
    try {
      await respondToEvent(event.accountId, event.calendarId, event.id, response);
      toast.success(response === 'accept' ? 'Zugesagt' : response === 'decline' ? 'Abgesagt' : 'Mit Vorbehalt angenommen');
      await invalidateEvents(qc);
      onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <aside className="absolute inset-y-0 right-0 z-20 flex w-full max-w-[400px] flex-col border-l border-border bg-surface shadow-2xl">
      <div className="h-1.5 shrink-0" style={{ backgroundColor: color }} />
      <div className="flex items-start gap-2 border-b border-border px-5 py-4">
        <div className="min-w-0 flex-1">
          <h2 className={cn('text-lg font-semibold leading-snug', event.status === 'cancelled' && 'line-through opacity-70')}>
            {event.title || '(Ohne Titel)'}
          </h2>
          <div className="mt-1 flex flex-wrap gap-1">
            {event.status === 'cancelled' && <Badge color="#dc2626">Abgesagt</Badge>}
            {isRecurring && (
              <Badge>
                <Repeat className="h-3 w-3" />
                {event.isException ? 'Serie · einzeln geändert' : 'Serientermin'}
              </Badge>
            )}
            {event.showAs && event.showAs !== 'busy' && <Badge>{SHOW_AS_LABELS[event.showAs]}</Badge>}
            {event.myResponse && event.myResponse !== 'none' && !event.isOrganizer && <Badge>{STATUS_LABEL[event.myResponse]}</Badge>}
          </div>
        </div>
        <IconButton label="Schließen" size="icon-sm" onClick={onClose}>
          <X className="h-4 w-4" />
        </IconButton>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-auto px-5 py-4">
        <Row icon={<Clock />}>
          <div>{formatEventRange(event)}</div>
          {isRecurring && (
            <div className="mt-0.5 flex items-center gap-1 text-xs text-muted">
              <Repeat className="h-3 w-3" />
              {rule ? describeRRule(rule) : 'Teil einer Serie'}
            </div>
          )}
          {event.isException && (
            <div className="mt-0.5 text-xs text-muted">Dieser Termin wurde einzeln geändert und weicht von der Serie ab.</div>
          )}
        </Row>

        {meeting && (
          <Row icon={<Video />}>
            <Button
              variant="primary"
              size="sm"
              icon={<Video className="h-4 w-4" />}
              onClick={() => {
                // Kuvert-Anruf dieses Servers: in Kuvert öffnen statt in einem neuen Tab
                const path = kuvertJoinPath(meeting.url);
                if (path) {
                  navigate(path);
                  onClose();
                } else window.open(meeting.url, '_blank', 'noopener,noreferrer');
              }}
            >
              Teilnehmen
              {meeting.provider
                ? ` (${meeting.provider === 'teams' ? 'Teams' : meeting.provider === 'meet' ? 'Meet' : meeting.provider === 'kuvert' ? meetingLabel('kuvert') : meeting.provider})`
                : ''}
            </Button>
          </Row>
        )}

        {event.location && (
          <Row icon={<MapPin />}>
            <Linkified text={event.location} />
            {!/^(https?:\/\/|www\.)/i.test(event.location.trim()) && (
              <a href={mapsSearchUrl(event.location)} target="_blank" rel="noopener noreferrer" className="block text-xs text-primary hover:underline">
                In Google Maps öffnen
              </a>
            )}
          </Row>
        )}

        <Row icon={<CalendarDays />}>
          <div className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: color }} />
            <span>{calendar?.name ?? 'Kalender'}</span>
          </div>
          {account && <div className="text-xs text-muted">{account.name}</div>}
        </Row>

        {event.organizer && (
          <Row icon={<User />}>
            <div className="text-xs text-muted">Organisator</div>
            <div className="truncate">{event.organizer.name || event.organizer.address}</div>
          </Row>
        )}

        {(event.attendees?.length ?? 0) > 0 && (
          <Row icon={<Users />}>
            <div className="mb-1 text-xs text-muted">{event.attendees!.length} Teilnehmer</div>
            <ul className="space-y-1.5">
              {event.attendees!.map((a) => (
                <li key={a.address} className="flex items-center gap-2">
                  <Avatar name={a.name} email={a.address} size={22} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{a.name || a.address}</span>
                    {a.type === 'optional' && <span className="text-[11px] text-muted">optional</span>}
                  </span>
                  <span title={STATUS_LABEL[a.status ?? 'none']}>
                    <StatusIcon status={a.status} />
                  </span>
                </li>
              ))}
            </ul>
          </Row>
        )}

        {description && (
          <div className="whitespace-pre-wrap break-words rounded-lg bg-surface-2 p-3 text-sm">
            <Linkified text={description} />
          </div>
        )}

        {safeHttpUrl(event.webLink) && (
          <a href={safeHttpUrl(event.webLink) ?? undefined} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs text-primary hover:underline">
            <ExternalLink className="h-3 w-3" /> Beim Anbieter öffnen
          </a>
        )}
      </div>

      {canRespond && (
        <div className="border-t border-border px-5 py-3">
          <div className="mb-2 text-xs text-muted">Teilnahme</div>
          <div className="flex gap-2">
            <Button size="sm" loading={busy === 'accept'} variant={event.myResponse === 'accepted' ? 'primary' : 'secondary'} onClick={() => respond('accept')}>
              Zusagen
            </Button>
            <Button size="sm" loading={busy === 'tentative'} variant={event.myResponse === 'tentative' ? 'primary' : 'secondary'} onClick={() => respond('tentative')}>
              Vorbehalt
            </Button>
            <Button size="sm" loading={busy === 'decline'} variant={event.myResponse === 'declined' ? 'danger' : 'secondary'} onClick={() => respond('decline')}>
              Absagen
            </Button>
          </div>
        </div>
      )}

      {!readOnly && (
        <div className="flex justify-between gap-2 border-t border-border px-5 py-3">
          <Button variant="ghost" className="text-danger" icon={<Trash2 className="h-4 w-4" />} loading={busy === 'delete'} onClick={remove}>
            Löschen
          </Button>
          <Button icon={<Pencil className="h-4 w-4" />} loading={busy === 'edit'} onClick={edit}>
            Bearbeiten
          </Button>
        </div>
      )}
      {dialog}
      {scopeDialog}
    </aside>
  );
}
