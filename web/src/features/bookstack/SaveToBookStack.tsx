/**
 * „Als Wiki-Seite ablegen“ in der Nachrichtenansicht: Die Mail wird als neue Seite in BookStack
 * gespeichert – mit Kopf (Von, An, Datum), eingebetteten Bildern und auf Wunsch den Anhängen.
 * Externe Bilder werden entfernt (sonst würden sie beim Lesen der Wiki-Seite nachgeladen).
 */
import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { BookOpen, BookUp } from 'lucide-react';
import type { BookStackSaveResult, MessageDetail } from '@kuvert/shared';
import { api, errorMessage } from '@/lib/api';
import { displayAddress, escapeHtml, formatDateTime, formatSize } from '@/lib/utils';
import { Button, Checkbox, Field, IconButton, Input, Modal, Select, Skeleton } from '@/components/ui';
import type { MessageExtensionProps } from '@/features/mail/extension-types';
import { cleanSubject } from '@/features/mail/mail-source';
import { linkifyText, sanitizeFragment, stripRemoteContent } from '@/features/mail/sanitize';
import { bk, useBookStackBook, useBookStackBooks, useBookStackConfig } from './api';
import { BookStackSetup } from './BookStackSettings';

const LAST_TARGET = 'kuvert.bookstack.lastTarget';

function lastTarget(): { bookId?: number; chapterId?: number } {
  try {
    return JSON.parse(localStorage.getItem(LAST_TARGET) ?? '{}') as { bookId?: number; chapterId?: number };
  } catch {
    return {};
  }
}

function rememberTarget(t: { bookId: number; chapterId?: number }) {
  try {
    localStorage.setItem(LAST_TARGET, JSON.stringify(t));
  } catch {
    /* privater Modus */
  }
}

const normCid = (v: string) => v.replace(/^<|>$/g, '').toLowerCase();

/** Seiteninhalt aus der Mail: Kopf + bereinigter Inhalt; cid:-Bilder bleiben als Verweis für den Server */
function buildHtml(message: MessageDetail, withHeader: boolean): { html: string; cids: Set<string> } {
  let body: string;
  if (message.html?.trim()) {
    body = stripRemoteContent(sanitizeFragment(message.html)).html;
  } else {
    body = `<p>${linkifyText(message.text ?? '').replace(/\n/g, '<br>')}</p>`;
  }
  const cids = new Set<string>();
  for (const m of body.matchAll(/cid:([^"'\s)>]+)/gi)) {
    try {
      cids.add(normCid(decodeURIComponent(m[1]!)));
    } catch {
      cids.add(normCid(m[1]!));
    }
  }
  if (!withHeader) return { html: body, cids };
  const row = (k: string, v: string | undefined) => (v ? `<tr><th style="text-align:left;padding-right:12px">${k}</th><td>${escapeHtml(v)}</td></tr>` : '');
  const list = (a?: { name?: string; address: string }[]) => (a?.length ? a.map((x) => displayAddress(x)).join(', ') : undefined);
  const head = [
    '<table><tbody>',
    row('Von', message.from ? `${message.from.name ? `${message.from.name} ` : ''}<${message.from.address}>` : undefined),
    row('An', list(message.to)),
    row('Cc', list(message.cc)),
    row('Datum', message.date ? formatDateTime(message.date) : undefined),
    row('Betreff', message.subject),
    '</tbody></table><hr>',
  ].join('');
  return { html: head + body, cids };
}

export function SaveToBookStackAction(props: MessageExtensionProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <IconButton label="Als Wiki-Seite ablegen" size="icon-sm" onClick={() => setOpen(true)}>
        <BookUp className="h-4 w-4" />
      </IconButton>
      {open && <SaveDialog {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

function SaveDialog({ accountId, folderId, message, onClose }: MessageExtensionProps & { onClose: () => void }) {
  const qc = useQueryClient();
  const { data: config } = useBookStackConfig();
  const ready = !!config?.configured;
  const books = useBookStackBooks(ready);
  const initial = useMemo(lastTarget, []);
  const [bookId, setBookId] = useState<number | undefined>(initial.bookId);
  const [chapterId, setChapterId] = useState<number | undefined>(initial.chapterId);
  const book = useBookStackBook(bookId, ready);
  const [name, setName] = useState(() => cleanSubject(message.subject || '') || 'E-Mail');
  const [withHeader, setWithHeader] = useState(true);
  const [tags, setTags] = useState('');
  const files = useMemo(() => message.attachments.filter((a) => !a.inline), [message.attachments]);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(files.map((a) => a.id)));
  const [saving, setSaving] = useState(false);

  // Gemerktes Buch existiert nicht mehr (oder keine Rechte) → Auswahl leeren
  const validBook = bookId && books.data?.some((b) => b.id === bookId) ? bookId : undefined;
  const validChapter = chapterId && book.data?.chapters.some((c) => c.id === chapterId) ? chapterId : undefined;

  const save = async () => {
    if (!validBook) return;
    setSaving(true);
    try {
      const { html, cids } = buildHtml(message, withHeader);
      const inline = message.attachments
        .filter((a) => a.contentId && cids.has(normCid(a.contentId)))
        .map((a) => ({ contentId: a.contentId!, attachmentId: a.id }));
      const res = await api<BookStackSaveResult>('/bookstack/pages/from-mail', {
        method: 'POST',
        body: {
          mail: { accountId, folderId, messageId: message.id },
          bookId: validBook,
          chapterId: validChapter ?? null,
          name: name.trim() || 'E-Mail',
          html,
          inline,
          attachmentIds: [...picked],
          tags: tags
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean)
            .map((t) => {
              const [n, ...v] = t.split(':');
              return { name: n!.trim(), value: v.join(':').trim() || undefined };
            }),
        },
      });
      rememberTarget({ bookId: validBook, chapterId: validChapter });
      qc.invalidateQueries({ queryKey: bk.book(validBook) });
      const open = { label: 'Öffnen', onClick: () => window.open(res.url, '_blank', 'noopener') };
      if (res.failedAttachments.length) {
        toast.warning(`Seite „${res.name}“ angelegt, aber ${res.failedAttachments.length} Anhang/Anhänge fehlgeschlagen: ${res.failedAttachments.join(', ')}`, {
          action: open,
          duration: 10_000,
        });
      } else {
        toast.success(`Als Wiki-Seite „${res.name}“ abgelegt`, { action: open });
      }
      onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <BookOpen className="h-4 w-4 text-primary" /> Als Wiki-Seite ablegen
        </span>
      }
      footer={
        ready ? (
          <>
            <Button onClick={onClose}>Abbrechen</Button>
            <Button variant="primary" loading={saving} disabled={!validBook || !name.trim()} onClick={() => void save()}>
              Seite anlegen
            </Button>
          </>
        ) : (
          <Button onClick={onClose}>Schließen</Button>
        )
      }
    >
      {!config ? (
        <Skeleton className="h-40 w-full rounded-2xl" />
      ) : !ready ? (
        <BookStackSetup />
      ) : (
        <div className="space-y-4">
          <Field label="Titel der Seite">
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={255} autoFocus />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Buch" error={books.error ? errorMessage(books.error) : undefined}>
              <Select
                value={validBook ?? ''}
                onChange={(e) => {
                  setBookId(e.target.value ? Number(e.target.value) : undefined);
                  setChapterId(undefined);
                }}
              >
                <option value="">{books.isLoading ? 'Lade …' : 'Buch wählen …'}</option>
                {books.data?.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Kapitel">
              <Select value={validChapter ?? ''} disabled={!validBook} onChange={(e) => setChapterId(e.target.value ? Number(e.target.value) : undefined)}>
                <option value="">Ohne Kapitel</option>
                {book.data?.chapters.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <Field label="Schlagworte" hint="Optional, durch Komma getrennt – z. B. „Kunde: Müller, Support“">
            <Input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="Name oder Name: Wert" />
          </Field>
          <Checkbox checked={withHeader} onChange={setWithHeader} label="Absender, Empfänger und Datum voranstellen" />
          {files.length > 0 && (
            <div>
              <div className="mb-1.5 text-sm font-medium">Anhänge an die Seite hängen</div>
              <div className="space-y-1.5">
                {files.map((a) => (
                  <Checkbox
                    key={a.id}
                    checked={picked.has(a.id)}
                    onChange={(on) =>
                      setPicked((prev) => {
                        const next = new Set(prev);
                        if (on) next.add(a.id);
                        else next.delete(a.id);
                        return next;
                      })
                    }
                    label={
                      <span>
                        {a.filename} <span className="text-xs text-subtle">({formatSize(a.size)})</span>
                      </span>
                    }
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
