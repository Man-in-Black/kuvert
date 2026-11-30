import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ALargeSmall, Cloud, Eye, EyeOff, File as FileIcon, Link2, Loader2, Paperclip, Pencil, Reply, SendHorizontal, Smile, Upload, X } from 'lucide-react';
import type { ChatBridgeType, ChatCapabilities, ChatConversation, ChatMessage, ChatUser, ShareLink, UploadInfo } from '@kuvert/shared';
import { Button, IconButton } from '@/components/ui';
import { api, errorMessage, uploadFile } from '@/lib/api';
import { useAccountsWith } from '@/lib/queries';
import { useExtensions } from '@/modules/context';
import { StoragePickerDialog, type StoragePickResult } from '@/features/files/StorageBrowser';
import { cn, formatSize } from '@/lib/utils';
import { FULL_CAPS, applyNewMessage, chatApi, drafts, upsertMessage, useChatSettings, useParticipants, userName } from './api';
import type { Editor } from '@tiptap/react';
import { ChatEditor, FormatBar, type ChatEditorHandle, type MentionItem } from './ChatEditor';
import { EmojiGrid, Popover } from './components';
import { bodyOf, previewOf, renderBody } from './format';

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const MAX_FILES = 10;
const MAX_LENGTH = 10_000;
const TOOLBAR_KEY = 'kuvert.chat.formatbar';

/** Erwähnungen für alle, je nach Dienst (Teams-Chats kennen keine) */
function allMentions(kind: ChatConversation['kind'], source: ChatBridgeType | undefined): MentionItem[] {
  if (kind !== 'group' || source === 'teams') return [];
  const all: MentionItem = { handle: 'all', label: 'Alle', detail: '@all' };
  if (source !== 'mattermost') return [all];
  return [
    { ...all, label: 'Alle Mitglieder' },
    { handle: 'channel', label: 'Alle im Kanal', detail: '@channel' },
    { handle: 'here', label: 'Alle, die online sind', detail: '@here' },
  ];
}

interface PendingFile {
  key: string;
  name: string;
  size: number;
  progress: number;
  upload?: UploadInfo;
  error?: string;
  /** Wird gerade aus einem Cloud-Speicher übernommen (kein Fortschritt bekannt) */
  cloud?: boolean;
}

export interface ComposerHandle {
  addFiles(files: File[]): void;
  focus(): void;
}

interface Props {
  conversationId: string;
  me: string | undefined;
  users: Map<string, ChatUser>;
  replyTo: ChatMessage | null;
  onCancelReply(): void;
  editing: ChatMessage | null;
  onCancelEdit(): void;
  /** Pfeil nach oben im leeren Feld → letzte eigene Nachricht bearbeiten */
  onEditLast(): void;
  /** Nach dem Senden ans Ende scrollen */
  onSent(): void;
  /** Möglichkeiten der Unterhaltung (Dateien, Tippen …) */
  caps?: ChatCapabilities;
  /** Art und Herkunft der Unterhaltung (für @-Erwähnungen) */
  kind: ChatConversation['kind'];
  source?: ChatBridgeType;
}

export const Composer = forwardRef<ComposerHandle, Props>(function Composer(p, ref) {
  const qc = useQueryClient();
  const { settings } = useChatSettings();
  /** Aktueller Inhalt als Markdown */
  const [text, setText] = useState(() => drafts.get(p.conversationId) ?? '');
  const [pending, setPending] = useState<PendingFile[]>([]);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  /** Vorschau statt Editor: zeigt die Nachricht so, wie sie gesendet aussieht */
  const [preview, setPreview] = useState(false);
  const [showFormat, setShowFormat] = useState(() => {
    try {
      return localStorage.getItem(TOOLBAR_KEY) === '1';
    } catch {
      return false;
    }
  });
  const editorRef = useRef<ChatEditorHandle>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const hasCloud = useAccountsWith('storage').length > 0;
  const [attachOpen, setAttachOpen] = useState(false);
  const [cloudMode, setCloudMode] = useState<'attach' | 'link' | null>(null);
  /** Link-Quellen anderer Module (z. B. BookStack-Wiki) und der gerade geöffnete Dialog */
  const linkSources = useExtensions('chatLinkSources');
  const [linkSource, setLinkSource] = useState<string | null>(null);
  const ActiveLinkDialog = linkSources.find((s) => s.id === linkSource)?.dialog;
  const lastTyping = useRef(0);
  const stash = useRef<string | null>(null);

  // @-Erwähnungen: Mitglieder erst laden, wenn jemand @ tippt
  const [mentionOn, setMentionOn] = useState(false);
  const { data: participants } = useParticipants(p.conversationId, mentionOn);
  const mentions = useMemo<MentionItem[] | null>(() => {
    if (!participants) return null;
    const people = participants
      .filter((u) => u.id !== p.me && u.mention && !u.disabled)
      .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name, 'de'))
      .map((u): MentionItem => ({ handle: u.mention!, label: u.name, detail: `@${u.mention}`, user: u }));
    return [...allMentions(p.kind, p.source), ...people];
  }, [participants, p.me, p.kind, p.source]);

  // Entwurf merken
  useEffect(() => {
    if (p.editing) return;
    if (text) drafts.set(p.conversationId, text);
    else drafts.delete(p.conversationId);
  }, [text, p.conversationId, p.editing]);

  // Bearbeiten: Text übernehmen, beim Beenden den vorherigen Entwurf zurückholen
  useEffect(() => {
    setPreview(false);
    if (p.editing) {
      stash.current ??= text;
      editorRef.current?.setMarkdown(p.editing.body);
    } else if (stash.current !== null) {
      editorRef.current?.setMarkdown(stash.current);
      stash.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.editing?.id]);

  useEffect(() => {
    if (p.replyTo) editorRef.current?.focus();
  }, [p.replyTo?.id]);

  const caps = p.caps ?? FULL_CAPS;
  const addFiles = (files: File[]) => {
    if (!caps.files) {
      if (files.length) toast.info('In dieser Unterhaltung können keine Dateien gesendet werden');
      return;
    }
    const room = MAX_FILES - pending.length;
    if (files.length > room) toast.warning(`Höchstens ${MAX_FILES} Dateien pro Nachricht`);
    for (const file of files.slice(0, Math.max(room, 0))) {
      const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const name = file.name || (file.type.startsWith('image/') ? `Bild-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${file.type.split('/')[1] ?? 'png'}` : 'Datei');
      setPending((list) => [...list, { key, name, size: file.size, progress: 0 }]);
      uploadFile(file, name, (pct) => setPending((list) => list.map((x) => (x.key === key ? { ...x, progress: pct } : x))))
        .then((upload) => setPending((list) => list.map((x) => (x.key === key ? { ...x, upload, progress: 100 } : x))))
        .catch((err) => setPending((list) => list.map((x) => (x.key === key ? { ...x, error: errorMessage(err) } : x))));
    }
    editorRef.current?.focus();
  };

  /** Dateien aus einem Cloud-Speicher als Anhang übernehmen (Server lädt sie und legt einen Upload an) */
  const addCloudFiles = (picked: StoragePickResult[]) => {
    const room = MAX_FILES - pending.length;
    if (picked.length > room) toast.warning(`Höchstens ${MAX_FILES} Dateien pro Nachricht`);
    for (const p of picked.slice(0, Math.max(room, 0))) {
      const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      setPending((list) => [...list, { key, name: p.item.name, size: p.item.size ?? 0, progress: 0, cloud: true }]);
      api<UploadInfo>(`/storage/accounts/${encodeURIComponent(p.accountId)}/attach`, { method: 'POST', body: { itemId: p.item.id } })
        .then((upload) => setPending((list) => list.map((x) => (x.key === key ? { ...x, upload, size: upload.size, progress: 100 } : x))))
        .catch((err) => setPending((list) => list.map((x) => (x.key === key ? { ...x, error: errorMessage(err) } : x))));
    }
    editorRef.current?.focus();
  };

  /** Freigabelinks erzeugen und als Links in die Nachricht einfügen */
  const insertCloudLinks = async (picked: StoragePickResult[]) => {
    for (const p of picked) {
      try {
        const link = await api<ShareLink>(`/storage/accounts/${encodeURIComponent(p.accountId)}/share`, { method: 'POST', body: { itemId: p.item.id } });
        const ed = editorRef.current?.editor;
        if (!ed || ed.isDestroyed) return;
        ed.chain()
          .focus()
          .insertContent([
            { type: 'text', text: p.item.name, marks: [{ type: 'link', attrs: { href: link.url } }] },
            { type: 'text', text: ' ' },
          ])
          .run();
      } catch (err) {
        toast.error(`Freigabelink für „${p.item.name}“ fehlgeschlagen: ${errorMessage(err)}`);
      }
    }
  };

  const onCloudPick = (picked: StoragePickResult[]) => {
    const mode = cloudMode;
    setCloudMode(null);
    if (mode === 'attach') addCloudFiles(picked);
    else if (mode === 'link') void insertCloudLinks(picked);
  };

  const attachItems = [
    ...(caps.files
      ? [
          { label: 'Datei hochladen …', icon: <Upload />, onClick: () => fileInput.current?.click() },
          ...(hasCloud ? [{ label: 'Aus Cloud anhängen …', icon: <Cloud />, onClick: () => setCloudMode('attach') }] : []),
        ]
      : []),
    ...(hasCloud ? [{ label: 'Cloud-Link einfügen …', icon: <Link2 />, onClick: () => setCloudMode('link') }] : []),
    ...linkSources.map((s) => ({ label: s.label, icon: s.icon, onClick: () => setLinkSource(s.id) })),
  ];

  /** Link einer Link-Quelle an der Cursorposition einfügen */
  const insertLink = (name: string, url: string) => {
    const ed = editorRef.current?.editor;
    if (!ed || ed.isDestroyed) return;
    ed.chain()
      .focus()
      .insertContent([
        { type: 'text', text: name, marks: [{ type: 'link', attrs: { href: url } }] },
        { type: 'text', text: ' ' },
      ])
      .run();
  };

  useImperativeHandle(ref, () => ({ addFiles, focus: () => editorRef.current?.focus() }));

  const uploading = pending.some((x) => !x.upload && !x.error);
  const ready = pending.filter((x) => x.upload);
  const canSend = !uploading && !saving && (p.editing ? true : !!text.trim() || ready.length > 0);

  const onChange = (value: string) => {
    setText(value);
    if (!value.trim() || p.editing || !caps.typing) return;
    const now = Date.now();
    if (now - lastTyping.current < 3000) return;
    lastTyping.current = now;
    void chatApi.typing(p.conversationId).catch(() => undefined);
  };

  const submit = async () => {
    if (!canSend) return;
    if (text.length > MAX_LENGTH) {
      toast.error(`Die Nachricht ist zu lang (max. ${MAX_LENGTH.toLocaleString('de')} Zeichen)`);
      return;
    }
    if (p.editing) {
      const target = p.editing;
      if (text === target.body) {
        p.onCancelEdit();
        return;
      }
      setSaving(true);
      try {
        upsertMessage(qc, await chatApi.edit(target.id, text));
        p.onCancelEdit();
      } catch (err) {
        toast.error(`Speichern fehlgeschlagen: ${errorMessage(err)}`);
      } finally {
        setSaving(false);
      }
      return;
    }
    const body = text;
    const files = pending;
    const reply = p.replyTo;
    editorRef.current?.clear();
    setText('');
    setPreview(false);
    setPending([]);
    p.onCancelReply();
    lastTyping.current = 0;
    try {
      const msg = await chatApi.send(p.conversationId, body, { replyToId: reply?.id, uploadIds: files.filter((x) => x.upload).map((x) => x.upload!.id) });
      upsertMessage(qc, msg);
      applyNewMessage(qc, msg, p.me, false);
      p.onSent();
    } catch (err) {
      toast.error(`Senden fehlgeschlagen: ${errorMessage(err)}`);
      if (editorRef.current?.editor?.isEmpty) editorRef.current.setMarkdown(body);
      setPending((list) => (list.length ? list : files));
    }
  };

  // Aktuelle Fassung für die Tastenkürzel des Editors
  const submitRef = useRef(submit);
  submitRef.current = submit;

  const showEditor = () => {
    setPreview(false);
    // Editor ist erst nach dem Rendern wieder sichtbar
    requestAnimationFrame(() => editorRef.current?.focus());
  };
  const togglePreview = () => (preview ? showEditor() : setPreview(true));

  const toggleFormat = () =>
    setShowFormat((v) => {
      try {
        localStorage.setItem(TOOLBAR_KEY, v ? '0' : '1');
      } catch {
        /* egal */
      }
      return !v;
    });

  const hint = settings.enterToSend ? 'Enter senden · Umschalt+Enter neue Zeile' : `${isMac ? '⌘' : 'Strg'}+Enter senden`;

  return (
    <div className="@container shrink-0 border-t border-border bg-surface px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2 sm:px-5">
      {(p.replyTo || p.editing) && (
        <div className="mb-2 flex items-center gap-2 rounded-lg border-l-[3px] border-primary bg-surface-2 px-3 py-1.5 text-xs">
          {p.editing ? <Pencil className="h-3.5 w-3.5 shrink-0 text-primary" /> : <Reply className="h-3.5 w-3.5 shrink-0 text-primary" />}
          <span className="min-w-0 flex-1 truncate">
            {p.editing ? (
              <span className="font-medium">Nachricht bearbeiten</span>
            ) : (
              <>
                <span className="font-medium">Antwort an {userName(p.replyTo!.senderId, p.users, p.me)}: </span>
                <span className="text-muted">{previewOf(bodyOf(p.replyTo!), p.replyTo!.attachments.length)}</span>
              </>
            )}
          </span>
          <button
            type="button"
            onClick={p.editing ? p.onCancelEdit : p.onCancelReply}
            className="rounded p-0.5 text-muted hover:bg-hover hover:text-fg"
            aria-label="Abbrechen"
            title="Abbrechen (Esc)"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {pending.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-1.5">
          {pending.map((f) => (
            <div
              key={f.key}
              className={cn(
                'relative flex max-w-[240px] items-center gap-2 overflow-hidden rounded-lg border bg-surface-2 py-1.5 pl-2 pr-1 text-xs',
                f.error ? 'border-danger/50 text-danger' : 'border-border',
              )}
              title={f.error ?? f.name}
            >
              {!f.upload && !f.error ? <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted" /> : <FileIcon className="h-4 w-4 shrink-0 text-muted" />}
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{f.name}</span>
                <span className="block text-[10.5px] text-muted">
                  {f.error ? 'Upload fehlgeschlagen' : f.upload ? formatSize(f.size) : f.cloud ? 'Wird aus der Cloud geladen …' : `${f.progress} %`}
                </span>
              </span>
              <button
                type="button"
                className="rounded p-0.5 text-muted hover:bg-hover hover:text-fg"
                onClick={() => setPending((list) => list.filter((x) => x.key !== f.key))}
                aria-label={`${f.name} entfernen`}
              >
                <X className="h-3.5 w-3.5" />
              </button>
              {!f.upload && !f.error && !f.cloud && <span className="absolute bottom-0 left-0 h-0.5 bg-primary transition-all" style={{ width: `${f.progress}%` }} />}
            </div>
          ))}
        </div>
      )}

      <div className="overflow-hidden rounded-2xl border border-input-border bg-input transition-[border-color,box-shadow] focus-within:border-primary focus-within:shadow-glow">
        {showFormat && !preview && <FormatBar editor={editor} />}
        {/* Schmal (z. B. Seitenleiste): Editor oben über volle Breite, Werkzeuge + Senden darunter */}
        <div className="flex flex-wrap items-end gap-1 p-1 @md:flex-nowrap">
          {!p.editing && (hasCloud || linkSources.length > 0) ? (
            <Popover
              open={attachOpen}
              onOpenChange={setAttachOpen}
              side="top"
              className="min-w-52 p-1"
              trigger={
                <IconButton label="Anhängen" size="icon-sm" className="mb-0.5 h-8 w-8" onClick={() => setAttachOpen((o) => !o)}>
                  <Paperclip className="h-[18px] w-[18px]" />
                </IconButton>
              }
            >
              {attachItems.map((it) => (
                <button
                  key={it.label}
                  type="button"
                  onClick={() => {
                    setAttachOpen(false);
                    it.onClick();
                  }}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm text-fg transition-colors hover:bg-hover"
                >
                  <span className="text-muted [&_svg]:h-4 [&_svg]:w-4">{it.icon}</span>
                  <span className="min-w-0 flex-1 truncate">{it.label}</span>
                </button>
              ))}
            </Popover>
          ) : (
            !p.editing &&
            caps.files && (
              <IconButton label="Datei anhängen" size="icon-sm" className="mb-0.5 h-8 w-8" onClick={() => fileInput.current?.click()}>
                <Paperclip className="h-[18px] w-[18px]" />
              </IconButton>
            )
          )}
          <IconButton
            label={preview ? 'Bearbeiten' : 'Vorschau'}
            size="icon-sm"
            className={cn('mb-0.5 h-8 w-8', preview && 'text-primary')}
            onClick={togglePreview}
            aria-pressed={preview}
          >
            {preview ? <EyeOff className="h-[18px] w-[18px]" /> : <Eye className="h-[18px] w-[18px]" />}
          </IconButton>
          <IconButton label={showFormat ? 'Formatierung ausblenden' : 'Formatierung'} size="icon-sm" className={cn('mb-0.5 h-8 w-8', showFormat && 'text-primary')} onClick={toggleFormat}>
            <ALargeSmall className="h-[18px] w-[18px]" />
          </IconButton>
          <Popover
            open={emojiOpen}
            onOpenChange={setEmojiOpen}
            side="top"
            trigger={
              <IconButton label="Emoji einfügen" size="icon-sm" className="mb-0.5 h-8 w-8" onClick={() => setEmojiOpen((o) => !o)}>
                <Smile className="h-[18px] w-[18px]" />
              </IconButton>
            }
          >
            <EmojiGrid
              onPick={(emoji) => {
                setEmojiOpen(false);
                editorRef.current?.insertText(emoji);
              }}
            />
          </Popover>
          {preview && (
            <div
              role="button"
              tabIndex={0}
              title="Zum Bearbeiten klicken"
              aria-label="Vorschau – zum Bearbeiten klicken"
              ref={(el) => el?.focus()}
              onClick={(e) => {
                // Links in der Vorschau sollen sich öffnen, nicht den Editor
                if (!(e.target as HTMLElement).closest('a')) showEditor();
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape' || e.key === 'Enter') {
                  e.preventDefault();
                  showEditor();
                }
              }}
              className="order-first max-h-[320px] min-h-[36px] min-w-0 flex-1 basis-full cursor-text @md:order-none @md:basis-auto overflow-y-auto whitespace-pre-wrap break-words px-1.5 py-[7px] text-[14px] leading-[1.45] outline-none"
            >
              {text.trim() ? renderBody(text) : <span className="text-subtle">Noch nichts geschrieben</span>}
            </div>
          )}
          <div className={cn('order-first flex min-w-0 flex-1 basis-full @md:order-none @md:basis-auto', preview && 'hidden')}>
            <ChatEditor
              ref={editorRef}
              initialMarkdown={text}
              placeholder={p.editing ? 'Nachricht bearbeiten …' : 'Nachricht schreiben …'}
              enterToSend={settings.enterToSend}
              onChange={onChange}
              onSubmit={() => void submitRef.current()}
              onEscape={() => {
                if (p.editing) p.onCancelEdit();
                else if (p.replyTo) p.onCancelReply();
                else return false;
                return true;
              }}
              onArrowUpEmpty={() => {
                if (p.editing || pending.length) return false;
                p.onEditLast();
                return true;
              }}
              onFiles={addFiles}
              onReady={setEditor}
              mentions={mentions}
              onMentionStart={() => setMentionOn(true)}
            />
          </div>
          <Button
            variant="primary"
            size="icon"
            className="mb-0.5 ml-auto h-8 w-8 rounded-xl @md:ml-0"
            disabled={!canSend}
            loading={saving}
            onClick={() => void submit()}
            title={p.editing ? 'Speichern' : 'Senden'}
            aria-label={p.editing ? 'Speichern' : 'Senden'}
            icon={saving ? undefined : <SendHorizontal className="h-4 w-4" />}
          />
        </div>
      </div>
      <div className="mt-1 hidden justify-between gap-3 px-1 text-[11px] text-subtle @2xl:flex">
        <span>{preview ? 'Vorschau · Klicken, Enter oder Esc zum Bearbeiten' : hint}</span>
        <span>
          Markdown wird direkt umgesetzt: <span className="font-mono">**fett**</span> <span className="font-mono">_kursiv_</span> <span className="font-mono">`Code`</span>{' '}
          <span className="font-mono">&gt; Zitat</span> <span className="font-mono">- Liste</span> <span className="font-mono">| Tabelle |</span>
        </span>
      </div>

      <input
        ref={fileInput}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          addFiles([...(e.target.files ?? [])]);
          e.target.value = '';
        }}
      />
      {ActiveLinkDialog && <ActiveLinkDialog open onClose={() => setLinkSource(null)} insertLink={insertLink} />}
      <StoragePickerDialog
        open={cloudMode !== null}
        onClose={() => setCloudMode(null)}
        mode="file"
        multiple
        title={cloudMode === 'link' ? 'Cloud-Link einfügen' : 'Aus Cloud anhängen'}
        onPick={onCloudPick}
      />
    </div>
  );
});
