/** Zentrale Suche: Chat-Unterhaltungen (nach Name) und Chat-Nachrichten (Volltext, inkl. verbundener Dienste) */
import { format, isThisYear } from 'date-fns';
import { de } from 'date-fns/locale';
import { MessageSquareText, MessagesSquare, UsersRound } from 'lucide-react';
import { cardsText, type ChatConversation, type ChatMessage, type ChatUser } from '@kuvert/shared';
import { api } from '@/lib/api';
import { markTerms, rankLocal, searchTerms } from '@/lib/search-match';
import type { SearchContext, SearchProvider } from '@/modules/types';
import { chatKeys, chatPath, conversationTitle } from './api';

async function chatContext(qc: SearchContext['qc']) {
  const [convs, users] = await Promise.all([
    qc.fetchQuery({ queryKey: chatKeys.conversations, queryFn: () => api<ChatConversation[]>('/chat/conversations'), staleTime: 5 * 60_000 }),
    qc.fetchQuery({ queryKey: chatKeys.users, queryFn: () => api<ChatUser[]>('/chat/users'), staleTime: 5 * 60_000 }),
  ]);
  const map = new Map<string, ChatUser>();
  for (const c of convs) for (const p of c.participants ?? []) if (!map.has(p.id)) map.set(p.id, p);
  for (const u of users) map.set(u.id, u);
  return { convs, users: map };
}

const when = (iso: string) => {
  const d = new Date(iso);
  return format(d, isThisYear(d) ? 'd. MMM' : 'd. MMM yyyy', { locale: de });
};

/** Einzeilige Vorschau ohne Markdown-Zeichen */
function plain(m: Pick<ChatMessage, 'body' | 'cards'>): string {
  const body = m.body.trim() ? m.body : cardsText(m.cards);
  return body
    .replace(/```[\s\S]*?```/g, '[Code]')
    .replace(/[*_~`>#|]/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Ausschnitt um den ersten Treffer, damit er in der Zeile sichtbar ist */
function excerpt(text: string, terms: string[], width = 90): string {
  const lower = text.toLocaleLowerCase('de');
  const at = Math.min(...terms.map((t) => lower.indexOf(t)).filter((i) => i >= 0), Infinity);
  if (!Number.isFinite(at) || text.length <= width || at < width / 3) return text;
  return `… ${text.slice(Math.max(0, at - 25))}`;
}

export const chatConversationSearch: SearchProvider = {
  id: 'chat-conversations',
  label: 'Chats',
  order: 12,
  async search(q, { qc, userId }) {
    const { convs, users } = await chatContext(qc);
    const titled = convs.map((c) => ({ c, title: conversationTitle(c, userId, users) }));
    const terms = searchTerms(q);
    return rankLocal(titled, q, ({ c, title }) => [title, c.description, c.source?.label, c.source?.context], 5).map(({ c, title }) => ({
      id: c.id,
      label: title,
      highlight: markTerms(title, terms),
      hint: [c.source?.label ?? (c.kind === 'group' ? 'Gruppe' : 'Direktnachricht'), c.unread ? `${c.unread} ungelesen` : null].filter(Boolean).join(' · '),
      icon: c.kind === 'group' ? <UsersRound /> : <MessagesSquare />,
      to: chatPath(c.id),
    }));
  },
};

export const chatMessageSearch: SearchProvider = {
  id: 'chat-messages',
  label: 'Chat-Nachrichten',
  order: 13,
  async search(q, { qc, signal, userId }) {
    const [messages, { convs, users }] = await Promise.all([api<ChatMessage[]>('/chat/search', { query: { q }, signal }), chatContext(qc)]);
    const byId = new Map(convs.map((c) => [c.id, c]));
    const terms = searchTerms(q);
    const hits = messages.filter((m) => !m.deleted && m.kind === 'text');
    return {
      hits: hits.slice(0, 5).map((m) => {
        const conv = byId.get(m.conversationId);
        const sender = m.senderId === userId ? 'Du' : (m.senderName ?? (m.senderId && users.get(m.senderId)?.name) ?? 'Unbekannt');
        const text = excerpt(plain(m), terms);
        return {
          id: m.id,
          label: text || '(Anhang)',
          highlight: markTerms(text, terms),
          hint: `${sender}${conv ? ` in ${conversationTitle(conv, userId, users)}` : ''} · ${when(m.createdAt)}`,
          icon: <MessageSquareText />,
          to: chatPath(m.conversationId, m.seq),
        };
      }),
      more: hits.length > 5 ? { label: `Alle ${hits.length} Chat-Treffer anzeigen`, to: `/chat?q=${encodeURIComponent(q)}` } : undefined,
    };
  },
};
