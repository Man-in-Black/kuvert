/**
 * Knopf „Als Notiz speichern“ in der Nachrichtenansicht: legt eine Notiz mit Betreff als Titel,
 * Absender/Datum und dem Text der Mail an und merkt sich die Mail (Link zurück).
 */
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { NotebookPen } from 'lucide-react';
import { IconButton } from '@/components/ui';
import { errorMessage } from '@/lib/api';
import type { MessageExtensionProps } from '@/features/mail/extension-types';
import { cleanSubject, mailSource } from '@/features/mail/mail-source';
import { applyNote, createNote } from './api';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Klartext → Absätze (Leerzeile trennt, einfacher Umbruch wird <br>) */
function textToHtml(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

export function MailNoteAction({ accountId, folderId, message }: MessageExtensionProps) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const src = mailSource(accountId, folderId, message);
    const date = message.date ? new Date(message.date).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' }) : '';
    const meta = [src.fromLabel && `Von: ${src.fromLabel}`, date && `Datum: ${date}`].filter(Boolean).map(esc).join('<br>');
    const content = `${meta ? `<p>${meta}</p>` : ''}${textToHtml(src.excerpt(50_000))}`;
    setBusy(true);
    try {
      const n = await createNote({ title: cleanSubject(src.subject), content, mailRef: src.ref });
      applyNote(qc, n);
      toast.success('Als Notiz gespeichert', {
        action: { label: 'Öffnen', onClick: () => navigate(`/notes?id=${encodeURIComponent(n.id)}`) },
      });
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <IconButton label="Als Notiz speichern" size="icon-sm" disabled={busy} onClick={() => void save()}>
      <NotebookPen className="h-4 w-4" />
    </IconButton>
  );
}
