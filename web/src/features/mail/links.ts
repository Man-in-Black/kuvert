/**
 * Öffentliche Helfer für Links in den Mail-Bereich (Benachrichtigungen, Befehlspalette, Suche …).
 * Format: /mail/f/<kontoId>/<b64url(ordnerId)>?m=<b64url(konto)>.<b64url(ordner)>.<b64url(nachricht)>
 */
export function b64url(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(s: string): string {
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return '';
  }
}

export interface MessageLinkRef {
  accountId: string;
  folderId: string;
  id: string;
}

export function encodeMessageRef(r: MessageLinkRef): string {
  return [r.accountId, r.folderId, r.id].map(b64url).join('.');
}

/**
 * Nachrichten-Referenz aus einem Link. Der Link kann von außen kommen (Benachrichtigung, geteilte URL):
 * mit `ownAccounts` werden nur Referenzen auf eigene Konten angenommen – die Konto-ID landet in
 * API-Pfaden.
 */
export function decodeMessageRef(s: string | null, ownAccounts?: { has(accountId: string): boolean }): MessageLinkRef | null {
  if (!s) return null;
  const [a, f, i] = s.split('.').map(fromB64url);
  if (!a || !f || !i) return null;
  if (ownAccounts && !ownAccounts.has(a)) return null;
  return { accountId: a, folderId: f, id: i };
}

export function folderUrl(accountId: string, folderId: string): string {
  return `/mail/f/${encodeURIComponent(accountId)}/${b64url(folderId)}`;
}

/** Link, der den Ordner öffnet und die Nachricht anzeigt */
export function messageUrl(r: MessageLinkRef): string {
  return `${folderUrl(r.accountId, r.folderId)}?m=${encodeMessageRef(r)}`;
}
