/**
 * Typen der BookStack-Anbindung: Wiki durchsuchen und lesen, Seitenlinks in Mails einfügen
 * und das Wiki als Quelle für den KI-Chat.
 */

export interface BookStackAdminConfig {
  enabled: boolean;
  /** Standard-URL von BookStack, z. B. https://wiki.example.com */
  baseUrl: string;
}

export interface BookStackUserConfig {
  enabled: boolean;
  configured: boolean;
  /** Effektive URL (eigene oder Standard) */
  baseUrl: string | null;
  /** Eigene URL (überschreibt Standard) */
  overrideUrl: string | null;
  defaultBaseUrl: string | null;
  /** Token-ID (nicht geheim, zur Wiedererkennung) */
  tokenId: string | null;
}

export type BookStackItemType = 'page' | 'chapter' | 'book' | 'bookshelf';

/** Suchtreffer oder Eintrag einer Liste */
export interface BookStackItem {
  id: number;
  type: BookStackItemType;
  name: string;
  /** Adresse in BookStack */
  url: string;
  /** Trefferausschnitt (reiner Text) */
  snippet: string | null;
  /** Buch, in dem die Seite bzw. das Kapitel liegt */
  bookId: number | null;
  bookName: string | null;
  chapterId: number | null;
  tags: { name: string; value: string }[];
  updatedAt: string | null;
}

export interface BookStackSearchResult {
  total: number;
  page: number;
  pageSize: number;
  results: BookStackItem[];
}

export interface BookStackBook {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  url: string;
  updatedAt: string | null;
}

/** Inhalt eines Buchs: Kapitel mit Seiten und Seiten ohne Kapitel, jeweils in Buchreihenfolge */
export interface BookStackBookContents {
  book: BookStackBook;
  chapters: { id: number; name: string; url: string; pages: BookStackPageRef[] }[];
  pages: BookStackPageRef[];
}

export interface BookStackPageRef {
  id: number;
  name: string;
  url: string;
  draft?: boolean;
  updatedAt: string | null;
}

export interface BookStackPage {
  id: number;
  name: string;
  url: string;
  bookId: number;
  bookName: string | null;
  chapterId: number | null;
  chapterName: string | null;
  /** Gerendertes HTML aus BookStack (im Browser noch bereinigen) */
  html: string;
  tags: { name: string; value: string }[];
  updatedAt: string | null;
  updatedBy: string | null;
}
