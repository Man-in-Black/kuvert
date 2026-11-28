/**
 * TipTap-Erweiterungen für den Mail-Editor.
 */
import { Node, mergeAttributes, type Editor, type Extensions } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { TextStyle, Color, FontFamily, FontSize } from '@tiptap/extension-text-style';
import { Highlight } from '@tiptap/extension-highlight';
import { TextAlign } from '@tiptap/extension-text-align';
import { Image, type ImageOptions } from '@tiptap/extension-image';
import { Table, TableRow, TableHeader, TableCell } from '@tiptap/extension-table';
import { Placeholder } from '@tiptap/extensions';
import { BLOCKED_IMAGE_ATTR, BLOCKED_IMAGE_PLACEHOLDER, isEditorImageAllowed, remoteImageHref, type TrustedImages } from './remote-content';

/**
 * Signatur-Block: <div data-signature="true">…</div>.
 * Bleibt beim Bearbeiten erhalten, damit der Composer die Signatur beim
 * Absenderwechsel gezielt austauschen kann.
 */
export const SignatureBlock = Node.create({
  name: 'signatureBlock',
  group: 'block',
  content: 'block+',
  defining: true,
  isolating: false,
  parseHTML() {
    return [{ tag: 'div[data-signature]', priority: 100 }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { 'data-signature': 'true', class: 'kuvert-signature' }), 0];
  },
});

/**
 * Allgemeiner Div-Container (z. B. aus eingefügten HTML-Inhalten), damit
 * Strukturen nicht komplett verloren gehen. Wird nach Signatur geprüft.
 */
export const GenericDiv = Node.create({
  name: 'genericDiv',
  group: 'block',
  content: 'block+',
  parseHTML() {
    return [{ tag: 'div', priority: 10 }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['div', HTMLAttributes, 0];
  },
});

/**
 * Erlaubte CSS-Eigenschaften im style-Attribut von Bildern (Größe, Umfluss, Abstände, Rahmen).
 * Alles andere (position, inset/top/left, z-index, transform, …) wird verworfen – sonst könnte
 * ein Bild aus einer zitierten/bearbeiteten Mail im Editor (App-DOM) über die Oberfläche gelegt werden.
 */
const IMAGE_STYLE_ALLOWED = /^(?:width|height|max-width|max-height|min-width|min-height|float|vertical-align|margin(?:-(?:top|right|bottom|left))?|border(?:-(?:top|right|bottom|left))?(?:-(?:width|style|color))?|border-(?:width|style|color)|border(?:-(?:top|bottom)-(?:left|right))?-radius)$/;

/** Filtert ein style-Attribut auf IMAGE_STYLE_ALLOWED; leere Ergebnisse → null */
export function filterImageStyle(style: string | null | undefined): string | null {
  if (!style) return null;
  const el = document.createElement('span');
  el.setAttribute('style', style);
  const out: string[] = [];
  for (let i = 0; i < el.style.length; i++) {
    const prop = el.style.item(i).toLowerCase();
    const value = el.style.getPropertyValue(prop);
    // Keine Werte, die Ressourcen nachladen oder Ausdrücke enthalten
    if (!IMAGE_STYLE_ALLOWED.test(prop) || /url\(|expression\(|image-set\(|var\(/i.test(value)) continue;
    // Negative Ränder könnten das Bild ebenfalls aus dem Editorbereich schieben
    if (prop.startsWith('margin') && /-\s*[\d.]/.test(value)) continue;
    out.push(`${prop}: ${value}${el.style.getPropertyPriority(prop) ? ' !important' : ''}`);
  }
  return out.length ? out.join('; ') : null;
}

interface MailImageOptions extends ImageOptions {
  /**
   * Externe Bilder ohne Einschränkung zulassen (Signatur-/Vorlagen-Editor mit eigenen Inhalten).
   * Sonst nur data:, cid:, blob:, eigene Uploads und in `trusted` freigegebene Adressen
   * – auch für eingefügte Inhalte und Entwürfe fremder Herkunft.
   */
  allowRemote: boolean;
  /** Freigegebene externe Bilder dieser Editor-Instanz */
  trusted: TrustedImages | null;
}

interface ParsedImageSrc {
  src: string;
  /** Adresse des blockierten externen Bildes (src zeigt dann den Platzhalter) */
  remoteSrc: string | null;
}

/**
 * Bildquelle beim Einlesen: erlaubte Quellen bleiben, externe (http/https) werden zu einem
 * Platzhalter mit aufbewahrter Adresse (BLOCKED_IMAGE_ATTR), alles andere wird verworfen (null).
 *
 * BLOCKED_IMAGE_ATTR zählt nur, wenn src fehlt oder der Platzhalter selbst ist (so gibt der Editor
 * es aus). Sonst könnte fremdes HTML ein harmlos angezeigtes Bild mit einer anderen Adresse versehen,
 * die beim Freigeben bzw. Senden (restoreBlockedImages) an die Stelle des Bildes tritt.
 */
function parseImageSrc(el: HTMLElement, allowRemote: boolean, trusted: TrustedImages | null): ParsedImageSrc | null {
  const blocked = el.getAttribute(BLOCKED_IMAGE_ATTR);
  const rawSrc = el.getAttribute('src');
  if (blocked !== null && (rawSrc === null || rawSrc.trim() === '' || rawSrc === BLOCKED_IMAGE_PLACEHOLDER)) {
    const href = remoteImageHref(blocked);
    if (!href) return null;
    return isEditorImageAllowed(href, allowRemote, trusted) ? { src: href, remoteSrc: null } : { src: BLOCKED_IMAGE_PLACEHOLDER, remoteSrc: href };
  }
  const src = rawSrc;
  if (isEditorImageAllowed(src, allowRemote, trusted)) return { src: src!, remoteSrc: null };
  const href = remoteImageHref(src);
  return href ? { src: BLOCKED_IMAGE_PLACEHOLDER, remoteSrc: href } : null;
}

/**
 * Bild mit erhaltenen width/height/style-Attributen (style gefiltert, s. filterImageStyle).
 * Nicht freigegebene externe Bilder zeigt der Editor als lokalen Platzhalter (die Adresse bleibt in
 * BLOCKED_IMAGE_ATTR erhalten, s. releaseBlockedImages/restoreBlockedImages); sonstige nicht erlaubte
 * Quellen werden beim Einlesen verworfen und – falls ein Bild auf anderem Weg (JSON, Befehle)
 * hineinkommt – ohne src dargestellt.
 */
const MailImage = Image.extend<MailImageOptions>({
  addOptions() {
    return { ...this.parent!(), allowRemote: false, trusted: null };
  },
  parseHTML() {
    const { allowRemote, trusted } = this.options;
    return (this.parent?.() ?? []).map((rule) => ({
      ...rule,
      getAttrs: (el: HTMLElement) => {
        const prev = rule.getAttrs ? rule.getAttrs(el) : null;
        if (prev === false) return false;
        return parseImageSrc(el, allowRemote, trusted) ? prev : false;
      },
    }));
  },
  addAttributes() {
    const { allowRemote, trusted } = this.options;
    return {
      ...this.parent?.(),
      src: {
        default: null,
        parseHTML: (el) => parseImageSrc(el, allowRemote, trusted)?.src ?? null,
        renderHTML: (attrs) => {
          if (attrs.remoteSrc) return { src: BLOCKED_IMAGE_PLACEHOLDER };
          return isEditorImageAllowed(attrs.src as string | null, allowRemote, trusted) ? { src: attrs.src } : {};
        },
      },
      remoteSrc: {
        default: null,
        parseHTML: (el) => parseImageSrc(el, allowRemote, trusted)?.remoteSrc ?? null,
        renderHTML: (attrs) => {
          const href = remoteImageHref(attrs.remoteSrc as string | null);
          return href ? { [BLOCKED_IMAGE_ATTR]: href } : {};
        },
      },
      width: { default: null },
      height: { default: null },
      style: {
        default: null,
        parseHTML: (el) => filterImageStyle(el.getAttribute('style')),
        renderHTML: (attrs) => {
          const style = filterImageStyle(attrs.style as string | null);
          return style ? { style } : {};
        },
      },
    };
  },
});

/**
 * Blockierte externe Bilder im Editor freigeben und anzeigen. `only`: nur diese Adressen (z. B. bereits
 * freigegebene Signatur-Logos); ohne Angabe alle („Externe Bilder laden“). Liefert die Zahl der Bilder.
 */
export function releaseBlockedImages(editor: Editor, trusted: TrustedImages, only?: (href: string) => boolean): number {
  if (editor.isDestroyed) return 0;
  const { state } = editor;
  const tr = state.tr;
  let count = 0;
  state.doc.descendants((node, pos) => {
    if (node.type.name !== 'image') return;
    const href = remoteImageHref(node.attrs.remoteSrc as string | null);
    if (!href || (only && !only(href))) return;
    trusted.add([href]);
    tr.setNodeMarkup(pos, undefined, { ...node.attrs, src: href, remoteSrc: null });
    count++;
  });
  if (count) editor.view.dispatch(tr);
  return count;
}

export interface EditorExtensionOptions {
  /** Externe Bilder ohne Einschränkung zulassen (nur für eigene Inhalte wie Signaturen/Vorlagen) */
  allowRemoteImages?: boolean;
  /** Freigegebene externe Bilder dieser Editor-Instanz (Mail-Editor) */
  trustedImages?: TrustedImages | null;
}

export function buildExtensions(placeholder?: string, opts: EditorExtensionOptions = {}): Extensions {
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3] },
      link: {
        openOnClick: false,
        autolink: true,
        defaultProtocol: 'https',
        HTMLAttributes: { rel: 'noopener noreferrer', target: '_blank' },
      },
    }),
    TextStyle,
    Color,
    FontFamily,
    FontSize,
    Highlight.configure({ multicolor: true }),
    TextAlign.configure({ types: ['heading', 'paragraph'] }),
    MailImage.configure({ inline: true, allowBase64: true, allowRemote: !!opts.allowRemoteImages, trusted: opts.trustedImages ?? null }),
    Table.configure({ resizable: false, HTMLAttributes: { class: 'kuvert-table' } }),
    TableRow,
    TableHeader,
    TableCell,
    SignatureBlock,
    GenericDiv,
    Placeholder.configure({ placeholder: placeholder ?? 'Nachricht schreiben …' }),
  ];
}
