import type { FastifyReply } from 'fastify';
import type { z } from 'zod';
import { BadRequestError } from '../core/errors.js';

export function parse<T extends z.ZodTypeAny>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data);
  if (!r.success) {
    const first = r.error.issues[0];
    throw new BadRequestError(`Ungültige Eingabe${first ? `: ${first.path.join('.')} – ${first.message}` : ''}`, r.error.issues);
  }
  return r.data;
}

export function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function decodeCursor<T>(cursor: string | undefined): T | undefined {
  if (!cursor) return undefined;
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as T;
  } catch {
    throw new BadRequestError('Ungültiger Cursor');
  }
}

/**
 * Typen, die inline (im Browser) angezeigt werden dürfen – nur exakte Treffer. SVG, HTML,
 * XML & Co. fehlen bewusst: Sie können Skripte enthalten.
 */
const INLINE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/pjpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/apng',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'application/pdf',
  'audio/mpeg',
  'audio/mp3',
  'audio/x-m4a',
  'audio/mp4',
  'audio/aac',
  'audio/ogg',
  'audio/opus',
  'audio/wav',
  'audio/x-wav',
  'audio/webm',
  'audio/flac',
  'video/mp4',
  'video/webm',
  'video/ogg',
  'video/quicktime',
]);

/**
 * Normalisiert einen Content-Type auf den reinen Medientyp ("typ/untertyp") ohne Parameter.
 * Mehrere Typen (Komma), Leerzeichen im Typ oder ungültige Zeichen → undefined.
 */
export function parseMediaType(contentType: string | undefined): string | undefined {
  const type = (contentType ?? '').split(';', 1)[0]!.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(type) ? type : undefined;
}

/**
 * Liefert eine Datei aus. Nur Typen aus INLINE_TYPES dürfen inline angezeigt werden und
 * behalten ihren Content-Type; alles andere wird als application/octet-stream heruntergeladen.
 * Standardmäßig nicht zwischenspeichern (Anhänge sind vertraulich, z. B. bei gemeinsam
 * genutzten Rechnern); `cacheSeconds` nur für unkritische Inhalte wie Profilbilder.
 */
export function sendFile(
  reply: FastifyReply,
  file: { filename: string; contentType: string; data: Buffer },
  inline = false,
  opts: { cacheSeconds?: number } = {},
) {
  const type = parseMediaType(file.contentType);
  const allowed = !!type && INLINE_TYPES.has(type);
  const safeInline = inline && allowed;
  const ct = allowed ? type : 'application/octet-stream';
  const encoded = encodeURIComponent(file.filename || 'datei');
  const ascii = (file.filename || 'datei').replace(/[^\x20-\x7e]|["\\]/g, '_');
  reply
    .header('Content-Type', ct)
    .header('Content-Disposition', `${safeInline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encoded}`)
    .header('X-Content-Type-Options', 'nosniff')
    // PDF-Viewer der Browser funktionieren nicht in einer CSP-Sandbox → für PDFs ohne sandbox
    .header(
      'Content-Security-Policy',
      safeInline && ct === 'application/pdf'
        ? "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; object-src 'self'"
        : "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'",
    )
    .header('Cache-Control', opts.cacheSeconds ? `private, max-age=${Math.floor(opts.cacheSeconds)}` : 'private, no-store');
  return reply.send(file.data);
}

/** Führt Aufgaben parallel aus und sammelt Fehler pro Konto, statt komplett zu scheitern. */
export async function settleByAccount<T, A extends { id: string; name: string } = { id: string; name: string }>(
  accounts: A[],
  fn: (acc: A) => Promise<T>,
): Promise<{ results: { accountId: string; value: T }[]; errors: { accountId: string; account: string; message: string }[] }> {
  const settled = await Promise.allSettled(accounts.map((a) => fn(a)));
  const results: { accountId: string; value: T }[] = [];
  const errors: { accountId: string; account: string; message: string }[] = [];
  settled.forEach((s, i) => {
    const acc = accounts[i]!;
    if (s.status === 'fulfilled') results.push({ accountId: acc.id, value: s.value });
    else errors.push({ accountId: acc.id, account: acc.name, message: (s.reason as Error)?.message ?? String(s.reason) });
  });
  return { results, errors };
}
