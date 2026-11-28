/**
 * Chat-Bereich im Anruf (rechts neben der Bühne, auf kleinen Bildschirmen darüber).
 * Nachrichten laufen über den Datenkanal, siehe chat-sync.ts.
 */
import { Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useLocalParticipant } from '@livekit/components-react';
import { SendHorizontal, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { callState } from './store';
import { CHAT_MAX_LENGTH, type CallChatMessage, type ChatSync } from './chat-sync';
import { GUEST_PREFIX, GuestBadge, plainName } from './names';
const time = (at: number) => new Date(at).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });

/** Nur http(s)-Links werden klickbar, alles andere bleibt Text */
function Linkified({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s<>"']+)/g);
  return (
    <>
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <a key={i} href={p} target="_blank" rel="noopener noreferrer" className="underline decoration-white/40 underline-offset-2 hover:decoration-white">
            {p}
          </a>
        ) : (
          <Fragment key={i}>{p}</Fragment>
        ),
      )}
    </>
  );
}

export function CallChatPanel({ chat }: { chat: ChatSync }) {
  const messages = useSyncExternalStore(chat.subscribe, chat.messages);
  const { localParticipant } = useLocalParticipant();
  const [draft, setDraft] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const stick = useRef(true);

  useEffect(() => input.current?.focus(), []);

  // Unten bleiben, solange man nicht selbst hochgescrollt hat
  useLayoutEffect(() => {
    const el = list.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const submit = () => {
    if (chat.send(draft)) {
      setDraft('');
      stick.current = true;
    }
  };

  return (
    <aside className="flex h-full w-full flex-col overflow-hidden rounded-xl bg-[#181b21] text-sm ring-1 ring-white/10">
      <div className="flex items-center justify-between border-b border-white/10 px-3 py-2">
        <span className="font-semibold">Chat</span>
        <button
          type="button"
          onClick={() => callState.patch({ chat: false })}
          className="rounded-md p-1 text-white/70 hover:bg-white/10 hover:text-white"
          title="Schließen"
          aria-label="Chat schließen"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div
        ref={list}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3"
      >
        {!messages.length && (
          <p className="px-2 pt-6 text-center text-xs text-white/50">
            Nachrichten sehen alle, die gerade im Anruf sind – auch Gäste. Wer später dazukommt, bekommt den bisherigen Verlauf;
            nach dem Anruf wird nichts gespeichert.
          </p>
        )}
        {messages.map((m, i) => (
          <Bubble key={`${m.from}\u0000${m.id}`} m={m} mine={m.from === localParticipant.identity} grouped={isGrouped(messages[i - 1], m)} />
        ))}
      </div>

      <form
        className="flex items-end gap-2 border-t border-white/10 p-2"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <textarea
          ref={input}
          value={draft}
          rows={1}
          maxLength={CHAT_MAX_LENGTH}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder="Nachricht an alle …"
          aria-label="Nachricht an alle im Anruf"
          className="max-h-32 min-h-9 flex-1 resize-none rounded-lg bg-white/10 px-3 py-2 text-sm text-white placeholder:text-white/40 focus:outline-none focus:ring-1 focus:ring-primary [field-sizing:content]"
        />
        <button
          type="submit"
          disabled={!draft.trim()}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary text-white hover:brightness-110 disabled:opacity-40"
          title="Senden"
          aria-label="Senden"
        >
          <SendHorizontal className="h-4 w-4" />
        </button>
      </form>
    </aside>
  );
}

/** Aufeinanderfolgende Nachrichten derselben Person innerhalb von 3 Minuten zusammenfassen */
const isGrouped = (prev: CallChatMessage | undefined, m: CallChatMessage) =>
  !!prev && prev.from === m.from && prev.via === m.via && m.at - prev.at < 3 * 60_000;

function Bubble({ m, mine, grouped }: { m: CallChatMessage; mine: boolean; grouped: boolean }) {
  // Gäste ohne Konto (Identität) bzw. Gastkonten (der Server hängt „(Gast)“ an den Namen im Token an)
  const guest = m.from.startsWith(GUEST_PREFIX) || /\(Gast\)\s*$/.test(m.name);
  return (
    <div className={cn('flex flex-col', mine ? 'items-end' : 'items-start', grouped && '!mt-0.5')}>
      {!grouped && (
        <span className="mb-0.5 px-1 text-[11px] text-white/50">
          {guest && !mine && <GuestBadge className="mr-1 align-[1px]" />}
          {mine ? 'Du' : plainName(m.name, 'Unbekannt')} · {time(m.at)}
          {m.via && <span title="Absender nicht überprüfbar"> · aus Verlauf von {m.via}</span>}
        </span>
      )}
      <div
        className={cn(
          'max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-3 py-1.5 [overflow-wrap:anywhere]',
          mine ? 'rounded-br-md bg-primary text-white' : 'rounded-bl-md bg-white/10',
        )}
      >
        <Linkified text={m.text} />
      </div>
    </div>
  );
}
