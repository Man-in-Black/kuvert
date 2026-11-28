/**
 * Externe Ressourcen in Inhalten, die im App-DOM landen (Editor, Zitate, Archiv-Weiterleitung).
 *
 * Dort greift keine iframe-CSP: Jedes externe Bild würde sofort geladen und dem fremden Server
 * IP-Adresse und Lesezeitpunkt verraten (bei verschlüsselten Nachrichten: EFAIL-Exfiltration).
 * Geprüft wird daher nicht per Muster („beginnt mit http“), sondern so, wie der Browser die URL
 * tatsächlich auflöst – `\\evil/x.png`, `/\evil/x`, `ht<Zeilenumbruch>tps://…` oder `http:evil/…`
 * sind für den Browser ebenfalls externe Adressen.
 */

/** Protokolle, die nichts nachladen bzw. nur lokale Daten referenzieren */
const LOCAL_PROTOCOLS = new Set(['data:', 'cid:', 'blob:']);

/**
 * Darf diese URL im App-DOM geladen werden? Erlaubt sind nur data:, cid:, blob: und die eigene
 * Origin (Uploads unter /api/…). Alles, was sich nicht auflösen lässt, gilt als extern.
 */
export function isLocalResourceUrl(value: string | null | undefined, base: string = document.baseURI): boolean {
  if (value == null) return true;
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return false;
  }
  if (LOCAL_PROTOCOLS.has(url.protocol)) return true;
  return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === window.location.origin;
}

/**
 * srcset: jede Bildquelle prüfen. Das Aufteilen an Kommas ist bewusst gröber als der Browser
 * (data:-URLs enthalten Kommas) – es erzeugt höchstens zusätzliche Teilstücke, die dann ebenfalls
 * lokal sein müssen; der Anfang jeder echten Kandidaten-URL ist immer ein eigenes Teilstück.
 */
export function isLocalSrcset(value: string | null | undefined, base: string = document.baseURI): boolean {
  if (!value) return true;
  return value.split(',').every((part) => isLocalResourceUrl(part.trim().split(/\s+/)[0] ?? '', base));
}

/* ───────────────────────────── CSS ───────────────────────────── */

/** CSS-Funktionen bzw. At-Regeln, über die Ressourcen geladen werden können */
const CSS_RESOURCE = /(?:url|image-set|image|cross-fade|src)\s*\(|@import/i;

/**
 * Entfernt Kommentare und löst CSS-Escapes auf (`u\72 l(` ist für den Browser `url(`).
 * Ergebnis nur zur Prüfung – nicht wieder als CSS verwenden.
 */
export function decodeCss(s: string): string {
  return s
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '')
    .replace(/\\(?:([0-9a-f]{1,6})[ \t\n\r\f]?|(\r\n|[\s\S]))/gi, (_m, hex: string | undefined, ch: string | undefined) => {
      if (hex) {
        const cp = parseInt(hex, 16);
        return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '�';
      }
      // Escapter Zeilenumbruch = Fortsetzungszeile
      return ch === undefined || /^[\r\n\f]/.test(ch) ? '' : ch;
    });
}

const CSS_URL_FN = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]*))\s*\)/gi;

/**
 * Lädt dieser CSS-Text (Deklarationswert, style-Attribut oder Stylesheet) nichts von außen?
 * Erlaubt sind nur url(…) mit lokalen Adressen (data:, cid:, blob:, eigene Origin); jede andere
 * Ressourcen-Funktion (image-set, image, cross-fade, @import …) oder eine nicht eindeutig
 * zerlegbare url() gilt als extern.
 */
export function isLocalCss(css: string | null | undefined, base: string = document.baseURI): boolean {
  if (!css) return true;
  const decoded = decodeCss(css);
  if (!CSS_RESOURCE.test(decoded)) return true;
  let allLocal = true;
  const rest = decoded.replace(CSS_URL_FN, (_m, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
    if (!isLocalResourceUrl(dq ?? sq ?? bare ?? '', base)) allLocal = false;
    return '';
  });
  return allLocal && !CSS_RESOURCE.test(rest);
}

/**
 * Bereinigt das style-Attribut eines Elements: Deklarationen, die externe Ressourcen laden
 * könnten, werden entfernt (geprüft über das CSSOM, also nach dem Parsen durch den Browser).
 * Liefert true, wenn etwas entfernt wurde.
 */
export function stripRemoteStyle(el: Element, base: string = document.baseURI): boolean {
  const raw = el.getAttribute('style');
  if (!raw || isLocalCss(raw, base)) return false;
  const style = (el as HTMLElement).style as CSSStyleDeclaration | undefined;
  if (!style) {
    el.removeAttribute('style');
    return true;
  }
  const remote: string[] = [];
  for (let i = 0; i < style.length; i++) {
    const prop = style.item(i);
    if (!isLocalCss(style.getPropertyValue(prop), base)) remote.push(prop);
  }
  for (const prop of remote) style.removeProperty(prop);
  // Im Zweifel (z. B. vom CSSOM nicht aufgezählte Reste) das ganze Attribut entfernen
  const rebuilt = el.getAttribute('style');
  if (!rebuilt?.trim() || !isLocalCss(rebuilt, base)) el.removeAttribute('style');
  return true;
}

/* ───────────────────────────── Elemente ───────────────────────────── */

/**
 * Attribut, in dem der Mail-Editor die Adresse eines blockierten externen Bildes aufbewahrt
 * (das Bild selbst zeigt dann einen lokalen Platzhalter). Wird es freigegeben bzw. die Nachricht
 * gesendet, wird die Adresse wieder zur Bildquelle – sie ist also wie src zu behandeln.
 */
export const BLOCKED_IMAGE_ATTR = 'data-kuvert-remote-src';

/** Attribute, über die Elemente Ressourcen laden (bzw. die Lazy-Load-Skripte auswerten) */
const URL_ATTRS = new Set(['src', 'background', 'poster', 'lowsrc', 'dynsrc', 'data-src', 'xlink:href', BLOCKED_IMAGE_ATTR]);
const SRCSET_ATTRS = new Set(['srcset', 'imagesrcset', 'data-srcset']);
/**
 * Reine Textattribute, die nie als CSS ausgewertet werden – dort ist z. B. „image(1)“ harmloser Text.
 * Alle übrigen Attribute werden auf CSS-Ressourcen (url(…) usw.) geprüft: SVG-Präsentationsattribute
 * (fill, stroke, filter, mask, clip-path, marker-*, cursor …) und SMIL-Werte (to, from, by, values)
 * werden vom Browser als CSS gelesen und laden url(…) nach.
 */
const TEXT_ATTRS = new Set(['alt', 'title', 'class', 'id', 'name', 'lang', 'dir', 'role', 'rel', 'target', 'width', 'height']);
/** SMIL-Animationen: können Attribute (auch href) nachträglich auf externe Adressen setzen */
const SMIL_TAGS = new Set(['set', 'animate', 'animatecolor', 'animatemotion', 'animatetransform', 'discard']);
const SMIL_VALUE_ATTRS = ['to', 'from', 'by', 'values'];
/** Elemente, die in übernommenen Inhalten nie etwas zu suchen haben (lädt bzw. verändert URL-Auflösung) */
const DROP_TAGS = 'script, iframe, frame, frameset, object, embed, applet, link, base, portal, meta';

export interface RemoteStripOptions {
  /** Externe <img>: durch Textplatzhalter ersetzen (Editor) oder nur src entfernen (Anzeige) */
  images: 'placeholder' | 'strip-src';
  base?: string;
  /**
   * Externes Bild trotzdem behalten (z. B. Logo der eigenen Signatur außerhalb von Zitaten).
   * `href` ist die aufgelöste Adresse.
   */
  keepImage?: (img: Element, href: string) => boolean;
}

/**
 * CSS-Text eines <style>-Elements, wie der Browser ihn auswertet: nur die direkten Textknoten
 * („child text content“). Bei SVG-<style> (Fremdinhalt) können Kindelemente entstehen, deren Text
 * textContent mitzählen würde – das Ergebnis gälte dann für einen anderen Text als den geprüften.
 */
function styleText(el: Element): string {
  let css = '';
  for (const n of Array.from(el.childNodes)) if (n.nodeType === 3) css += n.nodeValue ?? '';
  return css;
}

/** Elemente unterhalb von `root` einschließlich `root` selbst (z. B. <body background=…>) */
function elementsOf(root: ParentNode): Element[] {
  const list = Array.from(root.querySelectorAll('*'));
  return (root as Node).nodeType === 1 ? [root as Element, ...list] : list;
}

/** SMIL-Animation, die ein URL-Attribut (href, src …) auf eine nicht lokale Adresse setzen kann? */
function isRemoteSmil(el: Element, base: string): boolean {
  const target = (el.getAttribute('attributeName') ?? '').trim().toLowerCase();
  const urlTarget = URL_ATTRS.has(target) || target === 'href' || target.endsWith(':href') || SRCSET_ATTRS.has(target);
  const cssTarget = target === 'style';
  if (!urlTarget && !cssTarget) return false;
  return SMIL_VALUE_ATTRS.some((a) => {
    const v = el.getAttribute(a);
    if (v == null) return false;
    // values: durch Semikolon getrennte Liste
    const parts = a === 'values' ? v.split(';') : [v];
    return parts.some((p) => (urlTarget ? !isLocalResourceUrl(p.trim(), base) : !isLocalCss(p, base)));
  });
}

/**
 * Entfernt externe Ressourcen in `root` (Attribute, Inline-Stile, <style>, SMIL) – einschließlich
 * des Wurzelelements selbst. Liefert die Zahl entfernter Inhalte.
 */
export function stripRemoteResources(root: ParentNode, opts: RemoteStripOptions): number {
  const base = opts.base ?? document.baseURI;
  const doc = (root as Node).ownerDocument ?? (root as Document);
  let removed = 0;

  root.querySelectorAll(DROP_TAGS).forEach((el) => {
    el.remove();
    removed++;
  });

  root.querySelectorAll('style').forEach((el) => {
    // <style> mit Kindelementen (SVG-Fremdinhalt) ist nicht eindeutig prüfbar → entfernen
    if (el.children.length > 0 || !isLocalCss(styleText(el), base)) {
      el.remove();
      removed++;
    }
  });

  for (const el of elementsOf(root)) {
    if (el !== root && !(root as Node).contains(el)) continue; // bereits mit einem Vorfahren entfernt
    const tag = el.localName.toLowerCase();
    if (SMIL_TAGS.has(tag) && isRemoteSmil(el, base)) {
      removed++;
      if (el !== root) {
        el.remove();
        continue;
      }
      for (const a of SMIL_VALUE_ATTRS) el.removeAttribute(a);
    }
    if (tag === 'img' && !isLocalResourceUrl(el.getAttribute('src'), base)) {
      const href = resolve(el.getAttribute('src') ?? '', base);
      if (!(href && opts.keepImage?.(el, href))) {
        if (opts.images === 'placeholder' && el !== root && el.parentNode) {
          const alt = (el.getAttribute('alt') ?? '').trim();
          el.replaceWith(doc.createTextNode(alt ? `[Bild: ${alt}]` : '[Bild]'));
          removed++;
          continue;
        }
        el.removeAttribute('src');
        el.removeAttribute('srcset');
        removed++;
      }
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name === 'style') continue; // s. stripRemoteStyle (CSSOM)
      // Bereits geprüftes und behaltenes eigenes Bild
      if (name === 'src' && tag === 'img') continue;
      let local = true;
      if (SRCSET_ATTRS.has(name)) local = isLocalSrcset(attr.value, base);
      // href lädt bei SVG (<image>, <use>, <feImage>) – bei Links (<a>, <area>) nur beim Anklicken
      else if (URL_ATTRS.has(name) || name.endsWith(':href') || (name === 'href' && tag !== 'a' && tag !== 'area'))
        local = isLocalResourceUrl(attr.value, base);
      else if (name === 'href') local = true;
      // Alle anderen Attribute: CSS-Ressourcen (fill="url(…)", SMIL to="url(…)" …)
      else if (!TEXT_ATTRS.has(name) && !name.startsWith('aria-')) local = isLocalCss(attr.value, base);
      if (!local) {
        el.removeAttribute(attr.name);
        removed++;
      }
    }
    if (el.hasAttribute('style') && stripRemoteStyle(el, base)) removed++;
  }
  return removed;
}

/* ───────────────────────────── Vertrauenswürdige Bilder ───────────────────────────── */

function resolve(src: string, base: string = document.baseURI): string | null {
  try {
    return new URL(src, base).href;
  } catch {
    return null;
  }
}

/** Aufgelöste http(s)-Adresse eines externen Bildes – sonst null (lokal, ungültig, javascript: …) */
export function remoteImageHref(src: string | null | undefined): string | null {
  if (!src || isLocalResourceUrl(src)) return null;
  const href = resolve(src);
  return href && /^https?:/i.test(href) ? href : null;
}

/** Externe Bildadressen in einem HTML-Text (ohne lokale) */
export function remoteImageUrls(html: string | null | undefined): string[] {
  if (!html || !/<img/i.test(html)) return [];
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const out: string[] = [];
  doc.querySelectorAll('img[src]').forEach((img) => {
    const href = remoteImageHref(img.getAttribute('src'));
    if (href) out.push(href);
  });
  return out;
}

/**
 * Externe Bilder, die der Nutzer selbst eingebracht bzw. ausdrücklich freigegeben hat
 * (Signatur-Logos, Vorlagen, „Externe Bilder laden“, Zitat mit erlaubten externen Inhalten).
 * Je Editor-Instanz (Composer) – eine Freigabe in einem Entwurf gilt nicht für andere.
 */
export class TrustedImages {
  private readonly urls = new Set<string>();

  /** Externe Bilder dieses HTML (bzw. diese Adressen) freigeben */
  add(htmlOrUrls: string | readonly string[] | null | undefined): void {
    if (!htmlOrUrls) return;
    const urls = typeof htmlOrUrls === 'string' ? remoteImageUrls(htmlOrUrls) : htmlOrUrls;
    for (const u of urls) {
      const href = resolve(u);
      if (href) this.urls.add(href);
    }
  }

  has(src: string | null | undefined): boolean {
    if (!src) return false;
    const href = resolve(src);
    return !!href && this.urls.has(href);
  }
}

/**
 * Darf der Editor diese Bildquelle anzeigen? `allowRemote`: Editor ohne Einschränkung (eigene Inhalte);
 * sonst nur lokale und in `trusted` freigegebene Adressen.
 */
export function isEditorImageAllowed(src: string | null | undefined, allowRemote: boolean, trusted?: TrustedImages | null): boolean {
  if (!src) return false;
  if (allowRemote || isLocalResourceUrl(src)) return true;
  return !!trusted?.has(src);
}

/** Lokaler Platzhalter für blockierte externe Bilder im Editor (lädt nichts) */
export const BLOCKED_IMAGE_PLACEHOLDER =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="64" viewBox="0 0 96 64"><rect x=".5" y=".5" width="95" height="63" rx="4" fill="#f1f5f9" stroke="#94a3b8" stroke-dasharray="4 3"/><path d="M30 44l12-14 9 10 6-6 9 10z" fill="#94a3b8"/><circle cx="60" cy="24" r="4" fill="#94a3b8"/></svg>',
  );

/**
 * Vor dem Speichern/Senden: blockierte externe Bilder wieder mit ihrer ursprünglichen Adresse
 * ausgeben (nicht anzeigen heißt nicht entfernen – der Entwurf bzw. die Nachricht bleibt vollständig).
 */
export function restoreBlockedImages(html: string): string {
  if (!html.includes(BLOCKED_IMAGE_ATTR)) return html;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll(`img[${BLOCKED_IMAGE_ATTR}]`).forEach((img) => {
    const href = remoteImageHref(img.getAttribute(BLOCKED_IMAGE_ATTR));
    img.removeAttribute(BLOCKED_IMAGE_ATTR);
    if (href) img.setAttribute('src', href);
    else img.remove();
  });
  return doc.body.innerHTML;
}

/** Enthält das (Editor-)HTML blockierte externe Bilder? */
export function hasBlockedImages(html: string | null | undefined): boolean {
  return !!html && html.includes(BLOCKED_IMAGE_ATTR);
}
