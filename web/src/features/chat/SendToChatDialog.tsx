/**
 * Dialog „In Chat senden“ für andere Bereiche (z. B. Wiki-Seite): Unterhaltung suchen und wählen,
 * optional einen Kommentar dazuschreiben, dann die vorbereitete Markdown-Nachricht senden.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { MessagesSquare, Search, Send } from 'lucide-react';
import { errorMessage } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Button, EmptyState, Input, Modal, Skeleton, Textarea } from '@/components/ui';
import { chatApi, chatPath, conversationTitle, sourceShort, useConversations, useMe, useUserMap } from './api';
import { ConversationAvatar } from './components';

export function SendToChatDialog({ open, onClose, title = 'In Chat senden', message, preview }: { open: boolean; onClose: () => void; title?: string; message: string; preview?: ReactNode }) {
  const navigate = useNavigate();
  const me = useMe();
  const users = useUserMap();
  const conversations = useConversations();
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (open) {
      setQ('');
      setSelected(null);
      setComment('');
    }
  }, [open]);

  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (conversations.data ?? [])
      .map((c) => ({ c, name: conversationTitle(c, me, users) }))
      .filter(({ name }) => !needle || name.toLowerCase().includes(needle))
      .sort((a, b) => Number(b.c.pinned) - Number(a.c.pinned) || b.c.lastMessageAt.localeCompare(a.c.lastMessageAt));
  }, [conversations.data, q, me, users]);

  if (!open) return null;

  const send = async (id = selected) => {
    if (!id) return;
    setSending(true);
    try {
      const body = comment.trim() ? `${comment.trim()}\n\n${message}` : message;
      await chatApi.send(id, body);
      const name = list.find((x) => x.c.id === id)?.name;
      toast.success(name ? `An „${name}“ gesendet` : 'Gesendet', { action: { label: 'Öffnen', onClick: () => navigate(chatPath(id)) } });
      onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal
      open
      size="md"
      onClose={onClose}
      title={title}
      className="h-[80vh]"
      footer={
        <>
          <Button onClick={onClose}>Abbrechen</Button>
          <Button variant="primary" icon={<Send className="h-4 w-4" />} loading={sending} disabled={!selected} onClick={() => void send()}>
            Senden
          </Button>
        </>
      }
    >
      <div className="-mx-5 -mb-5 -mt-1 flex h-[calc(100%+1.5rem)] flex-col">
        <div className="shrink-0 space-y-2 border-b border-border px-4 py-2.5">
          {preview && <div className="truncate rounded-lg bg-surface-2 px-3 py-2 text-sm">{preview}</div>}
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
            <Input autoFocus className="pl-8" placeholder="Unterhaltung suchen" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          {conversations.isLoading ? (
            <div className="space-y-2 p-4">
              {Array.from({ length: 5 }, (_, i) => (
                <Skeleton key={i} className="h-12 w-full" />
              ))}
            </div>
          ) : conversations.error ? (
            <EmptyState icon={<MessagesSquare />} title="Chats nicht verfügbar">
              {errorMessage(conversations.error)}
            </EmptyState>
          ) : !list.length ? (
            <EmptyState icon={<MessagesSquare />} title={q.trim() ? 'Keine Unterhaltung gefunden' : 'Noch keine Unterhaltungen'} />
          ) : (
            list.map(({ c, name }) => (
              <div
                key={c.id}
                role="button"
                tabIndex={0}
                onClick={() => setSelected(c.id)}
                onDoubleClick={() => void send(c.id)}
                onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setSelected(c.id))}
                className={cn('flex cursor-pointer items-center gap-3 border-b border-border px-4 py-2', selected === c.id ? 'bg-primary-soft' : 'hover:bg-hover')}
              >
                <ConversationAvatar conversation={c} users={users} me={me} size={32} />
                <span className="min-w-0 flex-1 truncate text-sm">{name}</span>
                {c.source && <span className="shrink-0 text-xs text-subtle">{sourceShort(c.source.type)}</span>}
              </div>
            ))
          )}
        </div>
        <div className="shrink-0 border-t border-border px-4 py-2.5">
          <Textarea rows={2} className="min-h-0" placeholder="Kommentar (optional)" value={comment} onChange={(e) => setComment(e.target.value)} />
        </div>
      </div>
    </Modal>
  );
}
