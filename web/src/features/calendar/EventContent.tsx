import type { EventContentArg } from '@fullcalendar/core';
import { MapPin, User, Video } from 'lucide-react';
import type { CalendarEvent } from '@kuvert/shared';
import { eventMeeting, meetingLabel } from './utils';

/** Zusatzangaben einer Terminkachel – einmal pro Termin berechnet, nicht bei jedem Rendern */
export interface EventMeta {
  location?: string;
  meeting?: string;
  organizer?: string;
}

/** Ortsangaben, die nur die Online-Besprechung wiederholen (Link oder „Microsoft Teams-Besprechung“) */
const MEETING_ONLY_LOCATION = /^(https?:\/\/|www\.)|^microsoft teams|teams[- ]?(meeting|besprechung)|^google meet/i;

export function eventMeta(ev: CalendarEvent): EventMeta {
  const meeting = eventMeeting(ev);
  const location = ev.location?.trim();
  return {
    location: location && !MEETING_ONLY_LOCATION.test(location) ? location : undefined,
    meeting: meeting ? meetingLabel(meeting.provider) : undefined,
    // Eigene Termine: der Organisator wäre man selbst – das bringt keine Information
    organizer: ev.isOrganizer ? undefined : ev.organizer?.name || ev.organizer?.address || undefined,
  };
}

/**
 * Terminkachel der Wochen-/Tagesansicht: Zeit und Titel wie bei FullCalendar, darunter Ort,
 * Online-Besprechung und Organisator. Zeilen, die nicht mehr in die Kachel passen, entfallen
 * ganz (CSS: Spaltenumbruch in den unsichtbaren Bereich), statt angeschnitten zu werden.
 */
export function renderEventContent(arg: EventContentArg) {
  const meta = arg.event.extendedProps.meta as EventMeta | undefined;
  if (!arg.view.type.startsWith('timeGrid') || arg.event.allDay || !meta || (!meta.location && !meta.meeting && !meta.organizer)) {
    return true; // Standarddarstellung
  }
  return (
    <div className="fc-event-main-frame">
      {arg.timeText && <div className="fc-event-time">{arg.timeText}</div>}
      <div className="fc-event-title-container k-ev-body">
        <div className="fc-event-title fc-sticky">{arg.event.title || ' '}</div>
        {meta.location && (
          <div className="k-ev-meta" title={meta.location}>
            <MapPin />
            <span>{meta.location}</span>
          </div>
        )}
        {meta.meeting && (
          <div className="k-ev-meta">
            <Video />
            <span>{meta.meeting}</span>
          </div>
        )}
        {meta.organizer && (
          <div className="k-ev-meta" title={`Organisator: ${meta.organizer}`}>
            <User />
            <span>{meta.organizer}</span>
          </div>
        )}
      </div>
    </div>
  );
}
