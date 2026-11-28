/**
 * Darstellung von Chat-Texten (Markdown aus markdown.ts) – ohne HTML-Einschleusung,
 * alles als React-Knoten. Dazu Systemnachrichten, Vorschautexte und Zeitangaben.
 */
import { Fragment, type ReactNode } from 'react';
import { format, isSameDay, isToday, isYesterday } from 'date-fns';
import { de } from 'date-fns/locale';
import { cardsText, type ChatMessage, type ChatSystemEvent, type ChatUser } from '@kuvert/shared';
import { userName } from './api';
import { CodeBlock } from './CodeBlock';
import { parseMarkdown, type Block, type Inline, type Line } from './markdown';

/** @name, @all … hervorheben (nicht in E-Mail-Adressen) */
const MENTION_SPLIT = /((?<![\w@.])@[\w+-]+(?:\.[\w+-]+)*)/;

function withMentions(text: string, key: string): ReactNode {
  if (!text.includes('@')) return text;
  return text.split(MENTION_SPLIT).map((part, i) =>
    i % 2 ? (
      <span key={`${key}-m${i}`} className="rounded bg-black/[.07] px-0.5 font-semibold dark:bg-white/10">
        {part}
      </span>
    ) : (
      part
    ),
  );
}

function renderInline(nodes: Inline[], key: string): ReactNode[] {
  return nodes.map((n, i) => {
    const k = `${key}-${i}`;
    switch (n.t) {
      case 'text':
        return <Fragment key={k}>{withMentions(n.v, k)}</Fragment>;
      case 'code':
        return (
          <code key={k} className="rounded bg-black/10 px-1 py-px font-mono text-[0.9em] dark:bg-white/10">
            {n.v}
          </code>
        );
      case 'bold':
        return <strong key={k}>{renderInline(n.c, k)}</strong>;
      case 'italic':
        return <em key={k}>{renderInline(n.c, k)}</em>;
      case 'strike':
        return <s key={k}>{renderInline(n.c, k)}</s>;
      case 'ref':
        return <Fragment key={k}>{renderInline(n.c, k)}</Fragment>;
      case 'link':
        return (
          <a key={k} href={n.href} target="_blank" rel="noopener noreferrer" className="break-all underline decoration-current/40 underline-offset-2 hover:decoration-current">
            {renderInline(n.c, k)}
          </a>
        );
    }
  });
}

function renderLines(lines: Line[], key: string): ReactNode[] {
  return lines.map((l, i) => (
    <Fragment key={i}>
      {i > 0 && <br />}
      {renderInline(l, `${key}-${i}`)}
    </Fragment>
  ));
}

/** Tabelle (Chat und KI-Antworten); cell rendert den Inhalt einer Zelle */
export function MdTable({ b, cell }: { b: Extract<Block, { t: 'table' }>; cell(line: Line, key: string): ReactNode }) {
  const align = (i: number) => (b.align[i] ? { textAlign: b.align[i]! } : undefined);
  return (
    <span className="my-1 block max-w-full overflow-x-auto">
      <table className="border-collapse whitespace-normal text-[0.93em] leading-snug">
        <thead>
          <tr>
            {b.head.map((c, i) => (
              <th key={i} style={align(i)} className="border border-current/20 bg-current/[.06] px-2 py-1 text-left font-semibold">
                {cell(c, `h${i}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {b.rows.map((row, r) => (
            <tr key={r}>
              {row.map((c, i) => (
                <td key={i} style={align(i)} className="border border-current/20 px-2 py-1 align-top">
                  {cell(c, `${r}-${i}`)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </span>
  );
}

const HEADING_SIZE = ['1.25em', '1.15em', '1.05em', '1em', '1em', '1em'];

/** Aufgabenliste: "[ ] …" / "[x] …" am Anfang eines Listenpunkts */
function taskOf(item: Line[]): { done: boolean; item: Line[] } | null {
  const first = item[0]?.[0];
  const m = first?.t === 'text' ? /^\[([ xX])\]\s+/.exec(first.v) : null;
  if (!m || first?.t !== 'text') return null;
  return { done: m[1] !== ' ', item: [[{ t: 'text', v: first.v.slice(m[0].length) }, ...item[0]!.slice(1)], ...item.slice(1)] };
}

function renderItem(item: Line[], key: string): ReactNode {
  const task = taskOf(item);
  if (!task) return <li key={key}>{renderLines(item, key)}</li>;
  return (
    <li key={key} className="list-none">
      <span className="-ml-5 mr-1 inline-block w-4 text-center" aria-label={task.done ? 'erledigt' : 'offen'}>
        {task.done ? '☑' : '☐'}
      </span>
      <span className={task.done ? 'opacity-70' : undefined}>{renderLines(task.item, key)}</span>
    </li>
  );
}

/** Leere Zeilen am Rand eines Absatzes neben Blöcken (Tabelle, Liste …) weglassen, die haben eigenen Abstand */
function trimLines(lines: Line[], start: boolean, end: boolean): Line[] {
  const empty = (l: Line | undefined) => !!l && l.every((n) => n.t === 'text' && !n.v.trim());
  let a = 0;
  let z = lines.length;
  while (start && a < z && empty(lines[a])) a++;
  while (end && z > a && empty(lines[z - 1])) z--;
  return lines.slice(a, z);
}

/** Text einer Nachricht als React-Knoten (kein HTML, daher sicher) */
export function renderBody(body: string): ReactNode {
  const blocks = parseMarkdown(body);
  return blocks.map((b, i) => {
    const key = String(i);
    switch (b.t) {
      case 'p':
        // inline, damit die Uhrzeit (float) in die letzte Textzeile passt
        return <Fragment key={key}>{renderLines(trimLines(b.lines, i > 0, i < blocks.length - 1), key)}</Fragment>;
      case 'code':
        return <CodeBlock key={key} code={b.v} lang={b.lang} />;
      case 'quote':
        return (
          <span key={key} className="my-0.5 block border-l-2 border-current/40 pl-2 opacity-80">
            {renderLines(b.lines, key)}
          </span>
        );
      case 'ul':
        return (
          <ul key={key} className="my-0.5 list-disc pl-5">
            {b.items.map((item, j) => renderItem(item, `${key}-${j}`))}
          </ul>
        );
      case 'ol':
        return (
          <ol key={key} start={b.start} className="my-0.5 list-decimal pl-6">
            {b.items.map((item, j) => renderItem(item, `${key}-${j}`))}
          </ol>
        );
      case 'h':
        return (
          <span key={key} role="heading" aria-level={b.level} className="mb-0.5 mt-1.5 block font-semibold leading-snug first:mt-0" style={{ fontSize: HEADING_SIZE[b.level - 1] }}>
            {renderInline(b.line, key)}
          </span>
        );
      case 'hr':
        return <span key={key} role="separator" className="my-2 block h-px bg-current opacity-25" />;
      case 'table':
        return <MdTable key={key} b={b} cell={(c, k) => renderInline(c, `${key}-${k}`)} />;
    }
  });
}

/** Nur Emojis (1–3) → große Darstellung */
export function isEmojiOnly(body: string): boolean {
  const s = body.trim();
  if (!s || s.length > 24) return false;
  const stripped = s.replace(/\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|‍|️|\s/gu, '');
  if (stripped.length) return false;
  const count = [...new Intl.Segmenter('de', { granularity: 'grapheme' }).segment(s)].filter((g) => g.segment.trim()).length;
  return count >= 1 && count <= 3;
}

/** Text einer Nachricht; formatierte Bot-Meldungen ohne eigenen Text liefern den Text ihrer Karten */
export function bodyOf(m: Pick<ChatMessage, 'body' | 'cards'>): string {
  return m.body.trim() ? m.body : cardsText(m.cards);
}

/** Einzeilige Vorschau (Liste, Antwortzitat, Benachrichtigung) */
export function previewOf(body: string, attachments = 0): string {
  const text = body
    .replace(/```[\s\S]*?```/g, '[Code]')
    // Tabellen: Trennzeilen und Trennlinien weg, Zellen mit · trennen
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|?)+\s*$/gm, '')
    .replace(/^\s*[*_](?:\s*[*_]){2,}\s*$/gm, '')
    .replace(/^\s*\|(.*?)\|?\s*$/gm, (_, inner: string) => inner.split('|').map((c) => c.trim()).join(' · '))
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^\s{0,3}(?:[-*•]|\d{1,9}[.)])\s+/gm, '')
    .replace(/!?\[([^\]\n]+)\]\([^\s)]+\)/g, '$1')
    .replace(/\\([`*_[\]|~#>])/g, '$1')
    .replace(/(\*\*|~~|`)/g, '')
    // _kursiv_ / *kursiv* → kursiv (Unterstriche in Wörtern wie snake_case bleiben)
    .replace(/(^|[^\w*])[_*](?=\S)([^_*\n]*?\S)[_*](?![\w*])/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
  if (text) return text;
  if (attachments === 1) return '📎 Datei';
  if (attachments > 1) return `📎 ${attachments} Dateien`;
  return '';
}

/* ───────────────────────────── Systemnachrichten ───────────────────────────── */

export function parseSystem(body: string): ChatSystemEvent | null {
  try {
    return JSON.parse(body) as ChatSystemEvent;
  } catch {
    return null;
  }
}

export function systemText(body: string, users: Map<string, ChatUser>, me: string | undefined): string {
  const e = parseSystem(body);
  if (!e) return body;
  // Fertiger Text aus Mattermost/Talk
  if (e.action === 'text') return e.text ?? '';
  const actor = userName(e.actorId, users, me);
  const self = e.actorId === me;
  const names = (e.userIds ?? []).map((id) => (id === me ? 'dich' : userName(id, users, me))).join(', ');
  switch (e.action) {
    case 'created':
      return `${actor} ${self ? 'hast' : 'hat'} die Gruppe „${e.name ?? ''}“ erstellt`;
    case 'added':
      return `${actor} ${self ? 'hast' : 'hat'} ${names} hinzugefügt`;
    case 'removed':
      return `${actor} ${self ? 'hast' : 'hat'} ${names} entfernt`;
    case 'joined':
      return `${actor} ${self ? 'bist' : 'ist'} über eine Einladung von ${(e.userIds ?? []).map((id) => (id === me ? 'dir' : userName(id, users, me))).join(', ')} beigetreten`;
    case 'left':
      return `${actor} ${self ? 'hast' : 'hat'} die Gruppe verlassen`;
    case 'renamed':
      return `${actor} ${self ? 'hast' : 'hat'} die Gruppe in „${e.name ?? ''}“ umbenannt`;
    case 'call':
      if (!e.call?.endedAt) return '📞 Anruf läuft';
      if (e.call.participantIds.length > 1) return '📞 Anruf';
      return self ? '📞 Nicht angenommen' : '📞 Verpasster Anruf';
    default:
      return '';
  }
}

/* ───────────────────────────── Zeit ───────────────────────────── */

export function dayLabel(iso: string): string {
  const d = new Date(iso);
  if (isToday(d)) return 'Heute';
  if (isYesterday(d)) return 'Gestern';
  return format(d, d.getFullYear() === new Date().getFullYear() ? 'EEEE, d. MMMM' : 'EEEE, d. MMMM yyyy', { locale: de });
}

export const timeOf = (iso: string) => format(new Date(iso), 'HH:mm', { locale: de });

export const sameDay = (a: string, b: string) => isSameDay(new Date(a), new Date(b));
