/**
 * Terminsuche: bewertet mögliche Zeitfenster anhand von Frei/Gebucht und Arbeitszeiten aller Teilnehmenden.
 *
 * Statt (wie Outlook) nur ein Raster pro Person zu zeigen, liefert die Suche fertige, begründete
 * Vorschläge: alle frei > nur optionale/vorläufige Konflikte > Kompromisse. Weiche Kriterien
 * (volle/halbe Stunde, Mittagszeit, Rand des Arbeitstags, direkt aufeinanderfolgende Termine,
 * frühere Tage) verschieben die Reihenfolge, schließen aber nichts aus.
 */
import { addDays, differenceInCalendarDays, startOfDay } from 'date-fns';
import type { BusyStatus } from '@kuvert/shared';
import type { AvailabilityResult } from './api';

const MIN = 60_000;

export interface Interval {
  s: number;
  e: number;
}

export interface BusyInterval extends Interval {
  status: BusyStatus;
  title?: string;
}

export interface Participant {
  /** Adresse (klein) bzw. „self“ */
  key: string;
  name: string;
  self?: boolean;
  optional?: boolean;
  /** Belegung bekannt? (externe Adressen meist nicht) */
  known: boolean;
  error?: string;
  busy: BusyInterval[];
  /** Arbeitszeiten; undefined = unbekannt */
  work?: Interval[];
}

const isHard = (b: BusyInterval) => b.status === 'busy' || b.status === 'oof';
const overlaps = (a: Interval, s: number, e: number) => a.s < e && a.e > s;

/** Arbeitszeit-Rückfall für die eigene Person: Mo–Fr 08–18 Uhr (lokal) */
function defaultWork(from: number, to: number): Interval[] {
  const out: Interval[] = [];
  for (let d = startOfDay(from); d.getTime() < to; d = addDays(d, 1)) {
    const wd = d.getDay();
    if (wd === 0 || wd === 6) continue;
    const s = new Date(d);
    s.setHours(8, 0, 0, 0);
    const e = new Date(d);
    e.setHours(18, 0, 0, 0);
    out.push({ s: s.getTime(), e: e.getTime() });
  }
  return out;
}

/** Ergebnis der Server-Abfrage → Teilnehmende (Reihenfolge: du, dann wie eingegeben) */
export function toParticipants(
  data: AvailabilityResult | undefined,
  attendees: { address: string; name?: string }[],
  optional: Set<string>,
  range: Interval,
  ignore?: Interval,
): Participant[] {
  // Den gerade bearbeiteten Termin selbst nicht als Konflikt werten
  const keep = (b: { start: string; end: string }) => !ignore || Date.parse(b.start) !== ignore.s || Date.parse(b.end) !== ignore.e;
  const toBusy = (list: { start: string; end: string; status: BusyStatus; title?: string }[]): BusyInterval[] =>
    list.filter(keep).map((b) => ({ s: Date.parse(b.start), e: Date.parse(b.end), status: b.status, title: b.title }));
  const toWork = (list?: { start: string; end: string }[]) => list?.map((w) => ({ s: Date.parse(w.start), e: Date.parse(w.end) }));
  const self: Participant = {
    key: 'self',
    name: 'Du',
    self: true,
    known: !!data,
    busy: data ? toBusy(data.self.busy) : [],
    work: toWork(data?.self.workingHours) ?? defaultWork(range.s, range.e),
  };
  const byAddr = new Map((data?.people ?? []).map((p) => [p.address.toLowerCase(), p]));
  const others = attendees.map((a): Participant => {
    const key = a.address.toLowerCase();
    const p = byAddr.get(key);
    return {
      key,
      name: a.name || a.address,
      optional: optional.has(key),
      known: p?.status === 'ok',
      error: p?.error,
      busy: p?.status === 'ok' ? toBusy(p.busy) : [],
      work: p?.status === 'ok' ? toWork(p.workingHours) : undefined,
    };
  });
  return [self, ...others];
}

export interface SlotCheck {
  /** Gebucht/abwesend (je Person der erste Konflikt) */
  hard: { p: Participant; slot: BusyInterval }[];
  /** Mit Vorbehalt / woanders tätig */
  soft: { p: Participant; slot: BusyInterval }[];
  /** Außerhalb der (bekannten) Arbeitszeit */
  outside: Participant[];
}

export function checkSlot(ps: Participant[], s: number, e: number): SlotCheck {
  const res: SlotCheck = { hard: [], soft: [], outside: [] };
  for (const p of ps) {
    if (!p.known) continue;
    const hits = p.busy.filter((b) => overlaps(b, s, e));
    const hard = hits.find(isHard);
    if (hard) res.hard.push({ p, slot: hard });
    else if (hits[0]) res.soft.push({ p, slot: hits[0] });
    if (p.work && !p.work.some((w) => w.s <= s && w.e >= e)) res.outside.push(p);
  }
  return res;
}

export type Tone = 'success' | 'warning' | 'danger' | 'neutral';

export interface Suggestion {
  start: number;
  end: number;
  score: number;
  /** Anzahl erforderlicher Personen, die nicht können */
  missing: number;
  /** Bester Vorschlag insgesamt */
  best?: boolean;
  check: SlotCheck;
  tags: { tone: Tone; text: string }[];
}

const firstName = (p: Participant) => (p.self ? 'Du' : p.name.split(/[\s@]/)[0] || p.name);

/** Ist das Fenster in der Arbeitszeit aller Erforderlichen mit bekannter Arbeitszeit? */
function inWorkingHours(ps: Participant[], s: number, e: number): boolean {
  return ps.every((p) => p.optional || !p.work || p.work.some((w) => w.s <= s && w.e >= e));
}

function localMinutes(t: number): number {
  const d = new Date(t);
  return d.getHours() * 60 + d.getMinutes();
}

function scoreSlot(ps: Participant[], s: number, e: number, from: number, workOnly: boolean): Suggestion {
  const check = checkSlot(ps, s, e);
  const missing = check.hard.filter((h) => !h.p.optional).length;
  const tags: Suggestion['tags'] = [];
  let score = 100 - missing * 100;

  for (const h of check.hard) {
    if (h.p.optional) {
      score -= 30;
      tags.push({ tone: 'neutral', text: `${firstName(h.p)} (optional) verhindert` });
    } else tags.push({ tone: 'danger', text: h.p.self ? `Du hast „${h.slot.title || 'Termin'}“` : `${firstName(h.p)} verhindert` });
  }
  for (const x of check.soft) {
    score -= 12;
    tags.push({ tone: 'warning', text: `${firstName(x.p)}: ${x.slot.status === 'tentative' ? 'mit Vorbehalt' : 'woanders tätig'}` });
  }
  if (!workOnly) {
    for (const p of check.outside) {
      score -= p.optional ? 6 : 20;
      tags.push({ tone: 'warning', text: p.self ? 'außerhalb deiner Arbeitszeit' : `außerhalb der Arbeitszeit von ${firstName(p)}` });
    }
  }

  // Volle Stunde vor halber Stunde vor Viertelstunde
  const m = localMinutes(s) % 60;
  score -= m === 0 ? 0 : m === 30 ? 3 : 8;

  // Direkt aufeinanderfolgende Termine vermeiden (Puffer), bei dir mit Hinweis
  for (const p of ps) {
    if (!p.known) continue;
    for (const b of p.busy) {
      if (!isHard(b) && b.status !== 'tentative') continue;
      const before = s - b.e;
      const after = b.s - e;
      if (before >= 0 && before < 15 * MIN) {
        score -= before === 0 ? 4 : 2;
        if (p.self && before === 0) tags.push({ tone: 'neutral', text: `direkt nach „${b.title || 'Termin'}“` });
      } else if (after >= 0 && after < 15 * MIN) {
        score -= after === 0 ? 4 : 2;
        if (p.self && after === 0) tags.push({ tone: 'neutral', text: `direkt vor „${b.title || 'Termin'}“` });
      }
    }
  }

  const sm = localMinutes(s);
  const em = sm + (e - s) / MIN;
  if (sm < 13 * 60 && em > 12 * 60) {
    score -= 8;
    tags.push({ tone: 'neutral', text: 'Mittagszeit' });
  }
  if (sm < 9 * 60) score -= 4;
  if (em > 17 * 60) score -= 4;
  // Früher ist besser – aber nur leicht
  score -= 1.5 * differenceInCalendarDays(s, from);

  if (!missing && !check.soft.length && !check.hard.length && (workOnly || !check.outside.length)) {
    tags.unshift({ tone: 'success', text: ps.length > 1 ? 'Alle frei' : 'Frei' });
  }
  return { start: s, end: e, score, missing, check, tags };
}

/**
 * Beste Zeitfenster im Bereich: bis zu `limit` Vorschläge, höchstens zwei je Tag und ohne Überschneidung.
 * Findet sich kaum etwas ohne Konflikt, kommen Kompromisse (eine erforderliche Person fehlt) dazu.
 */
export function findSlots(ps: Participant[], opts: { from: number; to: number; durationMin: number; workOnly: boolean; limit?: number }): Suggestion[] {
  const step = 15 * MIN;
  const dur = Math.max(5, opts.durationMin) * MIN;
  const earliest = Math.max(opts.from, Math.ceil(Date.now() / step) * step);
  const all: Suggestion[] = [];
  for (let s = Math.ceil(earliest / step) * step; s + dur <= opts.to; s += step) {
    const e = s + dur;
    const sm = localMinutes(s);
    if (opts.workOnly) {
      if (!inWorkingHours(ps, s, e)) continue;
    } else {
      // Ohne Arbeitszeitfilter: zumindest keine Nachtstunden vorschlagen
      const em = sm + dur / MIN;
      if (sm < 7 * 60 || em > 20 * 60) continue;
    }
    all.push(scoreSlot(ps, s, e, opts.from, opts.workOnly));
  }
  all.sort((a, b) => a.missing - b.missing || b.score - a.score || a.start - b.start);

  const limit = opts.limit ?? 6;
  const picked: Suggestion[] = [];
  const perDay = new Map<string, number>();
  const take = (cands: Suggestion[], max: number) => {
    for (const c of cands) {
      if (picked.length >= max) break;
      const day = new Date(c.start).toDateString();
      if ((perDay.get(day) ?? 0) >= 2) continue;
      if (picked.some((p) => p.start < c.end && p.end > c.start)) continue;
      picked.push(c);
      perDay.set(day, (perDay.get(day) ?? 0) + 1);
    }
  };
  take(
    all.filter((c) => c.missing === 0),
    limit,
  );
  if (picked.length < 3) take(all.filter((c) => c.missing === 1), Math.min(limit, picked.length + 3));
  // Anzeige chronologisch, der beste Vorschlag ist markiert
  if (picked[0]) picked[0] = { ...picked[0], best: true };
  return picked.sort((a, b) => a.start - b.start);
}

export type CellLevel = 'free' | 'soft' | 'busy1' | 'busyN' | 'off';

/** Zustand eines Rasterfelds der Übersicht (ohne Dauer – zeigt, wann wer kann) */
export function cellLevel(ps: Participant[], s: number, e: number, workOnly: boolean): { level: CellLevel; check: SlotCheck } {
  const check = checkSlot(ps, s, e);
  const required = check.hard.filter((h) => !h.p.optional).length;
  if (required >= 2) return { level: 'busyN', check };
  if (required === 1) return { level: 'busy1', check };
  if (workOnly && !inWorkingHours(ps, s, e)) return { level: 'off', check };
  if (check.hard.length || check.soft.length || check.outside.some((p) => !p.optional)) return { level: 'soft', check };
  return { level: 'free', check };
}

/** Tooltip-Text eines Rasterfelds bzw. Vorschlags */
export function describeCheck(check: SlotCheck): string {
  const lines: string[] = [];
  for (const h of check.hard)
    lines.push(`${h.p.self ? 'Du' : h.p.name}${h.p.optional ? ' (optional)' : ''}: ${h.slot.status === 'oof' ? 'abwesend' : 'gebucht'}${h.slot.title ? ` – ${h.slot.title}` : ''}`);
  for (const x of check.soft) lines.push(`${x.p.self ? 'Du' : x.p.name}: ${x.slot.status === 'tentative' ? 'mit Vorbehalt' : 'woanders tätig'}${x.slot.title ? ` – ${x.slot.title}` : ''}`);
  for (const p of check.outside) lines.push(`${p.self ? 'Du' : p.name}: außerhalb der Arbeitszeit`);
  return lines.length ? lines.join('\n') : 'Alle frei';
}
