/**
 * Terminsuche im Termin-Dialog.
 *
 * Oben stehen fertige, begründete Vorschläge (ein Klick übernimmt die Zeit). Darunter eine kompakte
 * Verfügbarkeitskarte: eine Zeile je Tag statt einer Zeile je Person – die Farbe zeigt direkt, ob
 * alle können, der Tooltip, wer wann nicht kann. Beim Überfahren wird die gewünschte Dauer angezeigt.
 */
import { useMemo, useState, type ReactNode } from 'react';
import { addDays, format, isBefore, startOfDay } from 'date-fns';
import { de } from 'date-fns/locale';
import { AlertTriangle, ChevronLeft, ChevronRight, HelpCircle, Sparkles, Star } from 'lucide-react';
import type { EmailAddress } from '@kuvert/shared';
import { AddressInput } from '@/components/AddressInput';
import { Badge, Checkbox, IconButton, Select, Spinner } from '@/components/ui';
import { errorMessage } from '@/lib/api';
import { cn } from '@/lib/utils';
import { useAvailability, type CalendarRef } from './api';
import { cellLevel, checkSlot, describeCheck, findSlots, toParticipants, type CellLevel, type Interval, type Participant } from './scheduling';

const MIN = 60_000;
const CELL_MIN = 30;
const DURATIONS = [15, 30, 45, 60, 90, 120, 180, 240];
const SPANS = [
  { value: 7, label: '1 Woche' },
  { value: 14, label: '2 Wochen' },
  { value: 21, label: '3 Wochen' },
];

const LEVEL_CLASS: Record<CellLevel, string> = {
  free: 'bg-success/55 hover:bg-success/75',
  soft: 'bg-warning/40 hover:bg-warning/60',
  busy1: 'bg-danger/35 hover:bg-danger/50',
  busyN: 'bg-danger/70 hover:bg-danger/85',
  off: 'bg-surface-2 hover:bg-hover',
};

const LEGEND: { level: CellLevel; label: string }[] = [
  { level: 'free', label: 'alle frei' },
  { level: 'soft', label: 'Vorbehalt / optional / Randzeit' },
  { level: 'busy1', label: 'eine Person verhindert' },
  { level: 'busyN', label: 'mehrere verhindert' },
  { level: 'off', label: 'außerhalb der Arbeitszeit' },
];

const durationLabel = (m: number) => (m < 60 ? `${m} Min.` : m % 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')} Std.` : `${m / 60} Std.`);

export function FindTime({
  attendees,
  onAttendeesChange,
  optional,
  onToggleOptional,
  durationMin,
  onDurationChange,
  selection,
  ignore,
  calendars,
  onPick,
}: {
  attendees: EmailAddress[];
  onAttendeesChange: (v: EmailAddress[]) => void;
  /** Adressen (klein), die nur optional teilnehmen */
  optional: Set<string>;
  onToggleOptional: (address: string) => void;
  durationMin: number;
  onDurationChange: (min: number) => void;
  /** Aktuell gewählte Zeit im Termin-Dialog */
  selection: Interval | null;
  /** Ursprüngliche Zeit des bearbeiteten Termins (nicht als Konflikt werten) */
  ignore?: Interval;
  /** Eigene Kalender, deren Termine als belegt gelten */
  calendars: CalendarRef[];
  onPick: (start: Date, end: Date) => void;
}) {
  const [from, setFrom] = useState(() => startOfDay(selection && selection.s > Date.now() ? new Date(selection.s) : new Date()));
  const [span, setSpan] = useState(14);
  const [workOnly, setWorkOnly] = useState(true);
  const [hover, setHover] = useState<number | null>(null);
  const fromMs = from.getTime();
  const toMs = addDays(from, span).getTime();

  const addrs = attendees.map((a) => a.address);
  const req = useMemo(
    () => ({ start: new Date(fromMs).toISOString(), end: new Date(toMs).toISOString(), attendees: addrs, calendars }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fromMs, toMs, addrs.join(','), calendars],
  );
  const { data, isFetching, error } = useAvailability(req);

  const participants = useMemo(
    () => toParticipants(data, attendees, optional, { s: fromMs, e: toMs }, ignore),
    [data, attendees, optional, fromMs, toMs, ignore],
  );
  const suggestions = useMemo(
    () => findSlots(participants, { from: fromMs, to: toMs, durationMin, workOnly }),
    [participants, fromMs, toMs, durationMin, workOnly],
  );
  const unknown = participants.filter((p) => !p.self && !p.known && data);
  const self = participants[0]!;

  /* ───── Raster: Tage × Halbstunden ───── */
  const { days, hours } = useMemo(() => {
    const required = participants.filter((p) => !p.optional && p.work);
    let minH = workOnly ? 24 : 7;
    let maxH = workOnly ? 0 : 20;
    if (workOnly) {
      for (const p of required)
        for (const w of p.work!) {
          if (w.e <= fromMs || w.s >= toMs) continue;
          const s = new Date(w.s);
          const e = new Date(w.e);
          minH = Math.min(minH, s.getHours());
          maxH = Math.max(maxH, e.getHours() + (e.getMinutes() ? 1 : 0) || 24);
        }
      if (minH >= maxH) [minH, maxH] = [8, 18];
      minH = Math.max(6, minH);
      maxH = Math.min(22, maxH);
    }
    const list: Date[] = [];
    for (let i = 0; i < span; i++) {
      const d = addDays(from, i);
      const ds = d.getTime();
      const de2 = addDays(d, 1).getTime();
      // Nur Arbeitszeiten: Tage ohne eigene Arbeitszeit (Wochenende) weglassen
      if (workOnly && self.work && !self.work.some((w) => w.s < de2 && w.e > ds)) continue;
      list.push(d);
    }
    return { days: list, hours: { min: minH, max: maxH } };
  }, [participants, workOnly, from, fromMs, toMs, span, self]);

  const cells = (hours.max - hours.min) * (60 / CELL_MIN);
  const now = Date.now();
  const selStart = selection?.s ?? null;
  const selEnd = selection?.e ?? null;
  const hoverEnd = hover !== null ? hover + durationMin * MIN : null;

  const pickAt = (start: number) => onPick(new Date(start), new Date(start + durationMin * MIN));

  return (
    <div className="space-y-4">
      {/* Teilnehmende */}
      <div className="space-y-2">
        <div className="rounded-md border border-border bg-surface">
          <AddressInput autoFocus={attendees.length === 0} value={attendees} onChange={onAttendeesChange} placeholder="Personen hinzufügen …" />
        </div>
        <div className="flex flex-wrap gap-1.5">
          {participants.map((p) => (
            <ParticipantChip key={p.key} p={p} loading={isFetching && !p.self && !p.known} onToggle={p.self ? undefined : () => onToggleOptional(p.key)} />
          ))}
        </div>
      </div>

      {/* Einstellungen */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="w-32 shrink-0">
          <Select value={String(durationMin)} onChange={(e) => onDurationChange(Number(e.target.value))} title="Dauer">
            {[...new Set([...DURATIONS, durationMin])]
              .sort((a, b) => a - b)
              .map((m) => (
                <option key={m} value={m}>
                  {durationLabel(m)}
                </option>
              ))}
          </Select>
        </div>
        <div className="flex items-center gap-0.5">
          <IconButton
            label="Früher"
            size="icon-sm"
            disabled={!isBefore(startOfDay(new Date()), from)}
            onClick={() => {
              const prev = addDays(from, -span);
              setFrom(isBefore(prev, startOfDay(new Date())) ? startOfDay(new Date()) : prev);
            }}
          >
            <ChevronLeft className="h-4 w-4" />
          </IconButton>
          <span className="min-w-[9.5rem] text-center text-sm font-medium tabular-nums">
            {format(from, 'd. MMM', { locale: de })} – {format(addDays(from, span - 1), 'd. MMM', { locale: de })}
          </span>
          <IconButton label="Später" size="icon-sm" onClick={() => setFrom(addDays(from, span))}>
            <ChevronRight className="h-4 w-4" />
          </IconButton>
        </div>
        <div className="w-32 shrink-0">
          <Select value={String(span)} onChange={(e) => setSpan(Number(e.target.value))} title="Suchzeitraum">
            {SPANS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </Select>
        </div>
        <Checkbox checked={workOnly} onChange={setWorkOnly} label="Nur Arbeitszeiten" />
        {isFetching && <Spinner className="h-4 w-4" />}
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-md bg-danger/10 px-3 py-2 text-xs text-danger">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> Verfügbarkeit konnte nicht geladen werden: {errorMessage(error)}
        </div>
      )}
      {unknown.length > 0 && (
        <div className="flex items-start gap-2 rounded-md bg-surface-2 px-3 py-2 text-xs text-muted">
          <HelpCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            Für {unknown.map((p) => p.name).join(', ')} liegen keine Frei/Gebucht-Daten vor (z. B. externe Adresse) – {unknown.length === 1 ? 'wird' : 'werden'}{' '}
            bei der Suche nicht berücksichtigt.
          </span>
        </div>
      )}

      {/* Vorschläge */}
      <div>
        <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted">
          <Sparkles className="h-3.5 w-3.5" /> Vorschläge
        </div>
        {!data && isFetching ? (
          <div className="flex justify-center p-4">
            <Spinner />
          </div>
        ) : suggestions.length === 0 ? (
          <div className="rounded-md border border-dashed border-border px-3 py-4 text-center text-sm text-muted">
            Kein passendes Zeitfenster in diesem Zeitraum. Später suchen, die Dauer verkürzen{workOnly ? ' oder „Nur Arbeitszeiten“ abschalten' : ''}.
          </div>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {suggestions.map((sg) => {
              const active = selStart === sg.start && selEnd === sg.end;
              return (
                <button
                  key={sg.start}
                  type="button"
                  onClick={() => onPick(new Date(sg.start), new Date(sg.end))}
                  title={describeCheck(sg.check)}
                  className={cn(
                    'flex flex-col items-start gap-1 rounded-lg border px-3 py-2 text-left transition-colors',
                    active ? 'border-primary bg-primary-soft ring-1 ring-primary' : 'border-border bg-surface hover:border-border-strong hover:bg-hover',
                    sg.missing > 0 && !active && 'border-dashed',
                  )}
                >
                  <div className="flex w-full items-baseline justify-between gap-2">
                    <span className="text-sm font-semibold">{format(sg.start, 'EEE, d. MMM', { locale: de })}</span>
                    <span className="text-sm tabular-nums">
                      {format(sg.start, 'HH:mm')}–{format(sg.end, 'HH:mm')}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {sg.best && (
                      <Badge tone="primary">
                        <Star className="h-3 w-3" /> Empfehlung
                      </Badge>
                    )}
                    {sg.tags.slice(0, 3).map((t, i) => (
                      <Badge key={i} tone={t.tone}>
                        {t.text}
                      </Badge>
                    ))}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Verfügbarkeitskarte */}
      {days.length > 0 && cells > 0 && (
        <div>
          <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Übersicht</div>
          <div className="overflow-x-auto">
            <div
              className="grid min-w-[560px] gap-y-[3px] text-[11px]"
              style={{ gridTemplateColumns: `4.5rem repeat(${cells}, minmax(0, 1fr))` }}
              onMouseLeave={() => setHover(null)}
            >
              <div />
              {Array.from({ length: cells }, (_, i) => (
                <div key={i} className="h-4 text-muted tabular-nums">
                  {i % 2 === 0 ? hours.min + i / 2 : ''}
                </div>
              ))}
              {days.map((d) => (
                <DayRow
                  key={d.getTime()}
                  day={d}
                  minHour={hours.min}
                  cells={cells}
                  participants={participants}
                  workOnly={workOnly}
                  now={now}
                  selection={selStart !== null && selEnd !== null ? { s: selStart, e: selEnd } : null}
                  hover={hover !== null && hoverEnd !== null ? { s: hover, e: hoverEnd } : null}
                  onHover={setHover}
                  onPick={pickAt}
                />
              ))}
            </div>
          </div>
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted">
            {LEGEND.map((l) => (
              <span key={l.level} className="inline-flex items-center gap-1">
                <span className={cn('inline-block h-2.5 w-3.5 rounded-sm', LEVEL_CLASS[l.level])} /> {l.label}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function DayRow({
  day,
  minHour,
  cells,
  participants,
  workOnly,
  now,
  selection,
  hover,
  onHover,
  onPick,
}: {
  day: Date;
  minHour: number;
  cells: number;
  participants: Participant[];
  workOnly: boolean;
  now: number;
  selection: Interval | null;
  hover: Interval | null;
  onHover: (t: number | null) => void;
  onPick: (t: number) => void;
}) {
  const base = new Date(day);
  base.setHours(minHour, 0, 0, 0);
  return (
    <>
      <div className="flex items-center pr-2 text-xs text-muted">{format(day, 'EEE d.M.', { locale: de })}</div>
      {Array.from({ length: cells }, (_, i) => {
        const s = base.getTime() + i * CELL_MIN * MIN;
        const e = s + CELL_MIN * MIN;
        const past = e <= now;
        const { level, check } = cellLevel(participants, s, e, workOnly);
        const inSel = !!selection && s < selection.e && e > selection.s;
        const inHover = !!hover && s < hover.e && e > hover.s;
        return (
          <button
            key={i}
            type="button"
            disabled={past}
            title={`${format(s, 'HH:mm')}–${format(e, 'HH:mm')}\n${describeCheck(check)}`}
            onMouseEnter={() => onHover(past ? null : s)}
            onClick={() => onPick(s)}
            className={cn(
              'h-6 border-l border-surface first:border-l-0 transition-colors',
              i % 2 === 0 && 'border-l-2',
              LEVEL_CLASS[level],
              past && 'cursor-not-allowed opacity-30',
              inHover && 'outline outline-2 -outline-offset-2 outline-fg/40',
              inSel && 'outline outline-2 -outline-offset-2 outline-primary',
            )}
          />
        );
      })}
    </>
  );
}

function ParticipantChip({ p, loading, onToggle }: { p: Participant; loading?: boolean; onToggle?: () => void }) {
  const status = p.known ? 'Frei/Gebucht bekannt' : loading ? 'wird geladen …' : `Keine Frei/Gebucht-Daten${p.error ? ` (${p.error})` : ''}`;
  return (
    <button
      type="button"
      disabled={!onToggle}
      onClick={onToggle}
      title={`${p.name} – ${status}${onToggle ? `\nKlicken: ${p.optional ? 'erforderlich' : 'optional'} machen` : ''}`}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors',
        p.optional ? 'border-dashed border-border text-muted' : 'border-border bg-surface-2',
        onToggle ? 'hover:border-border-strong' : 'cursor-default',
      )}
    >
      <span
        className={cn('inline-block h-2 w-2 rounded-full', p.known ? 'bg-success' : loading ? 'animate-pulse bg-muted' : 'bg-muted/50')}
        aria-hidden
      />
      <span className="max-w-[14rem] truncate">{p.self ? 'Du' : p.name}</span>
      {p.optional && <span className="text-[10px]">optional</span>}
      {!p.known && !loading && !p.self && <HelpCircle className="h-3 w-3" />}
    </button>
  );
}

/**
 * Kurzer Hinweis unter den Teilnehmenden im Termin-Dialog: Können zur gewählten Zeit alle?
 * Prüft nur den Tag des Termins (eine kleine Abfrage), die volle Suche öffnet „Zeit finden“.
 */
export function AvailabilityHint({
  attendees,
  optional,
  selection,
  ignore,
  calendars,
  onFind,
}: {
  attendees: EmailAddress[];
  optional: Set<string>;
  selection: Interval;
  ignore?: Interval;
  calendars: CalendarRef[];
  onFind: () => void;
}) {
  const dayStart = startOfDay(selection.s).getTime();
  const dayEnd = Math.max(addDays(dayStart, 1).getTime(), selection.e);
  const addrs = attendees.map((a) => a.address);
  const req = useMemo(
    () => ({ start: new Date(dayStart).toISOString(), end: new Date(dayEnd).toISOString(), attendees: addrs, calendars }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dayStart, dayEnd, addrs.join(','), calendars],
  );
  const { data, isFetching, isPlaceholderData } = useAvailability(req);
  const ps = useMemo(() => toParticipants(data, attendees, optional, { s: dayStart, e: dayEnd }, ignore), [data, attendees, optional, dayStart, dayEnd, ignore]);

  let content: ReactNode;
  if (!data || isPlaceholderData) {
    content = isFetching ? (
      <span className="inline-flex items-center gap-1.5 text-muted">
        <Spinner className="h-3.5 w-3.5" /> Verfügbarkeit wird geprüft …
      </span>
    ) : null;
  } else {
    const check = checkSlot(ps, selection.s, selection.e);
    const unknown = ps.filter((p) => !p.self && !p.known);
    const issues = [
      ...check.hard.map((h) => ({
        tone: h.p.optional ? ('neutral' as const) : ('danger' as const),
        text: h.p.self ? `Du hast „${h.slot.title || 'einen Termin'}“` : `${h.p.name}${h.p.optional ? ' (optional)' : ''} ${h.slot.status === 'oof' ? 'abwesend' : 'gebucht'}`,
      })),
      ...check.soft.map((x) => ({ tone: 'warning' as const, text: `${x.p.self ? 'Du' : x.p.name}: ${x.slot.status === 'tentative' ? 'mit Vorbehalt' : 'woanders tätig'}` })),
      ...check.outside.filter((p) => !p.self).map((p) => ({ tone: 'warning' as const, text: `außerhalb der Arbeitszeit von ${p.name}` })),
    ];
    content = (
      <span className="flex flex-wrap items-center gap-1">
        {issues.length === 0 ? (
          <Badge tone="success">{attendees.length ? (unknown.length ? 'Alle mit bekannter Verfügbarkeit frei' : 'Alle verfügbar') : 'Du bist frei'}</Badge>
        ) : (
          issues.map((i, n) => (
            <Badge key={n} tone={i.tone}>
              {i.text}
            </Badge>
          ))
        )}
        {unknown.length > 0 && (
          <span className="text-muted" title={unknown.map((p) => p.name).join(', ')}>
            · {unknown.length} ohne Daten
          </span>
        )}
      </span>
    );
  }
  return (
    <div className="flex items-start justify-between gap-2 text-xs">
      <div className="min-w-0 flex-1 pt-1">{content}</div>
      <button type="button" onClick={onFind} className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 font-medium text-primary hover:bg-primary-soft">
        <Sparkles className="h-3.5 w-3.5" /> Zeit finden
      </button>
    </div>
  );
}
