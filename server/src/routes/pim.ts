/**
 * Kalender, Kontakte, Aufgaben, Cloud-Speicher und Online-Meetings –
 * jeweils kontoübergreifend aggregiert.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type {
  AddressBook,
  AddressSuggestion,
  BusySlot,
  BusyStatus,
  CalendarEvent,
  CalendarInfo,
  Contact,
  EventInput,
  PersonAvailability,
  PersonCalendarResult,
  PlaceDetails,
  PlaceSuggestion,
  Task,
  TaskList,
} from '@kuvert/shared';
import { getDb } from '../core/db.js';
import { BadRequestError } from '../core/errors.js';
import { contactMatches } from '../core/contact-search.js';
import { autocompletePlaces, placeDetails } from '../core/places.js';
import { SOURCE_BOOK_ID, type ContactSource } from '../core/hooks.js';
import type { AccountRecord, ModuleContext } from '../core/module.js';
import { uploads } from '../core/uploads.js';
import { isSafeRrule } from '../modules/dav/ical.js';
import { normalizeTzid, zonedToUtc } from '../modules/dav/time.js';
import { parse, sendFile, settleByAccount } from './util.js';

type AccParams = { Params: { accountId: string } };

const attendee = z.object({
  name: z.string().optional(),
  address: z.string(),
  status: z.enum(['accepted', 'declined', 'tentative', 'needsAction', 'none']).optional(),
  type: z.enum(['required', 'optional', 'resource']).optional(),
});

/**
 * Serienregel (RRULE-Wert): nur Regeln, die ical.js sicher entfalten kann – unerfüllbare Regeln
 * (z. B. FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30) ließen den Server beim Lesen endlos rechnen.
 */
const recurrence = z
  .string()
  .max(500)
  .transform((s) => s.trim().replace(/^RRULE:/i, '').toUpperCase())
  .refine((s) => !s || isSafeRrule(s), 'Ungültige oder nicht unterstützte Serienregel');

const eventInput = z.object({
  title: z.string().default(''),
  description: z.string().optional(),
  descriptionHtml: z.string().optional(),
  location: z.string().optional(),
  start: z.string(),
  end: z.string(),
  allDay: z.boolean().optional(),
  timeZone: z.string().optional(),
  attendees: z.array(attendee).optional(),
  recurrence: recurrence.nullable().optional(),
  reminderMinutes: z.number().nullable().optional(),
  onlineMeeting: z.boolean().optional(),
  showAs: z.enum(['free', 'busy', 'tentative', 'oof', 'workingElsewhere']).optional(),
});

/**
 * Teiländerung eines Termins: nur gesendete Felder ändern sich. Achtung, Zod 4 setzt
 * `.default()` auch innerhalb von `.partial()` ein – ohne diese Überschreibung würde
 * jedes Verschieben den Titel auf "" setzen.
 */
const eventPatch = eventInput.extend({ title: z.string().optional() }).partial();

const contactInput = z.object({
  displayName: z.string().default(''),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  company: z.string().optional(),
  department: z.string().optional(),
  jobTitle: z.string().optional(),
  emails: z.array(z.object({ type: z.string().optional(), address: z.string() })).default([]),
  phones: z.array(z.object({ type: z.string().optional(), number: z.string() })).default([]),
  addresses: z
    .array(
      z.object({
        type: z.string().optional(),
        street: z.string().optional(),
        city: z.string().optional(),
        postalCode: z.string().optional(),
        region: z.string().optional(),
        country: z.string().optional(),
      }),
    )
    .optional(),
  birthday: z.string().nullable().optional(),
  notes: z.string().optional(),
  website: z.string().optional(),
  photoUrl: z.string().optional(),
});

const taskInput = z.object({
  title: z.string().optional(),
  notes: z.string().optional(),
  due: z.string().nullable().optional(),
  completed: z.boolean().optional(),
  importance: z.enum(['low', 'normal', 'high']).optional(),
  mailRef: z
    .object({
      accountId: z.string().min(1).max(200),
      folderId: z.string().min(1).max(2000),
      messageId: z.string().min(1).max(2000),
      subject: z.string().max(1000).optional(),
      from: z.string().max(500).optional(),
    })
    .nullable()
    .optional(),
});

const DAY_MS = 86_400_000;

/** E-Mail-Adresse einer Person (für Personenkalender und Terminsuche) */
const personAddress = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Ungültige E-Mail-Adresse');

const domainOf = (address: string) => address.slice(address.lastIndexOf('@') + 1).toLowerCase();

/** Zeitraum prüfen und normalisieren (Anbieter begrenzen Frei/Gebucht-Abfragen) */
function checkedRange(r: { start: string; end: string }, maxDays: number): { start: string; end: string } {
  const s = Date.parse(r.start);
  const e = Date.parse(r.end);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) throw new BadRequestError('Ungültiger Zeitraum');
  if (e - s > maxDays * DAY_MS) throw new BadRequestError(`Der Zeitraum darf höchstens ${maxDays} Tage umfassen`);
  return { start: new Date(s).toISOString(), end: new Date(e).toISOString() };
}

const BUSY_LABEL: Record<BusyStatus, string> = {
  busy: 'Gebucht',
  tentative: 'Mit Vorbehalt',
  oof: 'Abwesend',
  workingElsewhere: 'Woanders tätig',
};

/** Uhrzeit (HH:MM) und Datum eines Zeitpunkts in einer Zone */
function localParts(iso: string, tz: string): { date: string; time: string } {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/** Frei/Gebucht-Block einer Person als (nur lesender) Termin für die Kalenderansicht */
function busyToEvent(address: string, accountId: string, b: BusySlot, index: number, tz: string): CalendarEvent {
  // Ganztägige Einträge kommen als Mitternacht-bis-Mitternacht (in der Zone der Person bzw. des Betrachters)
  const s = localParts(b.start, tz);
  const e = localParts(b.end, tz);
  const allDay = s.time === '00:00' && e.time === '00:00' && Date.parse(b.end) - Date.parse(b.start) >= DAY_MS - 3_600_000;
  return {
    id: `busy:${index}:${b.start}`,
    accountId,
    calendarId: `person:${address}`,
    title: b.title || BUSY_LABEL[b.status],
    location: b.location,
    start: allDay ? s.date : b.start,
    end: allDay ? e.date : b.end,
    allDay,
    showAs: b.status,
    status: b.status === 'tentative' ? 'tentative' : 'confirmed',
    owner: address,
    busyOnly: true,
  };
}

/** Eigene Termine → belegte Zeiten (frei, abgesagt und ganztägige Hinweise wie Geburtstage blockieren nicht) */
function ownBusy(events: CalendarEvent[], tz: string): BusySlot[] {
  const out: BusySlot[] = [];
  for (const ev of events) {
    if (ev.status === 'cancelled' || ev.showAs === 'free' || ev.myResponse === 'declined') continue;
    const status: BusyStatus = ev.showAs ?? 'busy';
    if (ev.allDay) {
      if (status !== 'oof') continue;
      const [y, m, d] = ev.start.slice(0, 10).split('-').map(Number);
      const [y2, m2, d2] = ev.end.slice(0, 10).split('-').map(Number);
      out.push({
        start: zonedToUtc(y!, m!, d!, 0, 0, 0, tz).toISOString(),
        end: zonedToUtc(y2!, m2!, d2!, 0, 0, 0, tz).toISOString(),
        status,
        title: ev.title,
      });
      continue;
    }
    out.push({ start: new Date(ev.start).toISOString(), end: new Date(ev.end).toISOString(), status, title: ev.title, location: ev.location });
  }
  return out;
}

export async function pimRoutes(app: FastifyInstance, ctx: ModuleContext) {
  const { accounts } = ctx;

  /* ═════════════════════════════ Kalender ═════════════════════════════ */

  /* Ortssuche (Google Places) für das Feld „Ort“ im Termin-Dialog */
  const placeQuery = z.object({
    q: z.string().trim().min(2).max(200),
    session: z.string().max(64).optional(),
    lang: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/).optional(),
  });
  app.get('/api/calendar/places', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req): Promise<PlaceSuggestion[]> => {
    const q = parse(placeQuery, req.query);
    return autocompletePlaces(q.q, q.session, q.lang);
  });

  const placeDetailQuery = z.object({
    name: z.string().max(300).optional(),
    session: z.string().max(64).optional(),
    lang: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/).optional(),
  });
  app.get<{ Params: { placeId: string } }>(
    '/api/calendar/places/:placeId',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (req): Promise<PlaceDetails> => {
      if (!/^[\w-]{1,300}$/.test(req.params.placeId)) throw new BadRequestError('Ungültige Orts-ID');
      const q = parse(placeDetailQuery, req.query);
      return placeDetails(req.params.placeId, q.name, q.session, q.lang);
    },
  );


  app.get('/api/calendar/calendars', async (req) => {
    const accs = accounts.withCapability(req.user.id, 'calendar');
    const { results, errors } = await settleByAccount(accs, (a) => accounts.providersFor(a as AccountRecord).calendar!.listCalendars());
    const calendars: CalendarInfo[] = results.flatMap((r) => r.value.map((c) => ({ ...c, accountId: r.accountId })));
    return { calendars, errors };
  });

  /** Termine mehrerer Kalender im Zeitraum (ohne Angabe: alle Kalender) */
  app.post('/api/calendar/events/query', async (req) => {
    const body = parse(
      z.object({
        start: z.string(),
        end: z.string(),
        calendars: z.array(z.object({ accountId: z.string(), calendarId: z.string() })).optional(),
      }),
      req.body,
    );
    const accs = accounts.withCapability(req.user.id, 'calendar');
    const wanted = body.calendars;
    const { results, errors } = await settleByAccount(accs, async (a) => {
      const cal = accounts.providersFor(a as AccountRecord).calendar!;
      const ids = wanted ? wanted.filter((w) => w.accountId === a.id).map((w) => w.calendarId) : (await cal.listCalendars()).map((c) => c.id);
      const lists = await Promise.all(ids.map((id) => cal.listEvents(id, { start: body.start, end: body.end })));
      return lists.flat();
    });
    const events: CalendarEvent[] = results.flatMap((r) => r.value.map((e) => ({ ...e, accountId: r.accountId })));
    return { events, errors };
  });

  /* ───────────── Kalender anderer Personen & Terminsuche ───────────── */

  /** Kalender-Konten, deren Anbieter die Abfrage kann – Konten mit derselben Domain wie die Personen zuerst */
  const capableAccounts = (userId: string, method: 'listPersonEvents' | 'getAvailability', domains: Set<string>) =>
    accounts
      .withCapability(userId, 'calendar')
      .filter((a) => {
        try {
          return typeof accounts.providersFor(a as AccountRecord).calendar?.[method] === 'function';
        } catch {
          return false;
        }
      })
      .sort((a, b) => Number(domains.has(domainOf(b.email))) - Number(domains.has(domainOf(a.email))));

  /** Frei/Gebucht: Konten der Reihe nach fragen, bis jede Adresse Daten hat */
  async function availabilityFor(userId: string, addresses: string[], range: { start: string; end: string }, tz: string) {
    const result = new Map<string, PersonAvailability>();
    for (const acc of capableAccounts(userId, 'getAvailability', new Set(addresses.map(domainOf)))) {
      const open = addresses.filter((a) => result.get(a)?.status !== 'ok');
      if (!open.length) break;
      try {
        const list = await accounts.providersFor(acc as AccountRecord).calendar!.getAvailability!(open, range, tz);
        for (const p of list) if (p.status === 'ok' || !result.has(p.address)) result.set(p.address, { ...p, accountId: acc.id });
      } catch (err) {
        ctx.log.debug({ err, account: acc.id }, 'Frei/Gebucht nicht abrufbar');
        for (const a of open) if (!result.has(a)) result.set(a, { address: a, status: 'unknown', busy: [], error: (err as Error).message });
      }
    }
    return result;
  }

  /**
   * Termine anderer Personen für die Kalenderansicht: freigegebener Kalender mit Details,
   * sonst Frei/Gebucht (wie Outlook, wenn nur „Frei/Gebucht anzeigen“ erlaubt ist).
   */
  app.post('/api/calendar/people/events', async (req): Promise<{ people: PersonCalendarResult[] }> => {
    const body = parse(
      z.object({ start: z.string(), end: z.string(), timeZone: z.string().max(100).optional(), people: z.array(personAddress).max(30) }),
      req.body,
    );
    const range = checkedRange(body, 100);
    const tz = normalizeTzid(body.timeZone) ?? 'UTC';
    const people = [...new Set(body.people)];
    const results = new Map<string, PersonCalendarResult>();

    await Promise.all(
      people.map(async (addr) => {
        for (const acc of capableAccounts(req.user.id, 'listPersonEvents', new Set([domainOf(addr)]))) {
          try {
            const events = await accounts.providersFor(acc as AccountRecord).calendar!.listPersonEvents!(addr, range);
            if (events) {
              results.set(addr, { address: addr, accountId: acc.id, access: 'full', events: events.map((e) => ({ ...e, accountId: acc.id, owner: addr })) });
              return;
            }
          } catch (err) {
            ctx.log.debug({ err, account: acc.id }, 'Kalender der Person nicht lesbar');
          }
        }
      }),
    );

    const rest = people.filter((a) => !results.has(a));
    if (rest.length) {
      const avail = await availabilityFor(req.user.id, rest, range, tz);
      for (const addr of rest) {
        const a = avail.get(addr);
        if (!a || a.status !== 'ok' || !a.accountId) {
          results.set(addr, { address: addr, access: 'none', events: [], error: a?.error ?? 'Kein verbundenes Konto liefert Daten zu dieser Person' });
          continue;
        }
        results.set(addr, { address: addr, accountId: a.accountId, access: 'freebusy', events: a.busy.map((b, i) => busyToEvent(addr, a.accountId!, b, i, tz)) });
      }
    }
    return { people: people.map((a) => results.get(a)!) };
  });

  /**
   * Terminsuche: belegte Zeiten und Arbeitszeiten aller Teilnehmenden. Die eigene Belegung kommt aus
   * den übergebenen eigenen Kalendern (kontoübergreifend), die eigenen Arbeitszeiten – falls bekannt – vom Anbieter.
   */
  app.post('/api/calendar/availability', async (req) => {
    const body = parse(
      z.object({
        start: z.string(),
        end: z.string(),
        timeZone: z.string().max(100).optional(),
        attendees: z.array(personAddress).max(50),
        calendars: z.array(z.object({ accountId: z.string(), calendarId: z.string() })).max(200).optional(),
      }),
      req.body,
    );
    const range = checkedRange(body, 62);
    const tz = normalizeTzid(body.timeZone) ?? 'UTC';
    const own = new Set(accounts.list(req.user.id).map((a) => a.email.toLowerCase()));
    const attendees = [...new Set(body.attendees)].filter((a) => !own.has(a));

    // Eigene Adresse beim Anbieter mitfragen – liefert die eigenen Arbeitszeiten
    const selfAcc = capableAccounts(req.user.id, 'getAvailability', new Set(attendees.map(domainOf)))[0];
    const selfAddr = selfAcc?.email.toLowerCase();
    const [avail, ownEvents] = await Promise.all([
      availabilityFor(req.user.id, selfAddr ? [...attendees, selfAddr] : attendees, range, tz),
      settleByAccount(accounts.withCapability(req.user.id, 'calendar'), async (a) => {
        const ids = (body.calendars ?? []).filter((c) => c.accountId === a.id).map((c) => c.calendarId);
        const cal = accounts.providersFor(a as AccountRecord).calendar!;
        return (await Promise.all(ids.map((id) => cal.listEvents(id, range)))).flat();
      }),
    ]);
    const selfAvail = selfAddr ? avail.get(selfAddr) : undefined;
    const selfBusy = body.calendars ? ownBusy(ownEvents.results.flatMap((r) => r.value), tz) : (selfAvail?.busy ?? []);
    return {
      self: { busy: selfBusy, workingHours: selfAvail?.status === 'ok' ? selfAvail.workingHours : undefined },
      people: attendees.map((a) => avail.get(a) ?? { address: a, status: 'unknown', busy: [] }),
      errors: ownEvents.errors,
    };
  });

  app.post<AccParams>('/api/calendar/accounts/:accountId/events', async (req) => {
    const body = parse(z.object({ calendarId: z.string(), event: eventInput }), req.body);
    const ev = await accounts.require(req.user.id, req.params.accountId, 'calendar').createEvent(body.calendarId, body.event as EventInput);
    ctx.bus.publish(req.user.id, { type: 'calendar.changed', accountId: req.params.accountId });
    return ev;
  });

  app.patch<AccParams>('/api/calendar/accounts/:accountId/events', async (req) => {
    const body = parse(z.object({ calendarId: z.string(), eventId: z.string(), event: eventPatch }), req.body);
    const ev = await accounts
      .require(req.user.id, req.params.accountId, 'calendar')
      .updateEvent(body.calendarId, body.eventId, body.event as Partial<EventInput>);
    ctx.bus.publish(req.user.id, { type: 'calendar.changed', accountId: req.params.accountId });
    return ev;
  });

  app.get<AccParams & { Querystring: { calendarId: string; eventId: string } }>('/api/calendar/accounts/:accountId/events/item', async (req) => {
    const q = parse(z.object({ calendarId: z.string(), eventId: z.string() }), req.query);
    const cal = accounts.require(req.user.id, req.params.accountId, 'calendar');
    if (!cal.getEvent) throw new BadRequestError('Einzelabruf von Terminen wird von diesem Konto nicht unterstützt');
    return cal.getEvent(q.calendarId, q.eventId);
  });

  app.delete<AccParams & { Querystring: { calendarId: string; eventId: string } }>('/api/calendar/accounts/:accountId/events', async (req) => {
    await accounts.require(req.user.id, req.params.accountId, 'calendar').deleteEvent(req.query.calendarId, req.query.eventId);
    ctx.bus.publish(req.user.id, { type: 'calendar.changed', accountId: req.params.accountId });
    return { ok: true };
  });

  app.post<AccParams>('/api/calendar/accounts/:accountId/events/respond', async (req) => {
    const body = parse(
      z.object({ calendarId: z.string(), eventId: z.string(), response: z.enum(['accept', 'tentative', 'decline']), comment: z.string().optional() }),
      req.body,
    );
    const cal = accounts.require(req.user.id, req.params.accountId, 'calendar');
    if (!cal.respondToEvent) throw new BadRequestError('Antworten auf Einladungen wird nicht unterstützt');
    await cal.respondToEvent(body.calendarId, body.eventId, body.response, body.comment);
    ctx.bus.publish(req.user.id, { type: 'calendar.changed', accountId: req.params.accountId });
    return { ok: true };
  });

  /* ═════════════════════════════ Online-Meetings (Teams/Meet) ═════════════════════════════ */

  app.get('/api/meetings/accounts', async (req) =>
    accounts.withCapability(req.user.id, 'meetings').map((a) => accounts.toInfo(a)),
  );

  app.post<AccParams>('/api/meetings/accounts/:accountId', async (req) => {
    const body = parse(z.object({ subject: z.string().default('Besprechung'), start: z.string(), end: z.string() }), req.body);
    return accounts.require(req.user.id, req.params.accountId, 'meetings').createMeeting(body);
  });

  /* ═════════════════════════════ Kontakte ═════════════════════════════ */

  /** Kontaktquellen ohne Mailkonto (z. B. ein CRM), die der Benutzer eingerichtet hat */
  const sourcesFor = (userId: string): ContactSource[] => ctx.hooks.contactSources.filter((s) => s.available(userId));
  const sourceBook = (s: ContactSource): AddressBook => ({
    id: SOURCE_BOOK_ID,
    accountId: s.id,
    name: s.bookName,
    readOnly: true,
    sourceName: s.name,
    sourceColor: s.color,
  });
  const sourceContacts = async (userId: string, s: ContactSource, search: string | undefined, limit: number) => {
    const all = await s.listContacts(userId);
    return (search?.trim() ? all.filter((c) => contactMatches(c, search)) : all).slice(0, limit);
  };

  app.get('/api/contacts/addressbooks', async (req) => {
    const accs = accounts.withCapability(req.user.id, 'contacts');
    const { results, errors } = await settleByAccount(accs, (a) => accounts.providersFor(a as AccountRecord).contacts!.listAddressBooks());
    const addressBooks: AddressBook[] = [
      ...results.flatMap((r) => r.value.map((b) => ({ ...b, accountId: r.accountId }))),
      ...sourcesFor(req.user.id).map(sourceBook),
    ];
    return { addressBooks, errors };
  });

  app.get<{ Querystring: { accountId?: string; addressBookId?: string; search?: string; cursor?: string; limit?: string } }>(
    '/api/contacts',
    async (req) => {
      const q = req.query;
      const limit = Math.min(Number(q.limit ?? 200) || 200, 1000);
      const sources = sourcesFor(req.user.id).filter((s) => !q.accountId || s.id === q.accountId);
      if (q.accountId && sources.length) {
        return { items: await sourceContacts(req.user.id, sources[0]!, q.search, limit), nextCursor: null };
      }
      if (q.accountId && q.addressBookId) {
        return accounts
          .require(req.user.id, q.accountId, 'contacts')
          .listContacts(q.addressBookId, { search: q.search, cursor: q.cursor, limit });
      }
      const accs = accounts.withCapability(req.user.id, 'contacts').filter((a) => !q.accountId || a.id === q.accountId);
      const { results, errors } = await settleByAccount(accs, async (a) => {
        const c = accounts.providersFor(a as AccountRecord).contacts!;
        const books = await c.listAddressBooks();
        const pages = await Promise.all(books.map((b) => c.listContacts(b.id, { search: q.search, limit })));
        return pages.flatMap((p) => p.items);
      });
      const fromSources = await settleByAccount(sources, (s) => sourceContacts(req.user.id, s, q.search, limit));
      const items: Contact[] = [
        ...results.flatMap((r) => r.value.map((c) => ({ ...c, accountId: r.accountId }))),
        ...fromSources.results.flatMap((r) => r.value),
      ].sort((a, b) => a.displayName.localeCompare(b.displayName, 'de'));
      return { items, nextCursor: null, errors: [...errors, ...fromSources.errors] };
    },
  );

  app.post<AccParams>('/api/contacts/accounts/:accountId', async (req) => {
    const body = parse(z.object({ addressBookId: z.string(), contact: contactInput }), req.body);
    return accounts.require(req.user.id, req.params.accountId, 'contacts').createContact(body.addressBookId, body.contact);
  });

  app.put<AccParams>('/api/contacts/accounts/:accountId', async (req) => {
    const body = parse(z.object({ addressBookId: z.string(), contactId: z.string(), contact: contactInput }), req.body);
    return accounts.require(req.user.id, req.params.accountId, 'contacts').updateContact(body.addressBookId, body.contactId, body.contact);
  });

  app.delete<AccParams & { Querystring: { addressBookId: string; contactId: string } }>('/api/contacts/accounts/:accountId', async (req) => {
    await accounts.require(req.user.id, req.params.accountId, 'contacts').deleteContact(req.query.addressBookId, req.query.contactId);
    return { ok: true };
  });

  /** Adress-Autovervollständigung: zuletzt verwendet + Kontakte + Verzeichnis */
  app.get<{ Querystring: { q: string } }>('/api/contacts/autocomplete', async (req) => {
    const q = (req.query.q ?? '').trim();
    if (q.length < 1) return [];
    const like = `%${q.replace(/[%_]/g, '')}%`;
    const recent = (
      getDb()
        .prepare(
          `SELECT address, name FROM recent_addresses WHERE user_id = ? AND (address LIKE ? OR name LIKE ?)
           ORDER BY count DESC, last_used DESC LIMIT 8`,
        )
        .all(req.user.id, like, like) as { address: string; name: string | null }[]
    ).map<AddressSuggestion>((r) => ({ address: r.address, name: r.name ?? undefined, source: 'recent' }));

    const accs = accounts.withCapability(req.user.id, 'contacts');
    const timeout = <T>(p: Promise<T>, ms: number) =>
      Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
    // Parallel zu den Konten anfragen
    const sourcesPending = settleByAccount(sourcesFor(req.user.id), async (s) => {
      const list = s.suggest
        ? await timeout(s.suggest(req.user.id, q, 8), 2500)
        : (await timeout(sourceContacts(req.user.id, s, q, 8), 2500)).flatMap((ct) =>
            ct.emails.map<AddressSuggestion>((e) => ({ address: e.address, name: ct.displayName, source: 'contact', accountId: s.id })),
          );
      return list.map((x) => ({ ...x, label: x.label ?? s.name }));
    });
    const { results } = await settleByAccount(accs, async (a) => {
      const c = accounts.providersFor(a as AccountRecord).contacts!;
      if (c.suggest) return timeout(c.suggest(q, 8), 2500);
      const books = await timeout(c.listAddressBooks(), 2500);
      const pages = await Promise.all(books.slice(0, 3).map((b) => timeout(c.listContacts(b.id, { search: q, limit: 8 }), 2500)));
      return pages
        .flatMap((p) => p.items)
        .flatMap((ct) => ct.emails.map<AddressSuggestion>((e) => ({ address: e.address, name: ct.displayName, source: 'contact', accountId: a.id })));
    });
    // Quellen ohne Mailkonto stehen hinten: Einträge aus den eigenen Adressbüchern haben Vorrang
    const fromSources = await sourcesPending;
    const seen = new Set<string>();
    const out: AddressSuggestion[] = [];
    for (const s of [...recent, ...results.flatMap((r) => r.value), ...fromSources.results.flatMap((r) => r.value)]) {
      const key = s.address.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
      if (out.length >= 15) break;
    }
    return out;
  });

  /* ═════════════════════════════ Aufgaben ═════════════════════════════ */

  const taskSourcesFor = (userId: string) => ctx.hooks.taskSources.filter((s) => s.available(userId));
  /** Aufgaben-Provider eines Kontos oder einer Aufgabenquelle (z. B. Kuvert-eigene Aufgaben) */
  const tasksFor = (userId: string, accountId: string) => {
    const src = taskSourcesFor(userId).find((s) => s.id === accountId);
    return src ? src.provider(userId) : accounts.require(userId, accountId, 'tasks');
  };

  app.get('/api/tasks/lists', async (req) => {
    const accs = accounts.withCapability(req.user.id, 'tasks');
    const sources = taskSourcesFor(req.user.id);
    const [fromAccounts, fromSources] = await Promise.all([
      settleByAccount(accs, (a) => accounts.providersFor(a as AccountRecord).tasks!.listTaskLists()),
      settleByAccount(sources, (s) => s.provider(req.user.id).listTaskLists()),
    ]);
    const lists: TaskList[] = [
      ...fromSources.results.flatMap((r) => {
        const s = sources.find((x) => x.id === r.accountId)!;
        return r.value.map((l) => ({ ...l, accountId: s.id, sourceName: s.name, sourceColor: s.color, manageable: s.manageable }));
      }),
      ...fromAccounts.results.flatMap((r) => r.value.map((l) => ({ ...l, accountId: r.accountId }))),
    ];
    return { lists, errors: [...fromSources.errors, ...fromAccounts.errors] };
  });

  app.get<{ Querystring: { accountId: string; listId: string; showCompleted?: string } }>('/api/tasks', async (req) => {
    const tasks: Task[] = await tasksFor(req.user.id, req.query.accountId).listTasks(req.query.listId, {
      showCompleted: req.query.showCompleted === 'true',
    });
    return tasks;
  });

  app.post<AccParams>('/api/tasks/accounts/:accountId', async (req) => {
    const body = parse(z.object({ listId: z.string(), task: taskInput }), req.body);
    return tasksFor(req.user.id, req.params.accountId).createTask(body.listId, body.task);
  });

  app.patch<AccParams>('/api/tasks/accounts/:accountId', async (req) => {
    const body = parse(z.object({ listId: z.string(), taskId: z.string(), task: taskInput }), req.body);
    return tasksFor(req.user.id, req.params.accountId).updateTask(body.listId, body.taskId, body.task);
  });

  app.delete<AccParams & { Querystring: { listId: string; taskId: string } }>('/api/tasks/accounts/:accountId', async (req) => {
    await tasksFor(req.user.id, req.params.accountId).deleteTask(req.query.listId, req.query.taskId);
    return { ok: true };
  });

  /* ═════════════════════════════ Cloud-Speicher ═════════════════════════════ */

  app.get<AccParams & { Querystring: { folderId?: string; search?: string } }>('/api/storage/accounts/:accountId/items', async (req) => {
    const s = accounts.require(req.user.id, req.params.accountId, 'storage');
    if (req.query.search) {
      if (!s.search) throw new BadRequestError('Suche wird nicht unterstützt');
      return s.search(req.query.search);
    }
    return s.list(req.query.folderId || null);
  });

  app.get<AccParams & { Querystring: { itemId: string } }>('/api/storage/accounts/:accountId/download', async (req, reply) => {
    const file = await accounts.require(req.user.id, req.params.accountId, 'storage').download(req.query.itemId);
    return sendFile(reply, file);
  });

  /** Datei aus der Cloud als Mail-Anhang übernehmen → Upload-ID */
  app.post<AccParams>('/api/storage/accounts/:accountId/attach', async (req) => {
    const body = parse(z.object({ itemId: z.string() }), req.body);
    const file = await accounts.require(req.user.id, req.params.accountId, 'storage').download(body.itemId);
    return uploads.save(req.user.id, file.filename, file.contentType, file.data);
  });

  /** Freigabelink erzeugen (statt Anhang) */
  app.post<AccParams>('/api/storage/accounts/:accountId/share', async (req) => {
    const body = parse(z.object({ itemId: z.string(), expiresDays: z.number().optional(), password: z.string().optional() }), req.body);
    const s = accounts.require(req.user.id, req.params.accountId, 'storage');
    if (!s.createShareLink) throw new BadRequestError('Freigabelinks werden nicht unterstützt');
    return s.createShareLink(body.itemId, { expiresDays: body.expiresDays, password: body.password });
  });

  /** Upload (aus Composer) direkt in die Cloud hochladen – z. B. für große Dateien */
  app.post<AccParams>('/api/storage/accounts/:accountId/upload-from-upload', async (req) => {
    const body = parse(z.object({ uploadId: z.string(), folderId: z.string().nullable().optional() }), req.body);
    const u = uploads.get(req.user.id, body.uploadId);
    return accounts.require(req.user.id, req.params.accountId, 'storage').upload(body.folderId, u.filename, u.data, u.contentType);
  });

  /** Mail-Anhang in der Cloud speichern */
  app.post<AccParams>('/api/storage/accounts/:accountId/save-attachment', async (req) => {
    const body = parse(
      z.object({
        folderId: z.string().nullable().optional(),
        mail: z.object({ accountId: z.string(), folderId: z.string(), messageId: z.string(), attachmentId: z.string() }),
      }),
      req.body,
    );
    // Über die Anhang-Resolver (S/MIME: „smime:…“ entschlüsselter Nachrichten); prüft die Kontozugehörigkeit
    const file = await ctx.mail.getAttachment(req.user.id, body.mail.accountId, body.mail.folderId, body.mail.messageId, body.mail.attachmentId);
    return accounts.require(req.user.id, req.params.accountId, 'storage').upload(body.folderId, file.filename, file.data, file.contentType);
  });
}
