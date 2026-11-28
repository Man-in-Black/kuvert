/**
 * MIME-Hilfsfunktionen: Nachrichten bauen (nodemailer) und parsen (mailparser).
 * Wird von IMAP, S/MIME, Gmail-Raw usw. gemeinsam genutzt.
 */
import MailComposer from 'nodemailer/lib/mail-composer';
import { simpleParser, type AddressObject } from 'mailparser';
import { convert } from 'html-to-text';
import ICAL from 'ical.js';
import type { AttachmentInfo, EmailAddress, InviteInfo, MessageDetail, SmimeKind } from '@kuvert/shared';
import type { ResolvedOutgoingMessage } from './providers.js';

export function formatAddress(a: EmailAddress): string {
  if (!a.name) return a.address;
  return `"${a.name.replace(/["\\]/g, '')}" <${a.address}>`;
}

/**
 * Nur ASCII-Großbuchstaben senken. String#toLowerCase() kann die Länge ändern (z. B. „İ“ → „i̇“) –
 * Indizes aus der gesenkten Kopie passen dann nicht mehr zum Original.
 */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

/** Zeichen, die einen Tag-Namen beenden (wie htmlparser2: Leerraum, „/“, „>“) bzw. Ende der Eingabe */
function endsTagName(code: number): boolean {
  return Number.isNaN(code) || code === 0x2f || code === 0x3e || code === 0x20 || (code >= 0x09 && code <= 0x0d);
}

/** Nächstes „<name“ bzw. „</name“ ab from als ganzer Tag-Name („<head“ trifft nicht „<header“); -1 = keins */
function indexOfTag(lower: string, needle: string, from: number): number {
  for (let i = lower.indexOf(needle, from); i >= 0; i = lower.indexOf(needle, i + 1)) {
    if (endsTagName(lower.charCodeAt(i + needle.length))) return i;
  }
  return -1;
}

/**
 * Entfernt <tag …>…</tag>-Blöcke (z. B. style/script/head) in LINEARER Zeit. Ein Regex wie
 * /<style[\s\S]*?<\/style>/ braucht bei vielen öffnenden Tags ohne schließendes quadratische Zeit (ReDoS über
 * präparierte Mails externer Absender). Ebenso darf nicht je Durchlauf für jeden Tag neu bis zum Ende gesucht
 * werden: Die nächste Fundstelle je Tag wird zwischengespeichert und erst neu gesucht, wenn pos sie überholt hat;
 * ein Tag, der nicht mehr vorkommt, wird nie wieder gesucht.
 */
export function removeTagBlocks(html: string, tags: string[]): string {
  const lower = asciiLower(html);
  const next = new Map<string, number>(tags.map((t) => [t, -2])); // -2 = noch nicht gesucht, -1 = kommt nicht mehr vor
  let out = '';
  let pos = 0;
  for (;;) {
    let start = -1;
    let tag = '';
    for (const t of tags) {
      let i = next.get(t)!;
      if (i === -1) continue;
      if (i < pos) {
        i = indexOfTag(lower, `<${t}`, pos);
        next.set(t, i);
        if (i < 0) continue;
      }
      if (start < 0 || i < start) {
        start = i;
        tag = t;
      }
    }
    if (start < 0) return out + html.slice(pos);
    out += html.slice(pos, start) + ' ';
    const close = indexOfTag(lower, `</${tag}`, start);
    if (close < 0) return out; // nicht geschlossen → Rest verwerfen
    const end = lower.indexOf('>', close);
    if (end < 0) return out;
    pos = end + 1;
  }
}

/** Obergrenze (Zeichen) für HTML, das in Text umgewandelt wird – reicht für Vorschau, Suchindex, Triage und Textalternative */
const HTML_TEXT_MAX_INPUT = 2 * 1024 * 1024;
/**
 * Maximale Verschachtelungstiefe für html-to-text. Tiefer verschachteltes HTML geht direkt in den linearen
 * Ersatzweg: htmlparser2 legt jedes Element vorne in seinen Stack (unshift) und braucht damit quadratische Zeit
 * (2 MB „<div>“ ≈ 22 s), html-to-text scheitert danach mit Stack-Überlauf. Echte Mails bleiben weit darunter.
 */
const HTML_MAX_DEPTH = 400;
/** Zeilenbreite der Textfassung (Textalternative ausgehender Mails, Klartext eingehender HTML-Mails) */
const TEXT_WRAP = 100;

/** Elemente ohne Inhalt (öffnen keine Ebene) – wie htmlparser2 */
const HTML_VOID = new Set(['area', 'base', 'basefont', 'br', 'col', 'command', 'embed', 'frame', 'hr', 'img', 'input', 'isindex', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
/** Elemente, deren Inhalt htmlparser2 als reinen Text liest (keine Tags darin) */
const HTML_RAW_TEXT = new Set(['script', 'style', 'title', 'textarea', 'xmp']);
/** Öffnendes Element schließt diese offenen Elemente implizit (Auszug aus htmlparser2, „openImpliesClose“) */
const HTML_P = new Set(['p']);
const HTML_FORM = new Set(['input', 'option', 'optgroup', 'select', 'button', 'datalist', 'textarea']);
const HTML_IMPLIES_CLOSE = new Map<string, Set<string>>([
  ['tr', new Set(['tr', 'th', 'td'])],
  ['th', new Set(['th'])],
  ['td', new Set(['thead', 'th', 'td'])],
  ['body', new Set(['head', 'link', 'script'])],
  ['li', new Set(['li'])],
  ['option', new Set(['option'])],
  ['optgroup', new Set(['optgroup', 'option'])],
  ['dd', new Set(['dd', 'dt'])],
  ['dt', new Set(['dd', 'dt'])],
  ['rt', new Set(['rt', 'rp'])],
  ['rp', new Set(['rt', 'rp'])],
  ['tbody', new Set(['thead', 'tbody'])],
  ['tfoot', new Set(['thead', 'tbody'])],
  ...['select', 'input', 'output', 'button', 'datalist', 'textarea'].map((t) => [t, HTML_FORM] as [string, Set<string>]),
  ...['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'address', 'article', 'aside', 'blockquote', 'details', 'div', 'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'header', 'hr', 'main', 'nav', 'ol', 'pre', 'section', 'table', 'ul'].map(
    (t) => [t, HTML_P] as [string, Set<string>],
  ),
]);

/**
 * Prüft in EINEM linearen Durchlauf, ob htmlparser2 Elemente tiefer als maxDepth verschachteln würde.
 * Bildet dessen Stack nach (implizites Schließen, leere Elemente, Kommentare, Raw-Text in script/style …);
 * im Zweifel wird eher zu tief gezählt (dann Ersatzweg statt html-to-text – unkritisch).
 */
export function exceedsHtmlDepth(html: string, maxDepth: number): boolean {
  const lower = asciiLower(html);
  const stack: string[] = [];
  const open = new Map<string, number>(); // Element → Anzahl auf dem Stack
  const pop = () => {
    const n = stack.pop()!;
    open.set(n, open.get(n)! - 1);
  };
  let i = lower.indexOf('<');
  while (i >= 0) {
    let p = i + 1;
    const c = lower.charCodeAt(p);
    if (c === 0x21 /* ! */ || c === 0x3f /* ? */) {
      // Kommentar bis „-->“, Deklaration/Verarbeitungsanweisung bis „>“
      const end = lower.startsWith('!--', p) ? lower.indexOf('-->', p + 3) : lower.indexOf('>', p);
      if (end < 0) return false;
      i = lower.indexOf('<', end + 1);
      continue;
    }
    const closing = c === 0x2f; // „/“
    if (closing) p++;
    const first = lower.charCodeAt(p);
    if (!(first >= 0x61 && first <= 0x7a)) {
      // kein Tag, „<“ ist hier Text
      i = lower.indexOf('<', p);
      continue;
    }
    let q = p + 1;
    while (!endsTagName(lower.charCodeAt(q))) q++;
    const name = lower.slice(p, q);
    const end = lower.indexOf('>', q);
    if (end < 0) return false;
    if (closing) {
      if (open.get(name)) {
        while (stack[stack.length - 1] !== name) pop();
        pop();
      }
    } else {
      const implied = HTML_IMPLIES_CLOSE.get(name);
      if (implied) while (stack.length && implied.has(stack[stack.length - 1]!)) pop();
      // „<x/>“ schließt nur in SVG/MathML sofort
      const selfClosing = lower.charCodeAt(end - 1) === 0x2f && !!(open.get('svg') || open.get('math'));
      if (!HTML_VOID.has(name) && !selfClosing) {
        stack.push(name);
        open.set(name, (open.get(name) ?? 0) + 1);
        if (stack.length > maxDepth) return true;
      }
      if (HTML_RAW_TEXT.has(name)) {
        // Inhalt bis zum schließenden Tag ist Text
        const close = indexOfTag(lower, `</${name}`, end + 1);
        if (close < 0) return false;
        i = close;
        continue;
      }
    }
    i = lower.indexOf('<', end + 1);
  }
  return false;
}

/** Entfernt eingebettete Base64-Daten (data:-URLs, z. B. Bilder in Signaturen) – im Text ohnehin nicht sichtbar */
function stripDataUris(html: string): string {
  return html.replace(/data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,[A-Za-z0-9+/=]*/gi, 'data:');
}

/**
 * Bricht Zeilen über width Zeichen am letzten Leerzeichen um – in LINEARER Zeit. html-to-text bricht selbst
 * quadratisch um, wenn viele Inline-Elemente ein langes „Wort“ bilden (z. B. „<b>a</b>“ × N: 4 MB ≈ 30 s).
 * Wörter länger als width bleiben ganz; Zitat-Präfixe („> “) werden auf Folgezeilen übernommen.
 */
export function wrapText(text: string, width: number): string {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    if (line.length <= width) {
      out.push(line);
      continue;
    }
    let prefixLen = 0;
    while (line.charCodeAt(prefixLen) === 0x3e /* > */) prefixLen += line.charCodeAt(prefixLen + 1) === 0x20 ? 2 : 1;
    const prefix = prefixLen < width / 2 ? line.slice(0, prefixLen) : '';
    let start = 0;
    let lead = '';
    while (line.length - start + lead.length > width) {
      const limit = start + width - lead.length;
      // lastIndexOf sucht höchstens bis zum Leerzeichen vor start zurück (start folgt stets auf ein Leerzeichen)
      let cut = line.lastIndexOf(' ', limit);
      if (cut <= (start === 0 ? prefixLen : start)) cut = line.indexOf(' ', limit);
      if (cut < 0) break;
      out.push(lead + line.slice(start, cut));
      start = cut + 1;
      lead = prefix;
    }
    out.push(lead + line.slice(start));
  }
  return out.join('\n');
}

/**
 * Bereitet HTML für die Umwandlung vor: Eingabe auf HTML_TEXT_MAX_INPUT begrenzen (vorher eingebettete
 * Base64-Daten entfernen, damit dahinter liegender Text erhalten bleibt) und Verschachtelungstiefe linear prüfen.
 * tooDeep → html-to-text nicht aufrufen, sondern direkt den Ersatzweg nehmen.
 */
function prepareHtml(html: string): { html: string; tooDeep: boolean } {
  if (html.length > HTML_TEXT_MAX_INPUT) html = stripDataUris(html);
  if (html.length > HTML_TEXT_MAX_INPUT) html = html.slice(0, HTML_TEXT_MAX_INPUT);
  return { html, tooDeep: exceedsHtmlDepth(html, HTML_MAX_DEPTH) };
}

/** Gemeinsame html-to-text-Grenzen: maxDepth als zweite Sicherung neben exceedsHtmlDepth */
const HTML_LIMITS = { maxDepth: HTML_MAX_DEPTH, maxInputLength: HTML_TEXT_MAX_INPUT };

/** Linearer Notbehelf, falls html-to-text nicht verwendet werden kann (zu tief verschachtelt oder Fehler) */
function htmlToTextFallback(html: string): string {
  return removeTagBlocks(html, ['style', 'script', 'head'])
    .replace(/<br\s*\/?>|<\/(?:p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]*>?/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

/**
 * Klartext aus HTML (Textalternative ausgehender Mails, Text eingehender HTML-Mails für Vorschau, Suchindex,
 * Triage). Läuft in linearer Zeit: Eingabe begrenzt, Tiefe vorab geprüft, Umbruch nachträglich (wrapText).
 */
export function htmlToText(input: string): string {
  const { html, tooDeep } = prepareHtml(input);
  if (!tooDeep) {
    try {
      const text = convert(html, {
        // Umbruch NICHT in html-to-text (quadratisch bei langen Inline-„Wörtern“), sondern danach linear
        wordwrap: false,
        limits: HTML_LIMITS,
        selectors: [
          { selector: 'img', format: 'skip' },
          { selector: 'a', options: { hideLinkHrefIfSameAsText: true } },
        ],
      });
      return wrapText(text, TEXT_WRAP);
    } catch {
      // Fremde Mails können HTML enthalten, an dem die Bibliothek trotzdem scheitert –
      // Suchindex und Triage sollen weiterlaufen
    }
  }
  return htmlToTextFallback(html);
}

/**
 * Vollständiger Klartext aus HTML für Beschreibungsfelder (z. B. Termine):
 * ohne harte Zeilenumbrüche, Outlook-Abstände (&nbsp;-Absätze) bereinigt.
 */
export function htmlToPlainText(input: string): string {
  const { html, tooDeep } = prepareHtml(input);
  if (tooDeep) return htmlToTextFallback(html);
  let text: string;
  try {
    text = convert(html, {
      wordwrap: false,
      limits: HTML_LIMITS,
      selectors: [
        { selector: 'img', format: 'skip' },
        { selector: 'a', options: { hideLinkHrefIfSameAsText: true } },
        // Outlook setzt Absätze ohne Abstand und fügt Leerzeilen als eigene &nbsp;-Absätze ein
        { selector: 'p', options: { leadingLineBreaks: 1, trailingLineBreaks: 1 } },
      ],
    });
  } catch {
    return htmlToTextFallback(html);
  }
  return text
    .replace(/^[ \t\u00a0]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Baut eine vollständige RFC822-Nachricht (CRLF) aus einer aufbereiteten Nachricht. */
export async function buildMime(msg: ResolvedOutgoingMessage, opts: { messageId?: string; date?: Date } = {}): Promise<Buffer> {
  const headers: Record<string, string> = {};
  if (msg.importance === 'high') {
    headers['X-Priority'] = '1 (Highest)';
    headers['Importance'] = 'High';
  } else if (msg.importance === 'low') {
    headers['X-Priority'] = '5 (Lowest)';
    headers['Importance'] = 'Low';
  }
  if (msg.requestReadReceipt) headers['Disposition-Notification-To'] = formatAddress(msg.from);
  headers['X-Mailer'] = 'Kuvert';

  const composer = new MailComposer({
    from: formatAddress(msg.from),
    to: msg.to.map(formatAddress),
    cc: msg.cc.map(formatAddress),
    bcc: msg.bcc.map(formatAddress),
    replyTo: msg.replyTo.length ? msg.replyTo.map(formatAddress) : undefined,
    subject: msg.subject,
    html: msg.html,
    text: msg.text ?? (msg.html ? htmlToText(msg.html) : ''),
    inReplyTo: msg.inReplyTo,
    references: msg.references,
    messageId: opts.messageId,
    date: opts.date ?? new Date(),
    headers,
    attachments: msg.attachments.map((a) => ({
      filename: a.filename,
      content: a.data,
      contentType: a.contentType,
      cid: a.inline ? a.contentId : undefined,
      contentDisposition: a.inline ? ('inline' as const) : ('attachment' as const),
    })),
  });
  // keepBcc: Bcc-Header wird für Entwürfe/Gesendet-Ablage benötigt; SMTP-Transport entfernt ihn selbst
  const node = composer.compile();
  (node as unknown as { keepBcc: boolean }).keepBcc = true;
  return new Promise<Buffer>((resolve, reject) => node.build((err, buf) => (err ? reject(err) : resolve(buf))));
}

/** Trennt Header-Block und Body einer MIME-Entität. */
export function splitHeaderBody(raw: Buffer): { headers: string; body: Buffer } {
  let idx = raw.indexOf('\r\n\r\n');
  let sepLen = 4;
  if (idx < 0) {
    idx = raw.indexOf('\n\n');
    sepLen = 2;
  }
  if (idx < 0) return { headers: raw.toString('utf8'), body: Buffer.alloc(0) };
  return { headers: raw.subarray(0, idx).toString('utf8'), body: raw.subarray(idx + sepLen) };
}

/** Zerlegt einen Header-Block in einzelne (ggf. gefaltete) Header-Zeilen. */
export function headerLines(headers: string): string[] {
  const lines: string[] = [];
  for (const line of headers.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && lines.length) lines[lines.length - 1] += '\r\n' + line;
    else if (line) lines.push(line);
  }
  return lines;
}

function addressList(obj: AddressObject | AddressObject[] | undefined): EmailAddress[] {
  if (!obj) return [];
  const arr = Array.isArray(obj) ? obj : [obj];
  const out: EmailAddress[] = [];
  for (const o of arr) {
    for (const v of o.value) {
      if (v.address) out.push({ name: v.name || undefined, address: v.address });
      for (const g of v.group ?? []) if (g.address) out.push({ name: g.name || undefined, address: g.address });
    }
  }
  return out;
}

export interface ParsedAttachment {
  info: AttachmentInfo;
  content: Buffer;
}

export interface ParsedRaw {
  detail: Omit<MessageDetail, 'id' | 'accountId' | 'folderId' | 'seen' | 'flagged'>;
  attachments: ParsedAttachment[];
}

/** Teil eines Dateinamens: verbotene Zeichen raus, Leerraum zusammenfassen, kürzen. */
function filenamePart(s: string, max: number): string {
  const cleaned = s
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned.length > max ? `${cleaned.slice(0, max).trimEnd()}…` : cleaned).replace(/[. ]+$/, '');
}

/**
 * Dateiname für eine .eml-Datei aus Betreff und Absender, z. B.
 * „Angebot März - Max Mustermann.eml“. Liest nur den Header-Block.
 */
export async function emlFilename(raw: Buffer, fallback = 'nachricht'): Promise<string> {
  try {
    const p = await simpleParser(`${splitHeaderBody(raw).headers}\r\n\r\n`);
    const sender = addressList(p.from)[0];
    const subject = filenamePart(p.subject ?? '', 100);
    const from = filenamePart(sender?.name || sender?.address || '', 50);
    const name = subject && from ? `${subject} - ${from}` : subject || (from ? `Nachricht von ${from}` : '');
    return `${name || fallback}.eml`;
  } catch {
    return `${fallback}.eml`;
  }
}

/** Alle im HTML per cid: referenzierten Content-IDs (kleingeschrieben, ohne spitze Klammern). */
export function referencedCids(html: string): Set<string> {
  const set = new Set<string>();
  for (const m of html.matchAll(/cid:([^"'\s)>]+)/gi)) {
    let v = m[1]!;
    try {
      v = decodeURIComponent(v);
    } catch {
      /* kein gültiges Percent-Encoding */
    }
    set.add(v.replace(/^<|>$/g, '').toLowerCase());
  }
  return set;
}

/** Parst eine RFC822-Nachricht. Anhänge erhalten IDs "att-<index>". */
export async function parseRawMessage(raw: Buffer): Promise<ParsedRaw> {
  // skipHtmlToText: mailparsers eigene HTML→Text-Umwandlung bricht quadratisch um (5,5-MB-Mail ≈ 10 s,
  // 22 MB ≈ 170 s blockierte Event-Loop) – der Text wird unten mit htmlToText (linear, begrenzt) erzeugt
  // skipTextToHtml: textAsHtml wird nicht verwendet; mailparser braucht den Text→HTML-Weg aber, um Textteile
  // neben einem HTML-Teil (multipart/mixed) in die HTML-Fassung zu übernehmen. Daher nur bei großen Mails ohne
  // jeden HTML-Teil überspringen (spart bei 22 MB Klartext ≈ 1,4 s und ≈ 800 MB Speicher).
  const rawLatin1 = raw.toString('latin1'); // nur für die beiden Strukturprüfungen (linear)
  const skipTextToHtml = raw.length > 1024 * 1024 && !/text\/html/i.test(rawLatin1);
  const hasAlternative = /multipart\/alternative/i.test(rawLatin1);
  const p = await simpleParser(raw, { skipImageLinks: true, skipHtmlToText: true, skipTextToHtml });
  // Eingebettete Nachrichten ohne Dateinamen nach Betreff/Absender benennen
  const embeddedNames = await Promise.all(
    p.attachments.map((a) => (!a.filename && a.contentType === 'message/rfc822' ? emlFilename(a.content) : undefined)),
  );
  const html = typeof p.html === 'string' ? p.html : undefined;
  const referenced = html ? referencedCids(html) : new Set<string>();
  const attachments: ParsedAttachment[] = p.attachments.map((a, i) => {
    const contentId = a.contentId ? a.contentId.replace(/^<|>$/g, '') : undefined;
    return {
      info: {
        id: `att-${i}`,
        filename: a.filename ?? embeddedNames[i] ?? `anhang-${i + 1}`,
        contentType: a.contentType,
        size: a.size,
        // Auch als „attachment“ deklarierte, aber im HTML eingebettete Bilder gelten als inline
        inline: a.contentDisposition === 'inline' || a.related === true || (!!contentId && referenced.has(contentId.toLowerCase())),
        contentId,
      },
      content: a.content,
    };
  });

  const headers: Record<string, string> = {};
  for (const [k, v] of p.headers) {
    if (typeof v === 'string') headers[k] = v;
    else if (v && typeof v === 'object' && 'text' in (v as object)) headers[k] = String((v as { text: string }).text);
    else if (v && typeof v === 'object' && 'value' in (v as object)) headers[k] = String((v as { value: unknown }).value);
  }

  const ics = findIcs(attachments);
  // Wegen skipHtmlToText fehlt der Text aller HTML-Teile: Reine HTML-Mails liefern leeren Text, bei HTML neben
  // Textteilen (multipart/mixed) nur die Textteile. Ohne multipart/alternative enthält das HTML von mailparser
  // auch die Textteile – dann daraus erzeugen; sonst den Textteil der Alternative nehmen.
  const text = html && (!hasAlternative || !p.text?.trim()) ? htmlToText(html) : p.text;
  const refs = p.references ? (Array.isArray(p.references) ? p.references : [p.references]) : undefined;

  return {
    detail: {
      subject: p.subject ?? '',
      from: addressList(p.from)[0],
      to: addressList(p.to),
      cc: addressList(p.cc),
      bcc: addressList(p.bcc),
      replyTo: addressList(p.replyTo),
      date: (p.date ?? new Date()).toISOString(),
      // Nur den Anfang verdichten statt des ganzen (ggf. viele MB großen) Texts
      preview: (text ?? '').trimStart().slice(0, 2000).replace(/\s+/g, ' ').trim().slice(0, 200),
      html,
      text,
      hasAttachments: attachments.some((a) => !a.info.inline),
      attachments: attachments.map((a) => a.info),
      messageIdHeader: p.messageId,
      inReplyTo: p.inReplyTo,
      references: refs,
      headers,
      importance: detectImportance(headers),
      listUnsubscribe: headers['list-unsubscribe'],
      // Größe schon am Puffer prüfen (Bytes ≥ Zeichen), damit riesige .ics gar nicht erst dekodiert werden
      invite: ics && ics.content.length <= ICS_MAX_LENGTH ? parseInvite(ics.content.toString('utf8')) : undefined,
    },
    attachments,
  };
}

function detectImportance(h: Record<string, string>): 'low' | 'normal' | 'high' {
  const imp = (h['importance'] ?? h['priority'] ?? '').toLowerCase();
  const xp = (h['x-priority'] ?? '').trim();
  if (imp === 'high' || imp === 'urgent' || xp.startsWith('1') || xp.startsWith('2')) return 'high';
  if (imp === 'low' || imp === 'non-urgent' || xp.startsWith('4') || xp.startsWith('5')) return 'low';
  return 'normal';
}

type IcalComponent = InstanceType<typeof ICAL.Component>;

/**
 * Der Termin einer Einladung, der angezeigt UND beantwortet wird. Anzeige (parseInvite) und Antwort
 * (buildInviteReply) müssen denselben verwenden – sonst zeigt die Mail Organisator/Termin A an,
 * die Antwort geht aber an den Organisator eines anderen VEVENT im selben Kalender.
 * Bei Serien mit Ausnahmen: Hauptereignis (ohne RECURRENCE-ID).
 */
function inviteEvent(cal: IcalComponent): IcalComponent | undefined {
  const events = cal.getAllSubcomponents('vevent');
  return events.find((e) => !e.getFirstProperty('recurrence-id')) ?? events[0];
}

/** Organisator eines VEVENT (nur plausible Einzeladresse, sonst undefined) */
function inviteOrganizer(vevent: IcalComponent): EmailAddress | undefined {
  const prop = vevent.getFirstProperty('organizer');
  const value = prop?.getFirstValue();
  const address = typeof value === 'string' ? value.replace(/^mailto:/i, '').trim() : '';
  if (!/^[^\s@,;<>"()]+@[^\s@,;<>"()]+$/.test(address)) return undefined;
  const name = prop?.getParameter('cn');
  return { address, name: typeof name === 'string' ? name : undefined };
}

/** Obergrenzen für Einladungen aus fremden Mails – echte Einladungen liegen weit darunter */
const ICS_MAX_LENGTH = 1024 * 1024;
const ICS_MAX_PARAM_SECTION = 64 * 1024; // Name + Parameter einer Inhaltszeile (Werte selbst parst ICAL linear)
const ICS_MAX_PARAMS = 100;

/**
 * Lineare Vorprüfung vor ICAL.parse: Das braucht bei vielen Parametern in einer Inhaltszeile quadratische Zeit
 * („X-A;a=b;a=b…:x“, 4 MB ≈ 16 s). Abgelehnt werden zu große Dateien, ein Parameterteil (bis zum ersten „:“
 * außerhalb von Anführungszeichen, nach dem Entfalten) über ICS_MAX_PARAM_SECTION und mehr als ICS_MAX_PARAMS
 * Parameter bzw. Parameterwerte je Zeile. Lange Werte (z. B. HTML in X-ALT-DESC) bleiben erlaubt.
 */
export function icsTooComplex(ics: string): boolean {
  if (ics.length > ICS_MAX_LENGTH) return true;
  let sectionLen = 0;
  let params = 0;
  let inValue = false;
  let quoted = false;
  for (let i = 0; i < ics.length; i++) {
    const c = ics.charCodeAt(i);
    if (c === 0x0a) {
      // Gefaltete Zeile: Fortsetzung beginnt mit Leerzeichen oder Tab
      const n = ics.charCodeAt(i + 1);
      if (n === 0x20 || n === 0x09) {
        i++;
        continue;
      }
      sectionLen = 0;
      params = 0;
      inValue = false;
      quoted = false;
      continue;
    }
    if (c === 0x0d || inValue) continue;
    if (++sectionLen > ICS_MAX_PARAM_SECTION) return true;
    if (c === 0x22) quoted = !quoted;
    else if (!quoted && c === 0x3a /* : */) inValue = true;
    else if (!quoted && (c === 0x3b /* ; */ || c === 0x2c) /* , */ && ++params > ICS_MAX_PARAMS) return true;
  }
  return false;
}

/** ICAL.parse mit Vorprüfung (siehe icsTooComplex) */
function parseIcs(icsText: string): IcalComponent {
  if (icsTooComplex(icsText)) throw new Error('Einladung ist zu groß oder zu komplex');
  return new ICAL.Component(ICAL.parse(icsText));
}

/** Liest die wichtigsten Daten einer iCalendar-Einladung (METHOD:REQUEST …). */
export function parseInvite(icsText: string): InviteInfo | undefined {
  try {
    const comp = parseIcs(icsText);
    const vevent = inviteEvent(comp);
    if (!vevent) return undefined;
    const ev = new ICAL.Event(vevent);
    const organizer = inviteOrganizer(vevent);
    return {
      method: String(comp.getFirstPropertyValue('method') ?? '') || undefined,
      uid: ev.uid,
      summary: ev.summary,
      location: ev.location || undefined,
      start: ev.startDate?.toJSDate().toISOString(),
      end: ev.endDate?.toJSDate().toISOString(),
      organizer,
      canRespond: String(comp.getFirstPropertyValue('method') ?? '').toUpperCase() === 'REQUEST' && !!organizer,
    };
  } catch {
    return undefined;
  }
}

/** iCalendar-Teil einer Nachricht (text/calendar, application/ics oder *.ics) */
export function findIcs(attachments: ParsedAttachment[]): ParsedAttachment | undefined {
  const isIcs = (a: ParsedAttachment) => {
    const ct = a.info.contentType.toLowerCase();
    return ct === 'text/calendar' || ct === 'application/ics' || (ct === 'application/octet-stream' && /\.ics$/i.test(a.info.filename));
  };
  // text/calendar (iMIP, meist Teil von multipart/alternative) vor angehängten .ics-Dateien
  return attachments.find((a) => a.info.contentType.toLowerCase() === 'text/calendar') ?? attachments.find(isIcs);
}

export type InviteReplyResponse = 'accept' | 'tentative' | 'decline';

/**
 * Baut eine iTIP-Antwort (METHOD:REPLY, RFC 5546) auf eine Einladung.
 * ownAddresses: Adressen des Kontos; die passende Teilnehmerzeile wird beantwortet.
 * Steht keine davon in der Einladung (z. B. Verteilerliste), wird fallbackAddress verwendet.
 */
export function buildInviteReply(
  icsText: string,
  ownAddresses: string[],
  fallbackAddress: string,
  response: InviteReplyResponse,
  comment?: string,
): { ics: string; organizer: EmailAddress; attendee: string; summary: string } {
  const src = parseIcs(icsText);
  // Derselbe Termin/Organisator wie in der Anzeige (parseInvite)
  const vevent = inviteEvent(src);
  if (!vevent) throw new Error('Einladung enthält keinen Termin');
  if (String(src.getFirstPropertyValue('method') ?? '').toUpperCase() !== 'REQUEST') throw new Error('Die Nachricht ist keine Einladung (METHOD:REQUEST)');
  const organizer = inviteOrganizer(vevent);
  if (!organizer) throw new Error('Einladung enthält keinen gültigen Organisator');
  const orgProp = vevent.getFirstProperty('organizer')!;

  const own = new Set(ownAddresses.map((a) => a.toLowerCase()));
  const mailtoOf = (p: InstanceType<typeof ICAL.Property>) => {
    const v = p.getFirstValue();
    return typeof v === 'string' ? v.replace(/^mailto:/i, '').toLowerCase() : '';
  };
  const match = vevent.getAllProperties('attendee').find((p) => own.has(mailtoOf(p)));
  const attendeeAddr = match ? mailtoOf(match) : fallbackAddress;
  const partstat = { accept: 'ACCEPTED', tentative: 'TENTATIVE', decline: 'DECLINED' }[response];

  const cal = new ICAL.Component(['vcalendar', [], []]);
  cal.addPropertyWithValue('prodid', '-//Kuvert//DE');
  cal.addPropertyWithValue('version', '2.0');
  cal.addPropertyWithValue('method', 'REPLY');
  const clone = <T extends { toJSON(): unknown }>(x: T) => JSON.parse(JSON.stringify(x.toJSON()));
  for (const tz of src.getAllSubcomponents('vtimezone')) cal.addSubcomponent(new ICAL.Component(clone(tz)));

  const out = new ICAL.Component('vevent');
  for (const name of ['uid', 'sequence', 'recurrence-id', 'dtstart', 'dtend', 'duration', 'summary']) {
    const p = vevent.getFirstProperty(name);
    if (p) out.addProperty(new ICAL.Property(clone(p)));
  }
  out.addPropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(), true));
  out.addProperty(new ICAL.Property(clone(orgProp)));
  const att = new ICAL.Property('attendee');
  att.setValue(`mailto:${attendeeAddr}`);
  const cn = match?.getParameter('cn');
  if (typeof cn === 'string' && cn) att.setParameter('cn', cn);
  att.setParameter('partstat', partstat);
  out.addProperty(att);
  if (comment?.trim()) out.addPropertyWithValue('comment', comment.trim());
  cal.addSubcomponent(out);

  const summary = String(vevent.getFirstPropertyValue('summary') ?? '');
  return {
    ics: cal.toString(),
    organizer,
    attendee: attendeeAddr,
    summary,
  };
}

/** MIME-Nachricht mit iTIP-Antwort (Text + text/calendar; method=REPLY) */
export async function buildInviteReplyMime(opts: {
  from: EmailAddress;
  to: EmailAddress;
  subject: string;
  text: string;
  ics: string;
  inReplyTo?: string;
  references?: string[];
}): Promise<Buffer> {
  const composer = new MailComposer({
    from: formatAddress(opts.from),
    to: formatAddress(opts.to),
    subject: opts.subject,
    text: opts.text,
    inReplyTo: opts.inReplyTo,
    references: opts.references,
    date: new Date(),
    headers: { 'X-Mailer': 'Kuvert' },
    icalEvent: { method: 'REPLY', content: opts.ics },
  });
  return new Promise<Buffer>((resolve, reject) => composer.compile().build((err, buf) => (err ? reject(err) : resolve(buf))));
}

/** Erkennt S/MIME-Nachrichten anhand der Anhänge/Content-Types. */
/**
 * S/MIME-Art anhand des äußeren Content-Type (inkl. Parameter wie smime-type/protocol).
 * Bei multipart/signed ohne protocol-Parameter (z. B. Gmail-Metadaten) gilt die Mail als signiert,
 * PGP/MIME (application/pgp-signature) dagegen nicht.
 */
export function smimeFromContentType(contentType: string | undefined): SmimeKind | undefined {
  const ct = (contentType ?? '').toLowerCase();
  if (ct.includes('application/pkcs7-mime') || ct.includes('application/x-pkcs7-mime')) {
    return ct.includes('signed-data') ? 'signed' : 'encrypted';
  }
  if (ct.includes('multipart/signed') && !ct.includes('pgp-signature')) return 'signed';
  return undefined;
}

export function looksLikeSmime(msg: Pick<MessageDetail, 'attachments' | 'headers'>): SmimeKind | undefined {
  const ct = (msg.headers?.['content-type'] ?? '').toLowerCase();
  if (ct.includes('application/pkcs7-mime') || ct.includes('application/x-pkcs7-mime')) {
    return ct.includes('signed-data') ? 'signed' : 'encrypted';
  }
  if (ct.includes('multipart/signed') && ct.includes('pkcs7-signature')) return 'signed';
  for (const a of msg.attachments) {
    const t = a.contentType.toLowerCase();
    const n = a.filename.toLowerCase();
    if (t.includes('pkcs7-mime') || n === 'smime.p7m') return 'encrypted';
    if (t.includes('pkcs7-signature') || n === 'smime.p7s') return 'signed';
  }
  return undefined;
}
