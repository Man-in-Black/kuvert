/* ───────────────────────────── Notizen ───────────────────────────── */

import type { TaskMailRef } from './pim';

/** Farben für Notizen (Schlüssel, die Darstellung legt das Frontend fest) */
export const NOTE_COLORS = ['yellow', 'green', 'blue', 'purple', 'pink', 'gray'] as const;
export type NoteColor = (typeof NOTE_COLORS)[number];

/** Eintrag der Notizliste (ohne Inhalt) */
export interface NoteSummary {
  id: string;
  title: string;
  /** Anfang des Textes als Klartext */
  excerpt: string;
  pinned: boolean;
  color: NoteColor | null;
  /** Notiz wurde aus dieser E-Mail angelegt */
  mailRef: TaskMailRef | null;
  createdAt: string;
  updatedAt: string;
}

export interface Note extends NoteSummary {
  /** HTML aus dem Editor */
  content: string;
}

export interface NoteInput {
  title?: string;
  content?: string;
  pinned?: boolean;
  color?: NoteColor | null;
  mailRef?: TaskMailRef | null;
}
