/**
 * iCalendar-Verarbeitung (ical.js): VEVENT/VTODO lesen, Serien expandieren,
 * Objekte erzeugen und gezielt ändern (unbekannte Eigenschaften bleiben erhalten).
 */
import crypto from 'node:crypto';
import ICAL from 'ical.js';
import type { Attendee, AttendeeStatus, CalendarEvent, EventInput, Task, TaskInput } from '@kuvert/shared';
import { BadRequestError } from '../../core/errors.js';
import { addDays, dateOnly, isoToTime, isoToZonedTime, nthWeekdayOfMonth, timeToDate, timeToIso, wallMs, zoneRules } from './time.js';

type Component = InstanceType<typeof ICAL.Component>;
type ICalTime = InstanceType<typeof ICAL.Time>;
type ICalEvent = InstanceType<typeof ICAL.Event>;

const MAX_OCCURRENCES = 500;
const MAX_ITERATIONS = 20_000;
const DAY_MS = 86_400_000;

export function newUid(): string {
  return `${crypto.randomUUID()}@kuvert`;
}

/* ═════════════════════════════ Schutz vor teuren Daten ═════════════════════════════ */

/** Höchstgröße eines Kalenderobjekts (Zeichen) – ical.js parst es komplett in den Speicher */
const MAX_ICS_CHARS = 1_000_000;
/** Höchstzahl Parameter je Zeile: ical.js sucht je Parameter bis zum Wertbeginn weiter (quadratisch, 4 MB ≈ 16 s) */
const MAX_LINE_PARAMS = 100;
/** Parameter, deren Werte ical.js (iCalendar-Design) als Liste "a","b" liest */
const DQUOTE_LIST_PARAMS = new Set(['member', 'delegated-to', 'delegated-from']);
/** Höchstzahl Serienregeln (RRULE) je Termin bzw. Zeitzonen-Abschnitt */
const MAX_RRULES = 3;
/** Höchstzahl RDATE-/EXDATE-Werte je Termin (ical.js sortiert sie per Einfügen – quadratisch) */
const MAX_RECURRENCE_DATES = 5_000;
/** Höchstzahl Zeitzonen-Abschnitte (STANDARD/DAYLIGHT) mit Regel je VTIMEZONE */
const MAX_TZ_RULES = 50;

/** Zeilen wie ical.js (parse._eachLine): an \n trennen, \r davor entfernen, Fortsetzungszeilen anhängen */
function forEachIcsLine(ics: string, fn: (line: string) => void) {
  let line = '';
  for (let start = 0; start < ics.length; ) {
    let end = ics.indexOf('\n', start);
    if (end < 0) end = ics.length;
    const raw = ics.slice(start, end > start && ics[end - 1] === '\r' ? end - 1 : end);
    if (raw[0] === ' ' || raw[0] === '\t') line += raw.slice(1);
    else {
      if (line) fn(line);
      line = raw;
    }
    start = end + 1;
  }
  if (line) fn(line);
}

/**
 * Zählt die Parameter einer Inhaltszeile so, wie ical.js sie liest (parse._parseParameters,
 * inkl. Anführungszeichen und "a","b"-Listen). Bricht nach `max` ab und merkt sich den nächsten
 * Doppelpunkt – bleibt damit linear, wo ical.js quadratisch wird.
 */
function icalParamCount(line: string, max: number): number {
  const valuePos = line.indexOf(':');
  const paramPos = line.indexOf(';');
  if (paramPos < 0 || (valuePos >= 0 && paramPos > valuePos)) return 0;
  const s = line.slice(paramPos);
  let colon = -2;
  const colonFrom = (from: number) => {
    if (colon !== -1 && colon < from) colon = s.indexOf(':', from);
    return colon;
  };
  let count = 0;
  let pos = 0;
  let lastParam = 0;
  while (count <= max) {
    pos = s.indexOf('=', pos + 1);
    if (pos < 0) break;
    count++;
    if (s[pos + 1] === '"') {
      const name = s.slice(lastParam + 1, pos).toLowerCase();
      pos = s.indexOf('"', pos + 2);
      if (pos >= 0 && DQUOTE_LIST_PARAMS.has(name)) {
        while (s[pos + 1] === ',' && s[pos + 2] === '"') pos = s.indexOf('"', pos + 3);
      }
      if (pos < 0) break; // ical.js wirft (kein schließendes Anführungszeichen)
      lastParam = s.indexOf(';', pos);
      const c = colonFrom(pos);
      if (lastParam < 0 || (c >= 0 && lastParam > c)) break;
    } else {
      const next = s.indexOf(';', pos + 1);
      const c = colonFrom(pos + 1);
      if (next < 0 || (c >= 0 && next > c)) break;
      lastParam = pos = next;
    }
  }
  return count;
}

/** Lineare Vorprüfung vor ICAL.parse: Größe, Wurzel VCALENDAR, Parameter je Zeile */
function assertParseableIcs(ics: string) {
  if (ics.length > MAX_ICS_CHARS) throw new Error('Kalenderobjekt zu groß');
  // Die erste BEGIN-Zeile legt in ical.js das Design fest (vCard: andere Listen-Parameter)
  if (!/^BEGIN:VCALENDAR/i.test(ics.trimStart().slice(0, 20))) throw new Error('Kein iCalendar-Objekt');
  forEachIcsLine(ics, (line) => {
    if (icalParamCount(line, MAX_LINE_PARAMS) > MAX_LINE_PARAMS) throw new Error('Zu viele Parameter in einer Zeile');
  });
}

const RRULE_FREQS = ['SECONDLY', 'MINUTELY', 'HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'];
/** Index in RRULE_FREQS (aufsteigende Periode) */
const HOURLY = 2;
const DAILY = 3;
const WEEKLY = 4;
const MONTHLY = 5;
const YEARLY = 6;
/** Wertebereiche der BY-Teile (Betrag) und ob negative Werte erlaubt sind */
const BY_RANGES: Record<string, [min: number, max: number, signed: boolean]> = {
  BYSECOND: [0, 59, false],
  BYMINUTE: [0, 59, false],
  BYHOUR: [0, 23, false],
  BYMONTH: [1, 12, false],
  BYMONTHDAY: [1, 31, true],
  BYYEARDAY: [1, 366, true],
  BYWEEKNO: [1, 53, true],
  BYSETPOS: [1, 366, true],
};
/** Zeit-BY-Teile in Reihenfolge der FREQ-Stufen (SECONDLY, MINUTELY, HOURLY) */
const TIME_PARTS = ['BYSECOND', 'BYMINUTE', 'BYHOUR'];
const MAX_RRULE_LENGTH = 500;
const MAX_BY_VALUES = 31;
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * Prüft eine Serienregel (RRULE-Wert ohne „RRULE:“, Großschreibung) streng, bevor ical.js sie
 * entfaltet. ical.js 2.2 sucht in RecurIterator.next() bei FREQ=SECONDLY…WEEKLY ohne Abbruch nach
 * dem nächsten passenden Termin – unerfüllbare Regeln (FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30,
 * BYSECOND=60, FREQ=DAILY;BYDAY=1MO, FREQ=DAILY;INTERVAL=7;BYDAY=… u. a.) blockieren den Server
 * dauerhaft. Erlaubt sind nur bekannte Teile in gültigen Bereichen und Kombinationen, die ical.js
 * umsetzt und die nach wenigen tausend Schritten sicher einen Treffer liefern.
 */
export function isSafeRrule(rule: string): boolean {
  if (!rule || rule.length > MAX_RRULE_LENGTH) return false;
  const parts = new Map<string, string>();
  for (const part of rule.split(';')) {
    const eq = part.indexOf('=');
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    if (eq <= 0 || !value || parts.has(key)) return false;
    parts.set(key, value);
  }
  const freq = RRULE_FREQS.indexOf(parts.get('FREQ') ?? '');
  if (freq < 0) return false;

  let interval = 1;
  const by: Record<string, number[]> = {};
  let byday: { n: number; day: string }[] | undefined;
  for (const [key, value] of parts) {
    if (key === 'FREQ') continue;
    if (key === 'INTERVAL') {
      if (!/^\d{1,4}$/.test(value)) return false;
      interval = Number(value);
      if (interval < 1 || interval > 1000) return false;
    } else if (key === 'COUNT') {
      if (!/^\d{1,6}$/.test(value) || Number(value) < 1 || Number(value) > 100_000) return false;
    } else if (key === 'UNTIL') {
      if (!/^\d{8}(T\d{6}Z?)?$/.test(value)) return false;
    } else if (key === 'WKST') {
      if (!/^(MO|TU|WE|TH|FR|SA|SU)$/.test(value)) return false;
    } else if (key === 'BYDAY') {
      const list = value.split(',');
      if (list.length > MAX_BY_VALUES) return false;
      byday = [];
      for (const v of list) {
        const m = /^(?:([+-]?)(\d{1,2}))?(MO|TU|WE|TH|FR|SA|SU)$/.exec(v);
        if (!m) return false;
        const n = m[2] ? Number(m[2]) * (m[1] === '-' ? -1 : 1) : 0;
        if (m[2] && (n === 0 || Math.abs(n) > 53)) return false;
        byday.push({ n, day: m[3]! });
      }
    } else {
      const range = BY_RANGES[key];
      if (!range) return false;
      const list = value.split(',');
      if (list.length > MAX_BY_VALUES) return false;
      const nums: number[] = [];
      for (const v of list) {
        if (!(range[2] ? /^[+-]?\d{1,3}$/ : /^\d{1,2}$/).test(v)) return false;
        const n = Number(v);
        if (Math.abs(n) < range[0] || Math.abs(n) > range[1]) return false;
        nums.push(n);
      }
      by[key] = nums;
    }
  }

  const ordinals = !!byday?.some((d) => d.n !== 0);
  // Kombinationen, die ical.js ablehnt oder nicht umsetzt (leere Jahre → Suche bis Jahr 20000)
  if (by.BYYEARDAY && (freq !== YEARLY || by.BYMONTH || by.BYWEEKNO || by.BYMONTHDAY || ordinals)) return false;
  if (by.BYWEEKNO && (freq !== YEARLY || !byday || by.BYMONTHDAY || ordinals)) return false;
  if (by.BYSETPOS && (freq < MONTHLY || !byday)) return false;
  if (freq === WEEKLY && by.BYMONTHDAY) return false;
  // „n-ter Wochentag“ gibt es nur monatlich/jährlich; ical.js vergleicht sonst „1MO“ mit „MO“ – nie erfüllt
  if (ordinals) {
    if (freq < MONTHLY || by.BYMONTHDAY) return false;
    const limit = freq === MONTHLY || by.BYMONTH ? 5 : 53;
    if (byday!.some((d) => Math.abs(d.n) > limit)) return false;
  }
  // BYMONTH + BYMONTHDAY: Mindestens ein Tag muss in einem der Monate existieren (Februar: 29)
  let leapDayOnly = false;
  if (by.BYMONTH && by.BYMONTHDAY) {
    const fits = by.BYMONTH.flatMap((m) => by.BYMONTHDAY!.filter((d) => Math.abs(d) <= MONTH_DAYS[m - 1]!).map((d) => [m, Math.abs(d)]));
    if (!fits.length) return false;
    leapDayOnly = fits.every(([m, d]) => m === 2 && d === 29);
  }

  if (freq <= HOURLY) {
    // Unterhalb von DAILY prüft ical.js jede Sekunde/Minute/Stunde einzeln gegen alle übrigen BY-Teile:
    // nur die kleineren Zeiteinheiten zulassen, die es ausfächert (HOURLY: BYMINUTE/BYSECOND, MINUTELY: BYSECOND)
    if (byday) return false;
    for (const key of Object.keys(by)) {
      const unit = TIME_PARTS.indexOf(key);
      if (unit < 0 || unit >= freq) return false;
    }
  } else if (freq === DAILY) {
    // Mit INTERVAL > 1 trifft der Schritt evtl. nie (z. B. INTERVAL=7;BYDAY=… am falschen Wochentag)
    if (interval > 1 && (byday || by.BYMONTH || by.BYMONTHDAY)) return false;
    // Negative Monatstage vergleicht ical.js bei DAILY mit dem positiven Tag – nie erfüllt (Endlosschleife)
    if (by.BYMONTHDAY?.some((d) => d < 0)) return false;
    // Wochentag am 29. Februar: Treffer nur alle 28–40 Jahre (> 10 000 Tagesschritte)
    if (leapDayOnly && byday) return false;
  } else if (freq === WEEKLY) {
    // Mit Schritten ≤ 28 Tagen wird jeder Monat erreicht
    if (by.BYMONTH && interval > 4) return false;
  } else if (freq === YEARLY) {
    // Nur der 29. Februar mit INTERVAL > 1: ab ungeradem Jahr nie ein Schaltjahr → Suche bis Jahr 20000
    if (leapDayOnly && interval > 1) return false;
    // Negative Monatstage mit BYDAY rechnet ical.js gegen den falschen Monat um (findet oft nie etwas)
    if (byday && by.BYMONTHDAY?.some((d) => d < 0)) return false;
  }
  return true;
}

/**
 * Laufzeit-Bremse für ical.js (zusätzlich zu isSafeRrule): Ein einzelner Aufruf von init()/next() eines
 * RecurIterator darf höchstens RECUR_CALL_LIMIT_MS rechnen (dort liegen die Endlosschleifen), ein Iterator
 * insgesamt höchstens RECUR_TOTAL_LIMIT_MS (z. B. Zeitzonen, die ical.js in einer Schleife entfaltet).
 * Danach wirft der Iterator – der Aufrufer behandelt das wie eine kaputte Regel. Gemessen wird nur die
 * Zeit innerhalb von init()/next(); gilt auch für andere Nutzer von ical.js im Prozess.
 */
const RECUR_CALL_LIMIT_MS = 100;
const RECUR_TOTAL_LIMIT_MS = 1_000;
{
  type Guarded = { __kvSince?: number; __kvSpent?: number; __kvSteps?: number };
  type Method = (this: Guarded, ...args: unknown[]) => unknown;
  const proto = ICAL.RecurIterator.prototype as unknown as Record<string, Method>;
  const timed = (name: string) => {
    const orig = proto[name]!;
    proto[name] = function (...args) {
      if (this.__kvSince !== undefined) return orig.apply(this, args); // verschachtelter Aufruf
      this.__kvSince = performance.now();
      try {
        return orig.apply(this, args);
      } finally {
        this.__kvSpent = (this.__kvSpent ?? 0) + performance.now() - this.__kvSince;
        this.__kvSince = undefined;
      }
    };
  };
  const stepped = (name: string) => {
    const orig = proto[name]!;
    proto[name] = function (...args) {
      this.__kvSteps = (this.__kvSteps ?? 0) + 1;
      if ((this.__kvSteps & 127) === 0 && this.__kvSince !== undefined) {
        const call = performance.now() - this.__kvSince;
        if (call > RECUR_CALL_LIMIT_MS || (this.__kvSpent ?? 0) + call > RECUR_TOTAL_LIMIT_MS) {
          throw new Error('Serienregel zu aufwendig – Entfaltung abgebrochen');
        }
      }
      return orig.apply(this, args);
    };
  };
  timed('init');
  timed('next');
  stepped('check_contracting_rules');
  stepped('expand_year_days');
  stepped('increment_month');
}

/** Rechenzeit für das Entfalten von Serien je parseEvents-Aufruf bzw. gemeinsamem Budget */
const PARSE_BUDGET_MS = 2_000;

/**
 * Zeitbudget für das Entfalten von Serien, das sich mehrere parseEvents-Aufrufe teilen (z. B. alle
 * Objekte einer Kalenderabfrage). Ist es aufgebraucht, werden weitere Serien nicht mehr entfaltet –
 * Kalender mit vielen teuren Serien (bewusst oder nicht) blockieren den Server so nur begrenzt.
 */
export function newParseBudget(ms = PARSE_BUDGET_MS): { until: number } {
  return { until: performance.now() + ms };
}

/** RRULE-Werte einer Komponente (als Text, wie ical.js sie entfaltet) */
function rruleStrings(comp: Component): string[] {
  return comp.getAllProperties('rrule').map((p) => String(p.getFirstValue() ?? ''));
}

/** Darf die Serie dieses Termins entfaltet werden? (Regeln sicher, nicht zu viele Einzeldaten) */
function recurrenceIsSafe(vevent: Component): boolean {
  const rules = rruleStrings(vevent);
  if (rules.length > MAX_RRULES || !rules.every(isSafeRrule)) return false;
  // Ganztägig (DATE): ical.js kann Uhrzeiten nicht weiterzählen – FREQ unter DAILY bzw. BYHOUR/… fänden nie einen Termin
  const start = vevent.getFirstPropertyValue('dtstart') as unknown as ICalTime | null;
  if (start?.isDate && rules.some((r) => /^FREQ=(SECONDLY|MINUTELY|HOURLY)|;BY(HOUR|MINUTE|SECOND)=/.test(r))) return false;
  let dates = 0;
  for (const name of ['rdate', 'exdate']) for (const p of vevent.getAllProperties(name)) dates += p.getValues().length;
  return dates <= MAX_RECURRENCE_DATES;
}

/** Längster zulässiger TZID-Parameter – time.ts (normalizeTzid) sucht darin per Regex quadratisch nach „Region/Ort“ */
const MAX_TZID_LENGTH = 200;

function assertSaneTzids(comp: Component) {
  for (const p of comp.getAllProperties()) {
    const tz = p.getParameter('tzid');
    if (typeof tz === 'string' && tz.length > MAX_TZID_LENGTH) throw new Error('Ungültige Zeitzone');
  }
  for (const sub of comp.getAllSubcomponents()) assertSaneTzids(sub);
}

/**
 * Parst ein Kalenderobjekt. Wirft bei zu großen/teuren Daten und bei VTIMEZONE-Regeln, die ical.js
 * bei jeder Zeitumrechnung entfalten würde und die nicht sicher sind.
 */
export function parseCalendar(ics: string): Component {
  assertParseableIcs(ics);
  const vcal = new ICAL.Component(ICAL.parse(ics));
  assertSaneTzids(vcal);
  for (const vtz of vcal.getAllSubcomponents('vtimezone')) {
    let ruled = 0;
    for (const part of vtz.getAllSubcomponents()) {
      const rules = rruleStrings(part);
      if (!rules.length) continue;
      // Umstellungsregeln sind jährlich; ical.js entfaltet sie ab DTSTART (oft 1601) bis zum gesuchten Jahr
      const rule = rules[0]!;
      if (++ruled > MAX_TZ_RULES || rules.length > 1 || !rule.startsWith('FREQ=YEARLY') || !isSafeRrule(rule)) {
        throw new Error('Nicht unterstützte Zeitzonenregel');
      }
    }
  }
  return vcal;
}

function newCalendar(): Component {
  const vcal = new ICAL.Component(['vcalendar', [], []]);
  vcal.updatePropertyWithValue('prodid', '-//Kuvert//Kuvert Webmail//DE');
  vcal.updatePropertyWithValue('version', '2.0');
  return vcal;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

/* ═════════════════════════════ Teilnehmer ═════════════════════════════ */

const PARTSTAT_IN: Record<string, AttendeeStatus> = {
  ACCEPTED: 'accepted',
  DECLINED: 'declined',
  TENTATIVE: 'tentative',
  'NEEDS-ACTION': 'needsAction',
  DELEGATED: 'none',
};
const PARTSTAT_OUT: Record<AttendeeStatus, string> = {
  accepted: 'ACCEPTED',
  declined: 'DECLINED',
  tentative: 'TENTATIVE',
  needsAction: 'NEEDS-ACTION',
  none: 'NEEDS-ACTION',
};

const mailto = (v: unknown) => (typeof v === 'string' ? v.replace(/^mailto:/i, '').trim() : '');

function readAttendees(vevent: Component): Attendee[] {
  return vevent.getAllProperties('attendee').map((p) => {
    const cutype = String(p.getParameter('cutype') ?? '').toUpperCase();
    const role = String(p.getParameter('role') ?? '').toUpperCase();
    const cn = p.getParameter('cn');
    return {
      address: mailto(p.getFirstValue()),
      name: typeof cn === 'string' ? cn : undefined,
      status: PARTSTAT_IN[String(p.getParameter('partstat') ?? 'NEEDS-ACTION').toUpperCase()] ?? 'needsAction',
      type: cutype === 'RESOURCE' || cutype === 'ROOM' ? 'resource' : role === 'OPT-PARTICIPANT' ? 'optional' : 'required',
    } satisfies Attendee;
  });
}

function writeAttendees(vevent: Component, attendees: Attendee[], organizerEmail?: string) {
  vevent.removeAllProperties('attendee');
  for (const a of attendees) {
    if (!a.address) continue;
    const p = new ICAL.Property('attendee');
    p.setValue(`mailto:${a.address}`);
    if (a.name) p.setParameter('cn', a.name);
    p.setParameter('partstat', PARTSTAT_OUT[a.status ?? 'needsAction']);
    if (a.type === 'resource') {
      p.setParameter('cutype', 'RESOURCE');
      p.setParameter('role', 'NON-PARTICIPANT');
    } else {
      p.setParameter('role', a.type === 'optional' ? 'OPT-PARTICIPANT' : 'REQ-PARTICIPANT');
      p.setParameter('cutype', 'INDIVIDUAL');
    }
    if ((a.status ?? 'needsAction') === 'needsAction') p.setParameter('rsvp', 'TRUE');
    vevent.addProperty(p);
  }
  if (attendees.length && !vevent.getFirstProperty('organizer') && organizerEmail) {
    const org = new ICAL.Property('organizer');
    org.setValue(`mailto:${organizerEmail}`);
    vevent.addProperty(org);
  }
}

/* ═════════════════════════════ Termine lesen ═════════════════════════════ */

export interface ParseContext {
  accountId: string;
  calendarId: string;
  url: string;
  etag?: string;
  /** eigene Adressen (Organisator/Teilnehmer-Erkennung) */
  ownEmails: string[];
  /** gemeinsames Zeitbudget fürs Entfalten (newParseBudget); ohne: eigenes je Aufruf */
  budget?: { until: number };
}

function tzidOf(vevent: Component, prop = 'dtstart'): string | undefined {
  const tz = vevent.getFirstProperty(prop)?.getParameter('tzid');
  return typeof tz === 'string' ? tz : undefined;
}

function reminderOf(vevent: Component): number | null {
  for (const alarm of vevent.getAllSubcomponents('valarm')) {
    const trigger = alarm.getFirstProperty('trigger');
    const v = trigger?.getFirstValue() as unknown;
    if (v instanceof ICAL.Duration) {
      const related = String(trigger?.getParameter('related') ?? 'START').toUpperCase();
      if (related !== 'START') continue;
      const secs = v.toSeconds();
      return Math.max(0, Math.round(-secs / 60));
    }
  }
  return null;
}

/** Wandelt ein ical.js-Event (Master oder Ausnahme) in ein CalendarEvent. */
function mapEvent(
  ev: ICalEvent,
  ctx: ParseContext,
  start: ICalTime,
  end: ICalTime | undefined,
  occurrence?: { recurrenceIso: string },
): CalendarEvent {
  const vevent = ev.component;
  const tzStart = tzidOf(vevent, 'dtstart');
  const tzEnd = tzidOf(vevent, 'dtend') ?? tzStart;
  const allDay = start.isDate;
  const startIso = timeToIso(start, tzStart);
  let endIso: string;
  if (end) endIso = timeToIso(end, tzEnd);
  else endIso = allDay ? addDays(startIso, 1) : startIso;
  if (allDay && endIso <= startIso) endIso = addDays(startIso, 1);

  const attendees = readAttendees(vevent);
  const own = ctx.ownEmails.map((e) => e.toLowerCase());
  const organizerAddr = mailto(vevent.getFirstPropertyValue('organizer'));
  const organizerCn = vevent.getFirstProperty('organizer')?.getParameter('cn');
  const me = attendees.find((a) => own.includes(a.address.toLowerCase()));
  const status = String(vevent.getFirstPropertyValue('status') ?? '').toUpperCase();
  const transp = String(vevent.getFirstPropertyValue('transp') ?? '').toUpperCase();
  const busyStatus = String(vevent.getFirstPropertyValue('x-microsoft-cdo-busystatus') ?? '').toUpperCase();
  const rrule = vevent.getFirstPropertyValue('rrule') as unknown;
  const description = str(vevent.getFirstPropertyValue('description'));
  // Nur http(s)-Links übernehmen – Termine stammen auch von Externen (kein javascript:, data: …)
  const httpUrl = (v: string | undefined) => (v && /^https?:\/\//i.test(v.trim()) ? v.trim() : undefined);
  const url = httpUrl(str(vevent.getFirstPropertyValue('url')));
  const meetingUrl =
    httpUrl(str(vevent.getFirstPropertyValue('x-google-conference'))) ??
    httpUrl(str(vevent.getFirstPropertyValue('x-microsoft-skypeteamsmeetingurl'))) ??
    description?.match(/https:\/\/(?:teams\.microsoft\.com|meet\.google\.com|[\w.-]*zoom\.us|[\w.-]+\/call\/)[^\s<>"]+/)?.[0];

  return {
    id: occurrence ? `${ctx.url}#${occurrence.recurrenceIso}` : ctx.url,
    accountId: ctx.accountId,
    calendarId: ctx.calendarId,
    title: ev.summary || '(Ohne Titel)',
    description,
    location: str(ev.location),
    start: startIso,
    end: endIso,
    allDay,
    timeZone: tzStart,
    recurrence: rrule ? String(rrule.toString()) : null,
    recurringEventId: occurrence ? ctx.url : undefined,
    originalStart: occurrence?.recurrenceIso,
    attendees: attendees.length ? attendees : undefined,
    organizer: organizerAddr ? { address: organizerAddr, name: typeof organizerCn === 'string' ? organizerCn : undefined } : undefined,
    onlineMeetingUrl: meetingUrl,
    status: status === 'CANCELLED' ? 'cancelled' : status === 'TENTATIVE' ? 'tentative' : 'confirmed',
    showAs:
      transp === 'TRANSPARENT'
        ? 'free'
        : busyStatus === 'OOF'
          ? 'oof'
          : busyStatus === 'WORKINGELSEWHERE'
            ? 'workingElsewhere'
            : status === 'TENTATIVE' || busyStatus === 'TENTATIVE'
              ? 'tentative'
              : 'busy',
    reminderMinutes: reminderOf(vevent),
    myResponse: me?.status,
    isOrganizer: !organizerAddr || own.includes(organizerAddr.toLowerCase()),
    webLink: url,
    color: str(vevent.getFirstPropertyValue('color')),
    etag: ctx.etag,
  };
}

/**
 * Liest alle Termine eines Kalenderobjekts und expandiert Serien im Zeitraum.
 * Instanzen erhalten die ID "<objekt-url>#<recurrence-id als ISO>".
 */
export function parseEvents(ics: string, ctx: ParseContext, range: { start: Date; end: Date }): CalendarEvent[] {
  let vcal: Component;
  try {
    vcal = parseCalendar(ics);
  } catch {
    return [];
  }
  const vevents = vcal.getAllSubcomponents('vevent');
  if (!vevents.length) return [];
  const masters = vevents.filter((v) => !v.getFirstProperty('recurrence-id'));
  const exceptions = vevents.filter((v) => v.getFirstProperty('recurrence-id'));
  // Ausnahmen je UID einmal gruppieren (sonst Termine × Ausnahmen)
  const exceptionsByUid = new Map<unknown, Component[]>();
  for (const x of exceptions) {
    const uid = x.getFirstPropertyValue('uid');
    const list = exceptionsByUid.get(uid);
    if (list) list.push(x);
    else exceptionsByUid.set(uid, [x]);
  }
  const out: CalendarEvent[] = [];
  const overlaps = (s: Date, e: Date) => e > range.start && s < range.end;
  const budget = ctx.budget ?? newParseBudget();

  for (const master of masters) {
    // Ein kaputtes Ereignis (z. B. RRULE, an der ical.js scheitert) darf nicht den ganzen Kalender unlesbar machen
    try {
      parseMaster(master);
    } catch {
      /* Ereignis überspringen */
    }
  }
  function parseMaster(master: Component) {
    const uid = master.getFirstPropertyValue('uid');
    const own = exceptionsByUid.get(uid) ?? [];
    // Unsichere Serienregel (Endlosschleife in ical.js): nicht entfalten, nur den ersten Termin zeigen.
    // vcal ist eine eigene Kopie – nichts davon wird zurückgeschrieben.
    if (!recurrenceIsSafe(master)) {
      master.removeAllProperties('rrule');
      master.removeAllProperties('rdate');
    }
    const ev = new ICAL.Event(master, { exceptions: own });
    const tz = tzidOf(master);

    if (!ev.isRecurring()) {
      const s = ev.startDate;
      if (!s) return;
      const mapped = mapEvent(ev, ctx, s, master.getFirstProperty('dtend') || master.getFirstProperty('duration') ? ev.endDate : undefined);
      const sd = new Date(mapped.allDay ? `${mapped.start}T00:00:00Z` : mapped.start);
      const ed = new Date(mapped.allDay ? `${mapped.end}T00:00:00Z` : mapped.end);
      if (overlaps(sd, ed.getTime() === sd.getTime() ? new Date(sd.getTime() + 1) : ed)) out.push(mapped);
      return;
    }

    // Schnelltest über die Wandzeit (ohne Zeitzonen-Umrechnung, die je Aufruf teuer ist): ±2 Tage decken
    // jeden UTC-Versatz ab. Nicht bei Instanzen, zu denen eine Ausnahme gehören könnte.
    const durMs = Math.max(0, ev.duration?.toSeconds() ?? 0) * 1000;
    const ridDays = new Set<number>();
    let rangeOverride = false;
    for (const x of own) {
      const rid = x.getFirstProperty('recurrence-id');
      if (String(rid?.getParameter('range') ?? '').toUpperCase() === 'THISANDFUTURE') rangeOverride = true;
      const t = rid?.getFirstValue() as unknown as ICalTime | null;
      if (t) ridDays.add(Math.floor(wallMs(t) / DAY_MS));
    }
    const nearOverride = (wall: number) => {
      if (rangeOverride) return true;
      const day = Math.floor(wall / DAY_MS);
      return ridDays.has(day - 1) || ridDays.has(day) || ridDays.has(day + 1);
    };

    if (performance.now() > budget.until) return; // Budget aufgebraucht: Serie nicht mehr entfalten
    const it = ev.iterator();
    let emitted = 0;
    for (let i = 0; i < MAX_ITERATIONS && emitted < MAX_OCCURRENCES; i++) {
      if (performance.now() > budget.until) break;
      const next = it.next();
      if (!next) break;
      const wall = wallMs(next);
      if (wall - 2 * DAY_MS >= range.end.getTime()) break;
      if (wall + durMs + 2 * DAY_MS < range.start.getTime() && !nearOverride(wall)) continue;
      const occStart = timeToDate(next, tz);
      if (occStart >= range.end) break;
      const details = ev.getOccurrenceDetails(next);
      const sDate = timeToDate(details.startDate, tzidOf(details.item.component) ?? tz);
      let eDate = details.endDate ? timeToDate(details.endDate, tzidOf(details.item.component, 'dtend') ?? tz) : sDate;
      if (eDate.getTime() === sDate.getTime()) eDate = new Date(sDate.getTime() + (details.startDate.isDate ? 86_400_000 : 1));
      if (!overlaps(sDate, eDate)) continue;
      const recurrenceIso = timeToIso(details.recurrenceId, tz);
      const mapped = mapEvent(details.item, ctx, details.startDate, details.endDate, { recurrenceIso });
      if (details.item !== ev) mapped.isException = true;
      // Serienregel vom Master übernehmen, damit die Oberfläche die Serie erkennt
      mapped.recurrence = ev.component.getFirstPropertyValue('rrule')?.toString() ?? mapped.recurrence;
      if (mapped.status === 'cancelled') continue;
      out.push(mapped);
      emitted++;
    }
  }

  // Ausnahmen ohne Master im selben Objekt (kommt bei manchen Servern vor)
  const masterUids = new Set(masters.map((m) => m.getFirstPropertyValue('uid')));
  for (const x of exceptions) {
    if (masterUids.has(x.getFirstPropertyValue('uid'))) continue;
    try {
      const ev = new ICAL.Event(x);
      const rid = ev.recurrenceId;
      const mapped = mapEvent(ev, ctx, ev.startDate, ev.endDate, { recurrenceIso: timeToIso(rid, tzidOf(x, 'recurrence-id')) });
      mapped.isException = true;
      const sd = new Date(mapped.allDay ? `${mapped.start}T00:00:00Z` : mapped.start);
      const ed = new Date(mapped.allDay ? `${mapped.end}T00:00:00Z` : mapped.end);
      if (overlaps(sd, ed)) out.push(mapped);
    } catch {
      /* kaputte Ausnahme überspringen */
    }
  }
  return out;
}

/** Liest den Master eines Objekts (bei Serien: Beginn = erster Termin, inkl. RRULE). */
export function parseMasterEvent(ics: string, ctx: ParseContext): CalendarEvent | undefined {
  let vcal: Component;
  try {
    vcal = parseCalendar(ics);
  } catch {
    return undefined;
  }
  const master = findMaster(vcal);
  if (!master) return undefined;
  // Wie in parseEvents: unsichere Serie als Einzeltermin (vcal ist eine eigene Kopie)
  if (!recurrenceIsSafe(master)) {
    master.removeAllProperties('rrule');
    master.removeAllProperties('rdate');
  }
  const ev = new ICAL.Event(master);
  if (!ev.startDate) return undefined;
  return mapEvent(ev, ctx, ev.startDate, master.getFirstProperty('dtend') || master.getFirstProperty('duration') ? ev.endDate : undefined);
}

/* ═════════════════════════════ Termine schreiben ═════════════════════════════ */

function setText(comp: Component, name: string, value: string | undefined) {
  if (value === undefined) return;
  if (value === '') comp.removeAllProperties(name);
  else comp.updatePropertyWithValue(name, value);
}

function setTimeProp(comp: Component, name: string, time: ICalTime) {
  comp.removeAllProperties(name);
  const p = new ICAL.Property(name);
  if (time.isDate) p.resetType('date');
  p.setValue(time);
  comp.addProperty(p);
}

/**
 * Setzt eine Zeit-Eigenschaft. Mit TZID als Wandzeit in dieser Zone – wichtig für
 * Serien, damit „09:00“ auch nach der Sommerzeit-Umstellung 09:00 bleibt. Ohne
 * (auflösbare) Zone als UTC bzw. Datum.
 */
function setTimeValue(comp: Component, name: string, iso: string, allDay: boolean, tzid?: string) {
  const zoned = !allDay && tzid ? isoToZonedTime(iso, tzid) : undefined;
  setTimeProp(comp, name, zoned ?? isoToTime(iso, allDay));
  if (zoned) comp.getFirstProperty(name)?.setParameter('tzid', tzid!);
}

const DAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

/**
 * Ergänzt fehlende VTIMEZONE-Definitionen für alle in VEVENTs verwendeten TZIDs
 * (RFC 5545 verlangt sie). Erzeugt aus der IANA-Zone; unbekannte Zonen bleiben unberührt.
 */
function ensureVtimezones(vcal: Component) {
  const have = new Set(vcal.getAllSubcomponents('vtimezone').map((v) => String(v.getFirstPropertyValue('tzid') ?? '')));
  const used = new Set<string>();
  for (const v of vcal.getAllSubcomponents('vevent')) {
    for (const name of ['dtstart', 'dtend', 'recurrence-id', 'exdate']) {
      for (const p of v.getAllProperties(name)) {
        const tz = p.getParameter('tzid');
        if (typeof tz === 'string' && tz) used.add(tz);
      }
    }
  }
  const offset = (min: number) => ICAL.UtcOffset.fromSeconds(min * 60);
  for (const tzid of used) {
    if (have.has(tzid)) continue;
    const info = zoneRules(tzid);
    if (!info) continue;
    const vtz = new ICAL.Component('vtimezone');
    vtz.addPropertyWithValue('tzid', tzid);
    if (!info.rules.length) {
      const std = new ICAL.Component('standard');
      std.addPropertyWithValue('dtstart', ICAL.Time.fromData({ year: 1970, month: 1, day: 1, hour: 0, minute: 0, second: 0, isDate: false }));
      std.addPropertyWithValue('tzoffsetfrom', offset(info.offset));
      std.addPropertyWithValue('tzoffsetto', offset(info.offset));
      vtz.addSubcomponent(std);
    }
    for (const r of info.rules) {
      const c = new ICAL.Component(r.kind);
      const day = nthWeekdayOfMonth(1970, r.month, r.weekday, r.nth);
      c.addPropertyWithValue('dtstart', ICAL.Time.fromData({ year: 1970, month: r.month, day, hour: r.hour, minute: r.minute, second: 0, isDate: false }));
      c.addPropertyWithValue('rrule', ICAL.Recur.fromString(`FREQ=YEARLY;BYMONTH=${r.month};BYDAY=${r.nth}${DAY_CODES[r.weekday]}`));
      c.addPropertyWithValue('tzoffsetfrom', offset(r.from));
      c.addPropertyWithValue('tzoffsetto', offset(r.to));
      vtz.addSubcomponent(c);
    }
    // VTIMEZONE vor die Termine stellen
    const events = vcal.getAllSubcomponents('vevent');
    for (const e of events) vcal.removeSubcomponent(e);
    vcal.addSubcomponent(vtz);
    for (const e of events) vcal.addSubcomponent(e);
    have.add(tzid);
  }
}

/** Wendet Änderungen aus EventInput auf eine VEVENT-Komponente an. */
function applyEventInput(vevent: Component, input: Partial<EventInput>, opts: { organizerEmail?: string; isMaster: boolean }) {
  setText(vevent, 'summary', input.title);
  setText(vevent, 'location', input.location);
  if (input.description !== undefined) setText(vevent, 'description', input.description);
  // <[^<>]*> statt <[^>]+>: sonst quadratisch bei vielen „<“ ohne „>“
  else if (input.descriptionHtml !== undefined) setText(vevent, 'description', input.descriptionHtml.replace(/<[^<>]*>/g, ' ').replace(/\s+/g, ' ').trim());

  if (input.start !== undefined || input.end !== undefined || input.allDay !== undefined) {
    const curStart = vevent.getFirstPropertyValue('dtstart') as unknown as ICalTime | null;
    const curEnd = vevent.getFirstPropertyValue('dtend') as unknown as ICalTime | null;
    const allDay = input.allDay ?? curStart?.isDate ?? false;
    const tz = tzidOf(vevent);
    // Serien ohne bisherige Zone (neu oder bisher ganztägig) in der Zone des Nutzers verankern
    const recurs = opts.isMaster && (input.recurrence !== undefined ? !!input.recurrence : !!vevent.getFirstProperty('rrule'));
    const writeTz = tz ?? (recurs ? input.timeZone : undefined);
    const writeTzEnd = tzidOf(vevent, 'dtend') ?? writeTz;
    const startIso = input.start ?? (curStart ? timeToIso(curStart, tz) : undefined);
    if (!startIso) throw new Error('Startzeit fehlt');
    let endIso = input.end ?? (curEnd ? timeToIso(curEnd, tzidOf(vevent, 'dtend') ?? tz) : undefined);
    if (allDay) {
      const s = startIso.slice(0, 10);
      let e = (endIso ?? addDays(s, 1)).slice(0, 10);
      if (e <= s) e = addDays(s, 1);
      setTimeProp(vevent, 'dtstart', isoToTime(s, true));
      setTimeProp(vevent, 'dtend', isoToTime(e, true));
    } else {
      if (!endIso || new Date(endIso) < new Date(startIso)) endIso = new Date(new Date(startIso).getTime() + 3600_000).toISOString();
      setTimeValue(vevent, 'dtstart', startIso, false, writeTz);
      setTimeValue(vevent, 'dtend', endIso, false, writeTzEnd);
    }
    vevent.removeAllProperties('duration');
  }

  if (input.attendees !== undefined) writeAttendees(vevent, input.attendees, opts.organizerEmail);

  if (opts.isMaster && input.recurrence !== undefined) {
    vevent.removeAllProperties('rrule');
    const rule = (input.recurrence ?? '').replace(/^RRULE:/i, '').trim().toUpperCase();
    if (rule && !isSafeRrule(rule)) throw new BadRequestError('Ungültige oder nicht unterstützte Serienregel');
    if (rule) vevent.addPropertyWithValue('rrule', ICAL.Recur.fromString(rule));
  }

  if (input.reminderMinutes !== undefined) {
    for (const a of vevent.getAllSubcomponents('valarm')) vevent.removeSubcomponent(a);
    if (input.reminderMinutes !== null && input.reminderMinutes >= 0) {
      const alarm = new ICAL.Component('valarm');
      alarm.addPropertyWithValue('action', 'DISPLAY');
      alarm.addPropertyWithValue('description', String(vevent.getFirstPropertyValue('summary') ?? 'Erinnerung'));
      const trigger = new ICAL.Property('trigger');
      trigger.setValue(ICAL.Duration.fromSeconds(-input.reminderMinutes * 60));
      alarm.addProperty(trigger);
      vevent.addSubcomponent(alarm);
    }
  }

  if (input.showAs !== undefined) {
    vevent.updatePropertyWithValue('transp', input.showAs === 'free' ? 'TRANSPARENT' : 'OPAQUE');
    if (input.showAs === 'tentative') vevent.updatePropertyWithValue('status', 'TENTATIVE');
    else if (String(vevent.getFirstPropertyValue('status') ?? '').toUpperCase() === 'TENTATIVE') vevent.updatePropertyWithValue('status', 'CONFIRMED');
    // Abwesend & Co. hat iCalendar nicht – Outlook/Thunderbird lesen dafür X-MICROSOFT-CDO-BUSYSTATUS
    const cdo = { oof: 'OOF', workingElsewhere: 'WORKINGELSEWHERE' }[input.showAs as string];
    if (cdo) vevent.updatePropertyWithValue('x-microsoft-cdo-busystatus', cdo);
    else vevent.removeAllProperties('x-microsoft-cdo-busystatus');
  }

  const now = ICAL.Time.fromJSDate(new Date(), true);
  vevent.updatePropertyWithValue('dtstamp', now);
  vevent.updatePropertyWithValue('last-modified', now);
}

/** Erzeugt ein neues Kalenderobjekt. */
export function buildNewEvent(input: EventInput, opts: { uid?: string; organizerEmail?: string }): { uid: string; ics: string } {
  const uid = opts.uid ?? newUid();
  const vcal = newCalendar();
  const vevent = new ICAL.Component('vevent');
  vevent.addPropertyWithValue('uid', uid);
  vevent.addPropertyWithValue('created', ICAL.Time.fromJSDate(new Date(), true));
  vevent.addPropertyWithValue('sequence', 0);
  vcal.addSubcomponent(vevent);
  applyEventInput(vevent, { allDay: false, ...input }, { organizerEmail: opts.organizerEmail, isMaster: true });
  if (!input.title) vevent.updatePropertyWithValue('summary', '(Ohne Titel)');
  ensureVtimezones(vcal);
  return { uid, ics: vcal.toString() };
}

function findMaster(vcal: Component): Component | undefined {
  const vevents = vcal.getAllSubcomponents('vevent');
  return vevents.find((v) => !v.getFirstProperty('recurrence-id')) ?? vevents[0];
}

function bumpSequence(vevent: Component) {
  const seq = Number(vevent.getFirstPropertyValue('sequence') ?? 0) || 0;
  vevent.updatePropertyWithValue('sequence', seq + 1);
}

/** Findet die Ausnahme-VEVENT zu einer Recurrence-ID (ISO-Darstellung wie in parseEvents). */
function findException(vcal: Component, master: Component, recurrenceIso: string): Component | undefined {
  const tz = tzidOf(master);
  return vcal.getAllSubcomponents('vevent').find((v) => {
    const rid = v.getFirstPropertyValue('recurrence-id') as unknown as ICalTime | null;
    if (!rid) return false;
    return timeToIso(rid, tzidOf(v, 'recurrence-id') ?? tz) === recurrenceIso;
  });
}

/**
 * Ändert ein bestehendes Objekt. Bei Instanz-IDs (recurrenceIso gesetzt) wird eine
 * Ausnahme (RECURRENCE-ID) angelegt bzw. aktualisiert – die Serie bleibt unverändert.
 */
export function updateEventIcs(
  ics: string,
  input: Partial<EventInput>,
  opts: { recurrenceIso?: string; organizerEmail?: string },
): string {
  const vcal = parseCalendar(ics);
  const master = findMaster(vcal);
  if (!master) throw new Error('Kein VEVENT im Objekt gefunden');

  if (!opts.recurrenceIso) {
    const before = master.getFirstPropertyValue('dtstart') as unknown as ICalTime | null;
    applyEventInput(master, input, { organizerEmail: opts.organizerEmail, isMaster: true });
    bumpSequence(master);
    const after = master.getFirstPropertyValue('dtstart') as unknown as ICalTime | null;
    if (before && after && master.getFirstProperty('rrule')) {
      realignOverrides(vcal, master, before.isDate === after.isDate ? wallMs(after) - wallMs(before) : null);
    }
    if (input.recurrence !== undefined) dropOverridesAfterUntil(vcal, master);
    ensureVtimezones(vcal);
    return vcal.toString();
  }

  let exc = findException(vcal, master, opts.recurrenceIso);
  if (!exc) {
    exc = new ICAL.Component(JSON.parse(JSON.stringify(master.toJSON())));
    exc.removeAllProperties('rrule');
    exc.removeAllProperties('rdate');
    exc.removeAllProperties('exdate');
    const allDay = (master.getFirstPropertyValue('dtstart') as unknown as ICalTime | null)?.isDate ?? false;
    setTimeValue(exc, 'recurrence-id', opts.recurrenceIso, allDay, tzidOf(master));
    // Start/Ende der Instanz übernehmen (Dauer des Masters)
    const mStart = master.getFirstPropertyValue('dtstart') as unknown as ICalTime;
    const mEnd = master.getFirstPropertyValue('dtend') as unknown as ICalTime | null;
    const durMs = mEnd ? timeToDate(mEnd, tzidOf(master, 'dtend') ?? tzidOf(master)).getTime() - timeToDate(mStart, tzidOf(master)).getTime() : 0;
    const instStart = allDay ? opts.recurrenceIso.slice(0, 10) : new Date(opts.recurrenceIso).toISOString();
    const instEnd = allDay ? addDays(instStart, Math.max(1, Math.round(durMs / 86_400_000))) : new Date(new Date(instStart).getTime() + durMs).toISOString();
    applyEventInput(exc, { start: instStart, end: instEnd, allDay }, { isMaster: false });
    vcal.addSubcomponent(exc);
  }
  applyEventInput(exc, input, { organizerEmail: opts.organizerEmail, isMaster: false });
  bumpSequence(exc);
  ensureVtimezones(vcal);
  return vcal.toString();
}

/**
 * Nach dem Verschieben einer ganzen Serie: geänderte bzw. gelöschte Einzeltermine
 * (RECURRENCE-ID, EXDATE) um dieselbe Wandzeit-Differenz mitverschieben, damit sie
 * weiter zu ihren Terminen passen. delta = null (ganztägig ↔ mit Uhrzeit): entfernen.
 */
function realignOverrides(vcal: Component, master: Component, deltaMs: number | null) {
  if (deltaMs === 0) return;
  const uid = master.getFirstPropertyValue('uid');
  const shift = (t: ICalTime) => {
    const c = t.clone();
    c.addDuration(ICAL.Duration.fromSeconds(Math.round(deltaMs! / 1000)));
    return c;
  };
  for (const v of vcal.getAllSubcomponents('vevent')) {
    const rid = v.getFirstProperty('recurrence-id');
    if (!rid || v.getFirstPropertyValue('uid') !== uid) continue;
    if (deltaMs === null) vcal.removeSubcomponent(v);
    else rid.setValue(shift(rid.getFirstValue() as unknown as ICalTime));
  }
  for (const p of master.getAllProperties('exdate')) {
    if (deltaMs === null) master.removeProperty(p);
    else p.setValues(p.getValues().map((t) => shift(t as unknown as ICalTime)));
  }
}

/**
 * Nach dem Kürzen einer Serie (UNTIL): Einzeltermin-Ausnahmen und EXDATEs hinter dem
 * neuen Serienende entfernen, damit andere Programme keine verwaisten Termine zeigen.
 */
function dropOverridesAfterUntil(vcal: Component, master: Component) {
  const rule = master.getFirstPropertyValue('rrule') as unknown as { until?: ICalTime | null } | null;
  const until = rule?.until;
  if (!until) return;
  const tz = tzidOf(master);
  const limit = until.isDate ? timeToDate(until).getTime() + 86_400_000 : timeToDate(until, tz).getTime() + 1;
  const after = (t: ICalTime, tzid?: string) => timeToDate(t, tzid ?? tz).getTime() >= limit;
  const uid = master.getFirstPropertyValue('uid');
  for (const v of vcal.getAllSubcomponents('vevent')) {
    const rid = v.getFirstProperty('recurrence-id');
    if (!rid || v.getFirstPropertyValue('uid') !== uid) continue;
    if (after(rid.getFirstValue() as unknown as ICalTime, tzidOf(v, 'recurrence-id'))) vcal.removeSubcomponent(v);
  }
  for (const p of master.getAllProperties('exdate')) {
    const ptz = p.getParameter('tzid');
    const keep = p.getValues().filter((t) => !after(t as unknown as ICalTime, typeof ptz === 'string' ? ptz : undefined));
    if (!keep.length) master.removeProperty(p);
    else if (keep.length !== p.getValues().length) p.setValues(keep);
  }
}

/** Entfernt eine einzelne Instanz einer Serie (EXDATE + Ausnahme löschen). */
export function excludeOccurrence(ics: string, recurrenceIso: string): string {
  const vcal = parseCalendar(ics);
  const master = findMaster(vcal);
  if (!master) throw new Error('Kein VEVENT im Objekt gefunden');
  const exc = findException(vcal, master, recurrenceIso);
  if (exc) vcal.removeSubcomponent(exc);
  const allDay = (master.getFirstPropertyValue('dtstart') as unknown as ICalTime | null)?.isDate ?? false;
  const tz = tzidOf(master);
  const zoned = !allDay && tz ? isoToZonedTime(recurrenceIso, tz) : undefined;
  const p = new ICAL.Property('exdate');
  if (allDay) p.resetType('date');
  p.setValue(zoned ?? isoToTime(recurrenceIso, allDay));
  if (zoned) p.setParameter('tzid', tz!);
  master.addProperty(p);
  bumpSequence(master);
  return vcal.toString();
}

/** Setzt den eigenen Teilnahmestatus (PARTSTAT). */
export function setPartstat(ics: string, ownEmails: string[], response: 'accept' | 'tentative' | 'decline'): string {
  const vcal = parseCalendar(ics);
  const own = ownEmails.map((e) => e.toLowerCase());
  const value = response === 'accept' ? 'ACCEPTED' : response === 'tentative' ? 'TENTATIVE' : 'DECLINED';
  let found = false;
  for (const vevent of vcal.getAllSubcomponents('vevent')) {
    for (const p of vevent.getAllProperties('attendee')) {
      if (own.includes(mailto(p.getFirstValue()).toLowerCase())) {
        p.setParameter('partstat', value);
        p.removeParameter('rsvp');
        found = true;
      }
    }
    vevent.updatePropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(), true));
  }
  if (!found) throw new Error('Sie sind kein Teilnehmer dieses Termins');
  return vcal.toString();
}

/* ═════════════════════════════ Aufgaben (VTODO) ═════════════════════════════ */

function priorityToImportance(p: unknown): Task['importance'] {
  const n = Number(p);
  if (!n) return 'normal';
  if (n <= 4) return 'high';
  if (n === 5) return 'normal';
  return 'low';
}

function importanceToPriority(i: Task['importance']): number {
  return i === 'high' ? 1 : i === 'low' ? 9 : 5;
}

export function parseTodos(ics: string, ctx: { accountId: string; listId: string; url: string; etag?: string }): Task[] {
  let vcal: Component;
  try {
    vcal = parseCalendar(ics);
  } catch {
    return [];
  }
  return vcal
    .getAllSubcomponents('vtodo')
    .filter((t) => !t.getFirstProperty('recurrence-id'))
    .flatMap((t): Task[] => {
      // Eine kaputte Aufgabe nicht die ganze Liste unlesbar machen lassen
      try {
        return [todoOf(t)];
      } catch {
        return [];
      }
    });

  function todoOf(t: Component): Task {
      const due = t.getFirstPropertyValue('due') as unknown as ICalTime | null;
      const completedAt = t.getFirstPropertyValue('completed') as unknown as ICalTime | null;
      const created = t.getFirstPropertyValue('created') as unknown as ICalTime | null;
      const modified = t.getFirstPropertyValue('last-modified') as unknown as ICalTime | null;
      const status = String(t.getFirstPropertyValue('status') ?? '').toUpperCase();
      const parent = t
        .getAllProperties('related-to')
        .find((p) => String(p.getParameter('reltype') ?? 'PARENT').toUpperCase() === 'PARENT')
        ?.getFirstValue();
      return {
        id: ctx.url,
        accountId: ctx.accountId,
        listId: ctx.listId,
        title: String(t.getFirstPropertyValue('summary') ?? '') || '(Ohne Titel)',
        notes: str(t.getFirstPropertyValue('description')),
        due: due ? timeToIso(due, tzidOf(t, 'due')) : null,
        completed: status === 'COMPLETED' || !!completedAt,
        completedAt: completedAt ? timeToIso(completedAt) : null,
        importance: priorityToImportance(t.getFirstPropertyValue('priority')),
        createdAt: created ? timeToIso(created) : undefined,
        updatedAt: modified ? timeToIso(modified) : undefined,
        parentId: typeof parent === 'string' ? parent : null,
        etag: ctx.etag,
      } satisfies Task;
  }
}

function applyTodoInput(vtodo: Component, input: TaskInput) {
  setText(vtodo, 'summary', input.title);
  if (input.notes !== undefined) setText(vtodo, 'description', input.notes);
  if (input.due !== undefined) {
    vtodo.removeAllProperties('due');
    if (input.due) {
      const dateOnlyValue = /^\d{4}-\d{2}-\d{2}$/.test(input.due);
      setTimeProp(vtodo, 'due', isoToTime(input.due, dateOnlyValue));
    }
  }
  if (input.importance !== undefined) vtodo.updatePropertyWithValue('priority', importanceToPriority(input.importance));
  if (input.completed !== undefined) {
    if (input.completed) {
      vtodo.updatePropertyWithValue('status', 'COMPLETED');
      vtodo.updatePropertyWithValue('percent-complete', 100);
      if (!vtodo.getFirstProperty('completed')) vtodo.updatePropertyWithValue('completed', ICAL.Time.fromJSDate(new Date(), true));
    } else {
      vtodo.updatePropertyWithValue('status', 'NEEDS-ACTION');
      vtodo.removeAllProperties('completed');
      vtodo.removeAllProperties('percent-complete');
    }
  }
  const now = ICAL.Time.fromJSDate(new Date(), true);
  vtodo.updatePropertyWithValue('dtstamp', now);
  vtodo.updatePropertyWithValue('last-modified', now);
}

export function buildNewTodo(input: TaskInput): { uid: string; ics: string } {
  const uid = newUid();
  const vcal = newCalendar();
  const vtodo = new ICAL.Component('vtodo');
  vtodo.addPropertyWithValue('uid', uid);
  vtodo.addPropertyWithValue('created', ICAL.Time.fromJSDate(new Date(), true));
  vtodo.addPropertyWithValue('status', 'NEEDS-ACTION');
  vcal.addSubcomponent(vtodo);
  applyTodoInput(vtodo, { ...input, title: input.title || '(Ohne Titel)' });
  return { uid, ics: vcal.toString() };
}

export function updateTodoIcs(ics: string, input: TaskInput): string {
  const vcal = parseCalendar(ics);
  const vtodo = vcal.getAllSubcomponents('vtodo').find((t) => !t.getFirstProperty('recurrence-id'));
  if (!vtodo) throw new Error('Kein VTODO im Objekt gefunden');
  applyTodoInput(vtodo, input);
  const seq = Number(vtodo.getFirstPropertyValue('sequence') ?? 0) || 0;
  vtodo.updatePropertyWithValue('sequence', seq + 1);
  return vcal.toString();
}

export { dateOnly };
