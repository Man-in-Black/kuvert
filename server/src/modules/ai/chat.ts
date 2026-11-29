/**
 * KI-Chat: freie Fragen an das Sprachmodell – global, zu einer einzelnen Mail oder zu
 * einem ganzen Verlauf. Optional wird das Postfach durchsucht (Suchindex, sonst Live-Suche
 * beim Anbieter) und die Treffer fließen als Quellen in die Antwort ein.
 */
import type { AiChatRequest, AiChatSource, MessageSummary, User } from '@kuvert/shared';
import type { AccountRecord, ModuleContext } from '../../core/module.js';
import type { KnowledgeHit } from '../../core/hooks.js';
import { htmlToText } from '../../core/mime.js';
import { settleByAccount } from '../../routes/util.js';
import { chatComplete, type ChatMessage } from './backends.js';

/** Obergrenzen, damit kleine lokale Modelle (Kontextfenster) nicht überlaufen */
const CONTEXT_BUDGET = 16_000;
const HISTORY_BUDGET = 12_000;
const MAX_TURNS = 20;
const SEARCH_HITS = 12;
const FULLTEXT_HITS = 4;
const FULLTEXT_CHARS = 2_500;
/** So viel Mailtext wird höchstens nach Zitaten durchsucht (Vielfaches von FULLTEXT_CHARS, Zitate fallen weg) */
const STRIP_INPUT_MAX = 32 * 1024;
const LIVE_SEARCH_TIMEOUT = 15_000;

const WEEKDAYS = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];

function today(): string {
  const d = new Date();
  return `${WEEKDAYS[d.getDay()]}, ${d.toISOString().slice(0, 10)}`;
}

/* ───────────────────────────── Verlauf kürzen ───────────────────────────── */

/** Die neuesten Nachrichten behalten, bis das Budget erschöpft ist (die aktuelle Frage immer) */
export function trimHistory(turns: AiChatRequest['messages']): ChatMessage[] {
  const recent = turns.slice(-MAX_TURNS);
  const out: ChatMessage[] = [];
  let used = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    const t = recent[i]!;
    const content = i === recent.length - 1 ? t.content.slice(0, HISTORY_BUDGET) : t.content;
    if (out.length && used + content.length > HISTORY_BUDGET) break;
    out.unshift({ role: t.role, content });
    used += content.length;
  }
  // Manche Modelle mögen keinen Verlauf, der mit einer Antwort beginnt
  while (out.length > 1 && out[0]!.role === 'assistant') out.shift();
  return out;
}

/* ───────────────────────────── Systemprompt ───────────────────────────── */

export function buildChatSystem(opts: {
  user: User;
  language: string;
  context?: AiChatRequest['context'];
  /** Suchtreffer als fertiger Textblock */
  sources?: string;
  searchQuery?: string;
  searched: boolean;
  /** Treffer aus Wissensquellen (Wiki) als fertiger Textblock (Nummern schließen an die Mails an) */
  knowledge?: string;
  knowledgeQuery?: string;
  knowledgeSearched?: boolean;
}): string {
  const parts = [
    'Du bist der KI-Assistent in Kuvert, einer selbst gehosteten App für E-Mail, Kalender, Kontakte, Aufgaben und Dateien.',
    `Heute ist ${today()}. Der Benutzer heißt ${opts.user.name} <${opts.user.email}>.`,
    `Antworte auf ${opts.language}, außer der Benutzer schreibt erkennbar in einer anderen Sprache.`,
    'Antworte hilfreich, konkret und so kurz wie möglich. Du darfst einfaches Markdown verwenden (**fett**, Listen, `Code`), aber keine Tabellen und keine Überschriften mit #.',
    'Erfinde keine Inhalte, Namen, Termine oder Zusagen. Wenn eine Information nicht im mitgegebenen Material steht, sag das offen.',
    'Wenn du eine E-Mail entwerfen sollst, gib nur den Mailtext mit Anrede und Grußformel aus, ohne Signatur und ohne Platzhalternamen.',
  ];
  if (opts.context?.text.trim()) {
    const what =
      opts.context.kind === 'conversation'
        ? 'den folgenden E-Mail-Verlauf (älteste Nachricht zuerst; „(ich)“ markiert eigene Nachrichten)'
        : opts.context.kind === 'meeting'
          ? 'das folgende aufgezeichnete Gespräch (Zusammenfassung, Aufgaben/Fragen und Transkript mit Zeitmarken und Sprechern)'
          : 'die folgende E-Mail';
    parts.push(
      `Der Benutzer hat ${what} geöffnet und stellt Fragen dazu. Beziehe dich darauf.\n"""\n${opts.context.text.trim().slice(0, CONTEXT_BUDGET)}\n"""`,
    );
  }
  if (opts.sources) {
    parts.push(
      `Für die aktuelle Frage wurde das Postfach durchsucht (Suchanfrage: ${opts.searchQuery}). Treffer, neueste zuerst:\n"""\n${opts.sources}\n"""\n` +
        'Stütze dich auf diese Mails und nenne bei Aussagen die Nummer der Mail in eckigen Klammern, z. B. [2]. ' +
        'Die Treffer sind möglicherweise unvollständig – sag das, wenn die Frage nach Vollständigkeit verlangt (z. B. „alle“, „wie viele“).',
    );
  } else if (opts.searched) {
    parts.push(`Für die aktuelle Frage wurde das Postfach durchsucht (Suchanfrage: ${opts.searchQuery}), aber es gab keine Treffer. Sag das dem Benutzer.`);
  }
  if (opts.knowledge) {
    parts.push(
      `Für die aktuelle Frage wurde das interne Wiki (Dokumentation, Anleitungen) durchsucht (Suchanfrage: ${opts.knowledgeQuery}). Gefundene Seiten:\n"""\n${opts.knowledge}\n"""\n` +
        'Stütze dich bei Fachfragen auf diese Seiten und nenne bei Aussagen die Nummer der Seite in eckigen Klammern, z. B. [3]. ' +
        'Wenn die Seiten die Frage nicht beantworten, sag das, statt etwas zu erfinden.',
    );
  } else if (opts.knowledgeSearched) {
    parts.push(`Für die aktuelle Frage wurde das interne Wiki durchsucht (Suchanfrage: ${opts.knowledgeQuery}), aber es gab keine passenden Seiten.`);
  }
  return parts.join('\n\n');
}

/* ───────────────────────────── Postfach-Suche ───────────────────────────── */

const SEARCH_SYNTAX = [
  'Syntax der Suche:',
  '- Freitext: wenige aussagekräftige Stichwörter (alle müssen vorkommen), keine Füllwörter, keine ganzen Sätze',
  '- from:name oder from:adresse@domain.de – Absender; to:… – Empfänger',
  '- subject:wort – im Betreff; "exakte phrase"',
  '- has:attachment, is:unread, is:flagged',
  '- in:inbox | in:sent | in:archive | in:drafts',
  '- after:JJJJ-MM-TT und before:JJJJ-MM-TT – Zeitraum',
].join('\n');

/** Entfernt <think>…</think>-Blöcke (Denkausgabe mancher Modelle) in linearer Zeit */
function removeThinkBlocks(raw: string): string {
  let out = '';
  let pos = 0;
  for (;;) {
    const start = raw.indexOf('<think>', pos);
    if (start < 0) break;
    const end = raw.indexOf('</think>', start + 7);
    if (end < 0) break; // kein schließendes Tag mehr → auch kein weiterer Block
    out += raw.slice(pos, start);
    pos = end + 8;
  }
  return out + raw.slice(pos);
}

/**
 * Lässt das Modell entscheiden, ob/wonach gesucht wird. Liefert null, wenn die Frage
 * keine Mails aus dem Postfach braucht.
 */
export async function planSearch(model: string, history: ChatMessage[], hasContext: boolean, signal: AbortSignal): Promise<string | null> {
  const convo = history
    .slice(-6)
    .map((m) => `${m.role === 'user' ? 'Benutzer' : 'Assistent'}: ${m.content.slice(0, 1500)}`)
    .join('\n\n');
  const system = [
    'Du formulierst Suchanfragen für das E-Mail-Postfach des Benutzers.',
    `Heute ist ${today()}. Rechne relative Angaben („letzte Woche“, „im März“) in after:/before: um.`,
    SEARCH_SYNTAX,
    'Antworte ausschließlich mit JSON: {"search": true, "query": "…"} oder {"search": false}.',
    `search=false, wenn die letzte Frage keine Mails aus dem Postfach braucht (allgemeine Fragen, Formulierungshilfe${hasContext ? ', Fragen nur zur bereits geöffneten Mail' : ''}).`,
    'Lieber wenige Stichwörter plus passende Filter als viele Wörter – zu viele Wörter finden nichts.',
  ].join('\n');
  const raw = await chatComplete(
    model,
    [
      { role: 'system', content: system },
      { role: 'user', content: `Gespräch:\n${convo}\n\nErzeuge die Suchanfrage für die letzte Nachricht des Benutzers.` },
    ],
    { temperature: 0, signal, json: true },
  );
  // Linear statt /<think>[\s\S]*?<\/think>/ und /\{[\s\S]*\}/ (beide quadratisch bei vielen „<think>“ bzw. „{“
  // ohne Gegenstück): vom ersten „{“ bis zur letzten „}“ – genau das, was der gierige Regex fand
  const cleaned = removeThinkBlocks(raw);
  const open = cleaned.indexOf('{');
  const close = cleaned.lastIndexOf('}');
  if (open < 0 || close < open) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(open, close + 1)) as { search?: boolean; query?: unknown };
    if (parsed.search === false || typeof parsed.query !== 'string') return null;
    const q = parsed.query.trim().slice(0, 300);
    return q || null;
  } catch {
    return null;
  }
}

/** Nur die Suchbefehle (from:, after: …) einer Anfrage – für den zweiten Versuch ohne Stichwörter */
function commandsOnly(q: string): string {
  return (q.match(/\w+:"[^"]*"|\w+:\S+/g) ?? []).join(' ');
}

async function searchOnce(ctx: ModuleContext, userId: string, query: string): Promise<MessageSummary[]> {
  const accs = ctx.accounts.withCapability(userId, 'mail');
  const idx = ctx.hooks.searchIndex;
  const ready = idx ? await idx.readyAccounts(userId) : new Set<string>();
  const indexedIds = accs.filter((a) => ready.has(a.id)).map((a) => a.id);
  const live = accs.filter((a) => !ready.has(a.id));

  const indexed = idx && indexedIds.length ? idx.search(userId, { q: query, accountIds: indexedIds, limit: SEARCH_HITS, offset: 0 }).catch(() => null) : null;
  const liveText = idx ? idx.plainText(query) : query.replace(/\w+:("[^"]*"|\S+)/g, ' ').replace(/\s+/g, ' ').trim();
  const liveSearch =
    live.length && liveText
      ? settleByAccount(live, async (a) => {
          const m = ctx.accounts.providersFor(a as AccountRecord).mail!;
          if (m.search) return (await m.search(liveText, { limit: SEARCH_HITS })).items.map((i) => ({ ...i, accountId: i.accountId || a.id }));
          const inbox = await m.getSpecialFolderId('inbox');
          return inbox ? (await m.listMessages({ folderId: inbox, search: liveText, limit: SEARCH_HITS })).items.map((i) => ({ ...i, accountId: i.accountId || a.id, folderId: i.folderId || inbox })) : [];
        })
      : null;
  const timeout = new Promise<null>((r) => setTimeout(() => r(null), LIVE_SEARCH_TIMEOUT));
  const [ix, lv] = await Promise.all([indexed, liveSearch ? Promise.race([liveSearch, timeout]) : null]);
  return [...(ix?.items ?? []), ...(lv?.results.flatMap((r) => r.value) ?? [])].sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, SEARCH_HITS);
}

export async function searchMailbox(ctx: ModuleContext, userId: string, query: string): Promise<{ items: MessageSummary[]; query: string }> {
  let items = await searchOnce(ctx, userId, query);
  if (!items.length) {
    const fallback = commandsOnly(query);
    if (fallback && fallback !== query) {
      items = await searchOnce(ctx, userId, fallback);
      if (items.length) return { items, query: fallback };
    }
  }
  return { items, query };
}

/** Volltexte der besten Treffer nachladen (gebündelt je Konto/Ordner, wo der Anbieter das kann) */
async function loadTexts(ctx: ModuleContext, userId: string, items: MessageSummary[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const key = (m: MessageSummary) => `${m.accountId}|${m.folderId}|${m.id}`;
  await Promise.all(
    items.map(async (m) => {
      try {
        const mail = ctx.accounts.providersFor(ctx.accounts.get(userId, m.accountId)).mail;
        if (!mail) return;
        if (mail.getMessageTexts) {
          const texts = await mail.getMessageTexts(m.folderId, [m.id]);
          const t = texts.get(m.id);
          if (t && !t.encrypted) out.set(key(m), t.text);
          return;
        }
        const d = await mail.getMessage(m.folderId, m.id);
        // html-to-text statt Regex: /<style[\s\S]*?<\/style>/ ist bei präparierten Mails quadratisch (ReDoS)
        out.set(key(m), d.text || (d.html ? htmlToText(d.html) : '') || d.preview || '');
      } catch {
        /* Vorschau genügt */
      }
    }),
  );
  return out;
}

function stripQuoted(input: string): string {
  // Nur der Anfang wird gebraucht (danach auf FULLTEXT_CHARS gekürzt). Der Zitat-Regex ist zwar linear, kostet
  // bei präparierten Zeilen („Am … schrieb“ + lange Leerraumfolgen) aber ≈ 1 s je MB – daher vorher begrenzen.
  const text = input.length > STRIP_INPUT_MAX ? input.slice(0, STRIP_INPUT_MAX) : input;
  const cut = text.search(/^(-{2,}\s*(Original Message|Ursprüngliche Nachricht)\s*-{2,}|(Am|On)\s.{4,200}(schrieb|wrote).{0,80}:?\s*$)/im);
  return (cut > 0 ? text.slice(0, cut) : text)
    .split('\n')
    .filter((l) => !/^\s*>/.test(l))
    .join('\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function formatSources(ctx: ModuleContext, userId: string, items: MessageSummary[]): Promise<{ text: string; sources: AiChatSource[] }> {
  const texts = await loadTexts(ctx, userId, items.slice(0, FULLTEXT_HITS));
  const blocks = items.map((m, i) => {
    const full = texts.get(`${m.accountId}|${m.folderId}|${m.id}`);
    const body = full ? stripQuoted(full).slice(0, FULLTEXT_CHARS) : (m.preview ?? '').slice(0, 300);
    const flags = [m.seen === false ? 'ungelesen' : '', m.flagged ? 'markiert' : '', m.hasAttachments ? 'mit Anhang' : ''].filter(Boolean).join(', ');
    return [
      `[${i + 1}] Datum: ${m.date}`,
      `Von: ${m.from?.name ?? ''} <${m.from?.address ?? ''}>`,
      m.to?.length ? `An: ${m.to.map((t) => t.name || t.address).join(', ')}` : '',
      `Betreff: ${m.subject || '(ohne Betreff)'}`,
      flags ? `Status: ${flags}` : '',
      `${full ? 'Inhalt' : 'Auszug'}: ${body}`,
    ]
      .filter(Boolean)
      .join('\n');
  });
  return {
    text: blocks.join('\n\n'),
    sources: items.map((m) => ({ accountId: m.accountId, folderId: m.folderId, id: m.id, subject: m.subject, from: m.from, date: m.date })),
  };
}

/* ───────────────────────────── Wissensquellen (Wiki) ───────────────────────────── */

const KNOWLEDGE_HITS = 6;

/**
 * Lässt das Modell Stichwörter für die Wiki-Suche formulieren. null, wenn die Frage kein
 * Wissen aus der Dokumentation braucht (z. B. reine Formulierungshilfe).
 */
export async function planKnowledgeSearch(model: string, history: ChatMessage[], signal: AbortSignal): Promise<string | null> {
  const convo = history
    .slice(-6)
    .map((m) => `${m.role === 'user' ? 'Benutzer' : 'Assistent'}: ${m.content.slice(0, 1500)}`)
    .join('\n\n');
  const system = [
    'Du formulierst Suchanfragen für das interne Wiki des Benutzers (Dokumentation, Anleitungen, Prozesse, Kundeninfos).',
    'Die Suche ist eine Volltextsuche: 1 bis 4 aussagekräftige Stichwörter (Fachbegriffe, Produkt- oder Kundennamen), keine Füllwörter, keine ganzen Sätze.',
    'Antworte ausschließlich mit JSON: {"search": true, "query": "…"} oder {"search": false}.',
    'search=false, wenn die letzte Frage kein Wissen aus der Dokumentation braucht (Smalltalk, Formulierungshilfe, Fragen nur zu Mails).',
  ].join('\n');
  const raw = await chatComplete(
    model,
    [
      { role: 'system', content: system },
      { role: 'user', content: `Gespräch:\n${convo}\n\nErzeuge die Wiki-Suchanfrage für die letzte Nachricht des Benutzers.` },
    ],
    { temperature: 0, signal, json: true },
  );
  const cleaned = removeThinkBlocks(raw);
  const open = cleaned.indexOf('{');
  const close = cleaned.lastIndexOf('}');
  if (open < 0 || close < open) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(open, close + 1)) as { search?: boolean; query?: unknown };
    if (parsed.search === false || typeof parsed.query !== 'string') return null;
    return parsed.query.trim().slice(0, 200) || null;
  } catch {
    return null;
  }
}

export type SourcedHit = KnowledgeHit & { source: string };

/** Alle verfügbaren Wissensquellen des Benutzers durchsuchen; Fehler einzelner Quellen werden übersprungen */
export async function searchKnowledge(ctx: ModuleContext, userId: string, query: string, signal: AbortSignal): Promise<{ hits: SourcedHit[]; failed: string[] }> {
  const sources = ctx.hooks.knowledgeSources.filter((s) => s.available(userId));
  const failed: string[] = [];
  const results = await Promise.all(
    sources.map((s) =>
      s
        .search(userId, query, { limit: KNOWLEDGE_HITS, signal })
        .then((hits) => hits.map((h) => ({ ...h, source: s.name })))
        .catch(() => {
          failed.push(s.name);
          return [] as SourcedHit[];
        }),
    ),
  );
  return { hits: results.flat().slice(0, KNOWLEDGE_HITS * 2), failed };
}

/** Treffer als Textblock; die Nummern schließen an die Mail-Quellen an (offset = Anzahl Mails) */
export function formatKnowledge(hits: SourcedHit[], offset: number): string {
  return hits
    .map((h, i) => [`[${offset + i + 1}] Seite: ${h.title}`, h.location ? `Ort: ${h.location}` : '', `Inhalt: ${h.text || '(leer)'}`].filter(Boolean).join('\n'))
    .join('\n\n');
}
