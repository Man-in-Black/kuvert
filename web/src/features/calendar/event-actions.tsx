/**
 * Aktionen für einen Termin (Bearbeiten, Löschen, Zusagen) inklusive Rückfrage bei
 * Serienterminen – gemeinsam genutzt von der Detailansicht und dem Rechtsklick-Menü.
 */
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { CalendarEvent, EventResponse } from '@kuvert/shared';
import { useConfirm } from '@/components/ui';
import { errorMessage } from '@/lib/api';
import { deleteEvent, getEvent, invalidateEvents, respondToEvent } from './api';
import { deleteFollowing, followingRule, isFirstOccurrence, isOccurrence, isRecurring, useSeriesScope, type SplitContext } from './series';

interface Opts {
  /** Bereits geladener Serienmaster (spart einen Abruf) */
  series?: CalendarEvent;
  /** Ladeanzeige der aufrufenden Ansicht */
  setBusy?: (b: string | null) => void;
}

export function useEventActions() {
  const qc = useQueryClient();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const { askScope, dialog: scopeDialog } = useSeriesScope();
  const masterOf = async (event: CalendarEvent, series?: CalendarEvent) => series ?? (await getEvent(event.accountId, event.calendarId, event.recurringEventId!));

  /**
   * Bearbeiten – mit der Instanz, dem Serienmaster (ganze Serie) oder, bei „dieser und
   * alle folgenden“, einem Entwurf des neuen Serienteils samt `split`
   */
  const edit = async (event: CalendarEvent, onEdit: (event: CalendarEvent, split?: SplitContext) => void, opts: Opts = {}) => {
    if (!isOccurrence(event)) return onEdit(event);
    const scope = await askScope('edit', event);
    if (!scope) return;
    if (scope === 'occurrence') return onEdit(event);
    opts.setBusy?.('edit');
    try {
      const master = await masterOf(event, opts.series);
      if (scope === 'series' || isFirstOccurrence(master, event)) return onEdit(master);
      // Entwurf des neuen Serienteils: Inhalte der Serie, Zeiten dieses Termins
      const rule = await followingRule(master, event);
      onEdit({ ...master, start: event.start, end: event.end, allDay: event.allDay, recurrence: rule }, { master, occurrence: event });
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      opts.setBusy?.(null);
    }
  };

  /** Löschen – liefert true, wenn gelöscht wurde */
  const remove = async (event: CalendarEvent, opts: Opts = {}): Promise<boolean> => {
    let targetId = event.id;
    let done = 'Termin gelöscht';
    let following = false;
    if (isOccurrence(event)) {
      const scope = await askScope('delete', event);
      if (!scope) return false;
      if (scope === 'series') {
        targetId = event.recurringEventId!;
        done = 'Serie gelöscht';
      } else if (scope === 'following') {
        following = true;
        done = 'Dieser und alle folgenden Termine gelöscht';
      } else done = 'Termin gelöscht – die übrige Serie bleibt bestehen';
    } else {
      const msg = isRecurring(event)
        ? `„${event.title || 'Ohne Titel'}“ ist eine Terminserie. Alle Termine der Serie löschen?`
        : `Termin „${event.title || 'Ohne Titel'}“ wirklich löschen?`;
      if (!(await confirm(msg, { danger: true }))) return false;
    }
    opts.setBusy?.('delete');
    try {
      if (following) await deleteFollowing({ master: await masterOf(event, opts.series), occurrence: event });
      else await deleteEvent(event.accountId, event.calendarId, targetId);
      toast.success(done);
      await invalidateEvents(qc);
      return true;
    } catch (err) {
      toast.error(errorMessage(err));
      return false;
    } finally {
      opts.setBusy?.(null);
    }
  };

  /** Einladung beantworten – liefert true bei Erfolg */
  const respond = async (event: CalendarEvent, response: EventResponse, opts: Opts = {}): Promise<boolean> => {
    opts.setBusy?.(response);
    try {
      await respondToEvent(event.accountId, event.calendarId, event.id, response);
      toast.success(response === 'accept' ? 'Zugesagt' : response === 'decline' ? 'Abgesagt' : 'Mit Vorbehalt angenommen');
      await invalidateEvents(qc);
      return true;
    } catch (err) {
      toast.error(errorMessage(err));
      return false;
    } finally {
      opts.setBusy?.(null);
    }
  };

  return {
    edit,
    remove,
    respond,
    dialog: (
      <>
        {confirmDialog}
        {scopeDialog}
      </>
    ),
  };
}
