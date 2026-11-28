/**
 * Automatische Servererkennung über die Thunderbird-ISPDB bzw. die
 * Autoconfig-Datei des Providers (config-v1.1.xml).
 */
import { safeFetch } from '../../core/safe-fetch.js';
import type { Security } from './config.js';

export interface AutoconfigResult {
  found: boolean;
  source?: string;
  values: {
    imapHost?: string;
    imapPort?: number;
    imapSecurity?: Security;
    smtpHost?: string;
    smtpPort?: number;
    smtpSecurity?: Security;
    /** Benutzername-Schema: "email" (vollständige Adresse) oder "local" (Teil vor dem @) */
    usernameStyle?: 'email' | 'local';
  };
}

function mapSocket(t: string | undefined): Security | undefined {
  switch ((t ?? '').toUpperCase()) {
    case 'SSL':
      return 'ssl';
    case 'STARTTLS':
      return 'starttls';
    case 'PLAIN':
      return 'none';
    default:
      return undefined;
  }
}

/**
 * Inhalt von <name>…</name> per indexOf (linear). Der frühere Regex `<name>\s*([^<]*?)\s*</name>` brauchte bei
 * langen Leerzeichenfolgen ohne schließendes Tag kubische Zeit – die XML-Datei liefert eine fremde Domain.
 */
function tag(block: string, name: string): string | undefined {
  const lower = block.toLowerCase();
  const open = `<${name.toLowerCase()}>`;
  const start = lower.indexOf(open);
  if (start < 0) return undefined;
  const end = lower.indexOf(`</${name.toLowerCase()}>`, start + open.length);
  if (end < 0) return undefined;
  const value = block.slice(start + open.length, end);
  return value.includes('<') ? undefined : value.trim();
}

interface ServerEntry {
  host?: string;
  port?: number;
  security?: Security;
  username?: string;
}

function parseServers(xml: string, kind: 'incomingServer' | 'outgoingServer', type: string): ServerEntry[] {
  // Linear per indexOf statt Regex mit [\s\S]*? (quadratisch bei vielen öffnenden Tags ohne schließendes)
  const lower = xml.toLowerCase();
  const openTag = `<${kind.toLowerCase()}`;
  const closeTag = `</${kind.toLowerCase()}>`;
  const typeRe = new RegExp(`\\btype=["']${type}["']`, 'i');
  const out: ServerEntry[] = [];
  for (let pos = 0; out.length < 20; ) {
    const start = lower.indexOf(openTag, pos);
    if (start < 0) break;
    const gt = lower.indexOf('>', start);
    if (gt < 0) break;
    const close = lower.indexOf(closeTag, gt);
    if (close < 0) break;
    pos = close + closeTag.length;
    const attrs = xml.slice(start + openTag.length, gt);
    if (attrs.length > 1000 || !typeRe.test(attrs)) continue;
    const block = xml.slice(gt + 1, close);
    out.push({
      host: tag(block, 'hostname'),
      port: Number(tag(block, 'port')) || undefined,
      security: mapSocket(tag(block, 'socketType')),
      username: tag(block, 'username'),
    });
  }
  // SSL bevorzugen, dann STARTTLS, unverschlüsselt zuletzt
  const rank = (s: ServerEntry) => (s.security === 'ssl' ? 0 : s.security === 'starttls' ? 1 : 2);
  return out.filter((s) => s.host).sort((a, b) => rank(a) - rank(b));
}

/**
 * Liest den Antwortrumpf höchstens bis maxBytes: zu große Content-Length wird vorab abgelehnt,
 * sonst wird beim Streamen abgebrochen. Liefert undefined, wenn die Grenze überschritten ist.
 */
async function readLimited(res: Response, maxBytes: number): Promise<Buffer | undefined> {
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

/** Autoconfig-Dateien sind wenige KB groß */
const MAX_XML_BYTES = 1024 * 1024;

async function fetchXml(url: string): Promise<string | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    // Domain stammt vom Benutzer → nur öffentliche Ziele (SSRF-Schutz), auch nach Weiterleitungen
    const res = await safeFetch(url, { signal: controller.signal, headers: { Accept: 'application/xml, text/xml' } });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const buf = await readLimited(res, MAX_XML_BYTES);
    if (!buf) return undefined;
    const text = buf.toString('utf8');
    return text.includes('clientConfig') ? text : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function lookupAutoconfig(email: string): Promise<AutoconfigResult> {
  const domain = email.split('@')[1]?.trim().toLowerCase();
  if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return { found: false, values: {} };
  const local = email.split('@')[0] ?? '';

  const sources = [
    `https://autoconfig.thunderbird.net/v1.1/${encodeURIComponent(domain)}`,
    `https://autoconfig.${domain}/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(email)}`,
    `https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(email)}`,
  ];
  for (const url of sources) {
    const xml = await fetchXml(url);
    if (!xml) continue;
    const imap = parseServers(xml, 'incomingServer', 'imap')[0];
    const smtp = parseServers(xml, 'outgoingServer', 'smtp')[0];
    if (!imap?.host || !smtp?.host) continue;
    const resolve = (h: string) => h.replace(/%EMAILDOMAIN%/gi, domain).replace(/%EMAILLOCALPART%/gi, local);
    return {
      found: true,
      source: new URL(url).host,
      values: {
        imapHost: resolve(imap.host),
        imapPort: imap.port ?? (imap.security === 'ssl' ? 993 : 143),
        imapSecurity: imap.security ?? 'ssl',
        smtpHost: resolve(smtp.host),
        smtpPort: smtp.port ?? (smtp.security === 'ssl' ? 465 : 587),
        smtpSecurity: smtp.security ?? 'starttls',
        usernameStyle: /%EMAILLOCALPART%/i.test(imap.username ?? '') ? 'local' : 'email',
      },
    };
  }
  return { found: false, values: {} };
}
