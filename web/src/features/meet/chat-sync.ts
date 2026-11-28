/**
 * Chat im Anruf über den Datenkanal (wie das Whiteboard): kein Server-Zustand, Gäste schreiben mit.
 *
 * Jeder hält den Verlauf selbst. Wer neu dazukommt, fragt nach („request“), und die anderen
 * schicken ihm den Verlauf direkt zu („history“, in Paketen unter LiveKits Größengrenze).
 * Doppelte Nachrichten fallen über die ID heraus, sortiert wird nach Zeitpunkt.
 */
import { RoomEvent, type Room, type RemoteParticipant } from 'livekit-client';
import { MEET_TOPIC_CHAT } from '@kuvert/shared';

export interface CallChatMessage {
  id: string;
  /** LiveKit-Identität des Absenders */
  from: string;
  name: string;
  text: string;
  at: number;
}

type Msg = { t: 'msg'; m: CallChatMessage } | { t: 'history'; ms: CallChatMessage[] } | { t: 'request' };

export const CHAT_MAX_LENGTH = 2000;
const HISTORY_MAX = 300;
/** Zuverlässige Datenpakete sind bei LiveKit auf ~15 KB begrenzt */
const PACKET_MAX = 12_000;
const enc = new TextEncoder();
const dec = new TextDecoder();

const valid = (m: unknown): m is CallChatMessage => {
  const x = m as CallChatMessage;
  return (
    !!x &&
    typeof x.id === 'string' &&
    x.id.length <= 40 &&
    typeof x.name === 'string' &&
    typeof x.text === 'string' &&
    x.text.length <= CHAT_MAX_LENGTH &&
    typeof x.at === 'number'
  );
};

export class ChatSync {
  private byId = new Map<string, CallChatMessage>();
  private list: CallChatMessage[] = [];
  private listeners = new Set<() => void>();
  private incomingListeners = new Set<(m: CallChatMessage) => void>();

  constructor(private room: Room) {
    room.on(RoomEvent.DataReceived, this.onData);
    room.on(RoomEvent.ParticipantConnected, this.onJoined);
  }

  dispose() {
    this.room.off(RoomEvent.DataReceived, this.onData);
    this.room.off(RoomEvent.ParticipantConnected, this.onJoined);
  }

  /** Verlauf (neue Referenz bei jeder Änderung – für useSyncExternalStore) */
  messages = () => this.list;

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };

  /** Neue Nachricht von jemand anderem (nicht aus dem nachgeladenen Verlauf) */
  onIncoming(fn: (m: CallChatMessage) => void) {
    this.incomingListeners.add(fn);
    return () => void this.incomingListeners.delete(fn);
  }

  /** Beim Betreten des Anrufs: bisherigen Verlauf erfragen */
  requestHistory() {
    this.publish({ t: 'request' });
  }

  send(text: string): boolean {
    const clean = text.trim().slice(0, CHAT_MAX_LENGTH);
    if (!clean || this.room.state !== 'connected') return false;
    const lp = this.room.localParticipant;
    const m: CallChatMessage = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      from: lp.identity,
      name: lp.name || 'Ich',
      text: clean,
      at: Date.now(),
    };
    this.add([m]);
    this.publish({ t: 'msg', m });
    return true;
  }

  private add(ms: CallChatMessage[]): CallChatMessage[] {
    const added: CallChatMessage[] = [];
    for (const m of ms) {
      if (this.byId.has(m.id)) continue;
      this.byId.set(m.id, m);
      added.push(m);
    }
    if (!added.length) return added;
    let next = [...this.list, ...added];
    if (added.length > 1 || (this.list.length && added[0]!.at < this.list[this.list.length - 1]!.at)) {
      next.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
    }
    if (next.length > HISTORY_MAX) {
      for (const old of next.slice(0, next.length - HISTORY_MAX)) this.byId.delete(old.id);
      next = next.slice(-HISTORY_MAX);
    }
    this.list = next;
    for (const fn of this.listeners) fn();
    return added;
  }

  private publish(msg: Msg, to?: string[]) {
    if (this.room.state !== 'connected' || this.room.remoteParticipants.size === 0) return;
    void this.room.localParticipant
      .publishData(enc.encode(JSON.stringify(msg)), {
        reliable: true,
        topic: MEET_TOPIC_CHAT,
        ...(to ? { destinationIdentities: to } : {}),
      })
      .catch(() => undefined);
  }

  /** Verlauf in Paketen unter der Größengrenze verschicken */
  private sendHistory(to: string) {
    let batch: CallChatMessage[] = [];
    let size = 0;
    for (const m of this.list) {
      const len = JSON.stringify(m).length + 1;
      if (batch.length && size + len > PACKET_MAX) {
        this.publish({ t: 'history', ms: batch }, [to]);
        batch = [];
        size = 0;
      }
      batch.push(m);
      size += len;
    }
    if (batch.length) this.publish({ t: 'history', ms: batch }, [to]);
  }

  /** Neu im Anruf: Verlauf zuschicken (etwas verzögert, bis die Verbindung steht) */
  private onJoined = (p: RemoteParticipant) => {
    if (!this.list.length) return;
    window.setTimeout(() => this.sendHistory(p.identity), 800 + Math.random() * 800);
  };

  private onData = (payload: Uint8Array, participant?: RemoteParticipant, _kind?: unknown, topic?: string) => {
    if (topic !== MEET_TOPIC_CHAT || !participant) return;
    let msg: Msg;
    try {
      msg = JSON.parse(dec.decode(payload)) as Msg;
    } catch {
      return;
    }
    switch (msg.t) {
      case 'msg': {
        if (!valid(msg.m)) return;
        // Absender und Name kommen aus LiveKit, nicht aus der Nachricht
        const m = { ...msg.m, from: participant.identity, name: participant.name || msg.m.name, at: Math.min(msg.m.at, Date.now()) };
        for (const added of this.add([m])) for (const fn of this.incomingListeners) fn(added);
        break;
      }
      case 'history':
        if (Array.isArray(msg.ms)) this.add(msg.ms.filter(valid));
        break;
      case 'request':
        if (this.list.length) this.sendHistory(participant.identity);
        break;
    }
  };
}
