/**
 * Hilfen für Frei/Gebucht und Terminsuche (anbieterunabhängig).
 */
import { normalizeTzid, zonedToUtc } from '../modules/dav/time.js';

const DAY = 86_400_000;

export const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;

/** Zeitraum in Stücke von höchstens maxDays Tagen teilen (Anbieter begrenzen Frei/Gebucht-Abfragen) */
export function splitRange(range: { start: string; end: string }, maxDays: number): { start: string; end: string }[] {
  const out: { start: string; end: string }[] = [];
  let s = new Date(range.start).getTime();
  const e = new Date(range.end).getTime();
  while (s < e) {
    const next = Math.min(s + maxDays * DAY, e);
    out.push({ start: new Date(s).toISOString(), end: new Date(next).toISOString() });
    s = next;
  }
  return out;
}

/** "08:00:00.0000000" / "8:30" → [Stunde, Minute] */
function hm(v: string | undefined): [number, number] | null {
  const m = v?.match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  return h <= 24 && mi < 60 ? [h, mi] : null;
}

/**
 * Wöchentliche Arbeitszeiten (Wochentage + Uhrzeiten in einer Zone) → konkrete UTC-Zeiträume im Bereich.
 * Unbekannte Zonen (z. B. Outlooks „Customized Time Zone“) fallen auf `fallbackTz` zurück.
 */
export function expandWorkingHours(
  wh: { days: number[]; start?: string; end?: string; timeZone?: string },
  range: { start: string; end: string },
  fallbackTz: string,
): { start: string; end: string }[] {
  const from = hm(wh.start);
  const to = hm(wh.end);
  if (!from || !to || !wh.days.length) return [];
  const tz = normalizeTzid(wh.timeZone) ?? normalizeTzid(fallbackTz) ?? 'UTC';
  const rs = new Date(range.start).getTime();
  const re = new Date(range.end).getTime();
  const out: { start: string; end: string }[] = [];
  // Kalendertage großzügig abdecken (Zonenversatz), höchstens ~100 Tage
  const first = new Date(rs - DAY);
  for (let i = 0; i < 102; i++) {
    const d = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), first.getUTCDate() + i));
    if (d.getTime() > re + DAY) break;
    if (!wh.days.includes(d.getUTCDay())) continue;
    const y = d.getUTCFullYear();
    const mo = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    const s = zonedToUtc(y, mo, day, from[0], from[1], 0, tz).getTime();
    let e = zonedToUtc(y, mo, day, to[0], to[1], 0, tz).getTime();
    if (e <= s) e += DAY; // über Mitternacht
    const cs = Math.max(s, rs);
    const ce = Math.min(e, re);
    if (ce > cs) out.push({ start: new Date(cs).toISOString(), end: new Date(ce).toISOString() });
  }
  return out;
}
