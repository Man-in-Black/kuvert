/**
 * HTML-Bereinigung für E-Mail-Inhalte (DOMPurify) und Aufbau des
 * isolierten iframe-Dokuments für die Anzeige.
 */
import DOMPurify from 'dompurify';
import { escapeHtml } from '@/lib/utils';
import { EMOJI_FONT_FACES, EMOJI_FONT_STACK, wrapEmoji } from '@/lib/emoji-font';
import { BLOCKED_IMAGE_ATTR, stripRemoteResources, type RemoteStripOptions } from '@/components/editor/remote-content';

const FORBID_TAGS = ['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'form', 'input', 'button', 'select', 'textarea', 'base', 'meta', 'link', 'noscript', 'portal'];
const FORBID_ATTR = ['action', 'formaction', 'srcdoc', 'ping'];

let hooked = false;
function ensureHooks() {
  if (hooked) return;
  hooked = true;
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') ?? '';
      if (href && !href.startsWith('#')) {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
      }
    }
  });
}

/** Bereinigt ein komplettes Mail-HTML-Dokument (inkl. <style> im <head>). */
export function sanitizeDocument(html: string): Document {
  ensureHooks();
  const clean = DOMPurify.sanitize(html, {
    WHOLE_DOCUMENT: true,
    FORBID_TAGS,
    FORBID_ATTR,
    ADD_TAGS: ['style'],
    ADD_ATTR: ['target'],
    ALLOW_DATA_ATTR: true,
    ALLOW_UNKNOWN_PROTOCOLS: false,
  }) as unknown as string;
  return new DOMParser().parseFromString(String(clean), 'text/html');
}

/**
 * Bereinigt ein HTML-Fragment (für Zitate, KI-Ausgaben …). Fremde Inhalte dürfen das interne
 * Platzhalter-Attribut des Editors (BLOCKED_IMAGE_ATTR) nicht mitbringen – es würde dort als
 * Bildadresse gelten (s. parseImageSrc in components/editor/extensions.ts).
 */
export function sanitizeFragment(html: string): string {
  ensureHooks();
  return String(
    DOMPurify.sanitize(html, {
      FORBID_TAGS: [...FORBID_TAGS, 'style'],
      FORBID_ATTR: [...FORBID_ATTR, BLOCKED_IMAGE_ATTR],
      ALLOW_DATA_ATTR: true,
    }),
  );
}

const AI_TAGS = ['p', 'br', 'ul', 'ol', 'li', 'strong', 'em', 'b', 'i', 'u', 'a', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'code', 'pre', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption'];
const AI_HREF = /^(?:https?:\/\/|mailto:)/i;

/**
 * Enger Sanitizer für KI-Ausgaben, die in die App-DOM oder in den Composer gelangen.
 * Die KI verarbeitet fremde Mailinhalte (Prompt-Injection) – daher nur einfache
 * Textauszeichnung: keine Bilder (Tracking/Exfiltration über URLs), kein style/class/id
 * (Überlagerung der App-Oberfläche), Links nur http(s) und mailto.
 */
export function sanitizeAiHtml(html: string): string {
  ensureHooks();
  const body = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: AI_TAGS,
    ALLOWED_ATTR: ['href', 'colspan', 'rowspan'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    // Kein ALLOWED_URI_REGEXP: DOMPurify prüft damit auch Nicht-URL-Attribute (colspan="2" fiele weg) –
    // href wird stattdessen unten streng geprüft
    RETURN_DOM: true,
  }) as unknown as HTMLElement;
  body.querySelectorAll('a').forEach((a) => {
    const href = (a.getAttribute('href') ?? '').trim();
    if (!AI_HREF.test(href)) {
      a.removeAttribute('href');
      a.removeAttribute('target');
      a.removeAttribute('rel');
    }
  });
  return body.innerHTML;
}

/** Enthält das HTML externe Ressourcen (Bilder, Hintergründe, CSS-URLs)? */
export function hasRemoteContent(html: string): boolean {
  return /(src|background|poster)\s*=\s*["']?\s*(https?:)?\/\/|url\(\s*["']?\s*(https?:)?\/\//i.test(html);
}

/**
 * Entfernt externe Bilder/Hintergründe/Stile aus (bereits bereinigtem) HTML – für Inhalte, die in den
 * Editor (App-DOM, keine iframe-CSP) übernommen werden, solange „Externe Inhalte blockieren“ gilt.
 * Jede URL wird so aufgelöst, wie der Browser es täte (s. stripRemoteResources); erlaubt bleiben nur
 * data:, cid:, blob: und die eigene Origin. Bilder werden durch einen Textplatzhalter ersetzt.
 */
export function stripRemoteContent(html: string, keepImage?: RemoteStripOptions['keepImage']): { html: string; removed: number } {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const removed = stripRemoteResources(doc.body, { images: 'placeholder', keepImage });
  // Internes Platzhalter-Attribut des Editors aus übernommenen Inhalten entfernen (auch mit lokaler Adresse)
  const marked = doc.body.querySelectorAll(`[${BLOCKED_IMAGE_ATTR}]`);
  marked.forEach((el) => el.removeAttribute(BLOCKED_IMAGE_ATTR));
  return { html: removed || marked.length ? doc.body.innerHTML : html, removed };
}

export interface MailDocOptions {
  allowRemote: boolean;
  /** cid → URL der Inline-Anlage */
  cidMap?: Map<string, string>;
  /** Hintergrund weiß erzwingen (Lesbarkeit im Dunkelmodus) */
  extraCss?: string;
}

function normalizeCid(v: string): string {
  try {
    v = decodeURIComponent(v);
  } catch {
    /* kein gültiges Percent-Encoding */
  }
  return v.replace(/^<|>$/g, '').toLowerCase();
}

/** Baut das srcdoc für den sandboxed iframe */
export function buildMailSrcDoc(html: string, opts: MailDocOptions): string {
  const doc = sanitizeDocument(html);

  if (opts.cidMap) {
    // „CID:“ in Großbuchstaben und percent-kodierte Content-IDs (RFC 2392) kommen in der Praxis vor
    doc.querySelectorAll<HTMLElement>('[src^="cid:" i], [background^="cid:" i]').forEach((el) => {
      for (const attr of ['src', 'background']) {
        const v = el.getAttribute(attr)?.trim();
        if (v?.toLowerCase().startsWith('cid:')) {
          const url = opts.cidMap!.get(normalizeCid(v.slice(4)));
          if (url) el.setAttribute(attr, url);
        }
      }
    });
  }

  wrapEmoji(doc, 'kuvert-emoji');

  const imgSrc = opts.allowRemote ? "'self' data: blob: https: http:" : "'self' data: blob:";
  const styleSrc = opts.allowRemote ? "'unsafe-inline' https: http:" : "'unsafe-inline'";
  // 'self' für die mitgelieferte Emoji-Schrift
  const fontSrc = opts.allowRemote ? "'self' data: https:" : "'self' data:";
  const csp = `default-src 'none'; img-src ${imgSrc}; style-src ${styleSrc}; font-src ${fontSrc}; media-src ${imgSrc};`;

  const head = doc.head;
  const meta = doc.createElement('meta');
  meta.setAttribute('http-equiv', 'Content-Security-Policy');
  meta.setAttribute('content', csp);
  head.prepend(meta);
  const charset = doc.createElement('meta');
  charset.setAttribute('charset', 'utf-8');
  head.prepend(charset);
  const base = doc.createElement('base');
  base.setAttribute('target', '_blank');
  head.appendChild(base);
  const style = doc.createElement('style');
  style.textContent = `
    html { background: #ffffff; color: #1f2328; }
    /* Der Rahmen wächst mit dem Inhalt – Höhen relativ zum Fenster (height:100%, 100vh)
       würden die Messung verfälschen bzw. den Rahmen endlos wachsen lassen. */
    html, body { height: auto !important; min-height: 0 !important; }
    body { margin: 0; padding: 16px; font-family: -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; }
    img { max-width: 100%; height: auto; }
    table { max-width: 100%; }
    pre { white-space: pre-wrap; }
    blockquote { margin: 0 0 0 .8ex; border-left: 2px solid #d0d7de; padding-left: 1ex; color: #57606a; }
    a { color: #0969da; }
    ${EMOJI_FONT_FACES}
    .kuvert-emoji { font-family: ${EMOJI_FONT_STACK} !important; }
    ${opts.extraCss ?? ''}
  `;
  head.prepend(style);
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}

/** Text → HTML mit klickbaren Links */
export function linkifyText(text: string): string {
  const escaped = escapeHtml(text);
  return escaped.replace(
    /\b((?:https?:\/\/|www\.)[^\s<]+[^\s<.,;:!?)\]'"])/gi,
    (m) => `<a href="${m.startsWith('www.') ? 'https://' + m : m}" target="_blank" rel="noopener noreferrer">${m}</a>`,
  );
}

/** HTML → Klartext (für KI-Kontext, Plaintext-Modus) */
export function htmlToPlain(html: string): string {
  const doc = new DOMParser().parseFromString(sanitizeFragment(html), 'text/html');
  doc.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
  doc.querySelectorAll('p, div, li, tr, h1, h2, h3, h4, blockquote').forEach((el) => el.append('\n'));
  return (doc.body.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
}
