/**
 * Ablauf von Kuvert-Anrufen:
 *  - Anrufe in Chat-Unterhaltungen: Der erste Beitritt startet den Anruf (Anruf-Karte im Verlauf,
 *    Klingeln bei den anderen Mitgliedern per Echtzeit-Ereignis und Web Push).
 *  - Meetings (fester Link, z. B. aus einem Kalendertermin): starten, sobald jemand aus Kuvert beitritt.
 *  - Wer im Anruf ist, ermittelt Kuvert aus den eigenen Beitritten/Austritten und gleicht alle paar
 *    Sekunden mit LiveKit ab (Browser geschlossen, Netz weg …). Kuvert-Benutzer, die nicht (mehr)
 *    dazugehören (aus der Gruppe entfernt, gesperrt, nie eingeladen), wirft der Abgleich hinaus.
 *  - Weitere Kuvert-Benutzer lassen sich in einen laufenden Anruf holen („Person hinzufügen“) – auch
 *    ohne Mitglied der Unterhaltung zu sein.
 *  - Gäste ohne Konto kommen über einen Link: Sie klopfen an (Wartebereich) und erhalten erst nach dem
 *    Zulassen durch jemanden aus Kuvert ein kurzlebiges Token für genau diesen Anruf. Entfernte oder
 *    unbekannte Gäste wirft der Abgleich wieder hinaus.
 *  - Ist niemand aus Kuvert mehr im Anruf, endet er (auch für verbliebene Gäste): Karte mit Dauer und
 *    Teilnehmern, „Verpasst“ für Mitglieder, die nicht dabei waren. Direktanrufe enden nach 45 s ohne
 *    Antwort oder bei Ablehnung.
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { ChatCall, ChatCallInfo, ChatMessage, ChatRing, ChatSystemEvent, MeetCallState, MeetLinkInfo, ServerEvent } from '@kuvert/shared';
import { AppError, BadRequestError } from '../../core/errors.js';
import type { ModuleContext } from '../../core/module.js';
import { users } from '../../core/users.js';
import { callHooks, kuvertCalls } from '../chat/calls.js';
import { chatStore } from '../chat/store.js';
import { pushStore } from '../notifications/push.js';
import { meetConfig } from './config.js';
import { livekit, ROOM_PREFIX } from './livekit.js';
import { joinUrl, meetings, newLinkToken, type Meeting } from './meetings.js';

/** So lange klingelt es (Direktanruf endet danach ohne Antwort) */
const RING_MS = 45_000;
/** Nach dem Token-Abruf gilt man so lange als „im Anruf“, auch wenn LiveKit einen noch nicht meldet */
const JOIN_GRACE_MS = 30_000;
const POLL_MS = 8_000;
/**
 * Wiedereinwahl nach dem Hinauswerfen: LiveKit schickt verbundenen Teilnehmenden gleich nach dem Beitritt
 * ein frisches Token (10 min gültig). Wer hinausgeworfen wurde, kann sich damit erneut einwählen – bis der
 * nächste Abgleich ihn wieder entfernt, und erhält dabei jeweils ein neues Token. Solange eine hinausgeworfene
 * Identität in den letzten KICK_WATCH_MS wieder auftauchte, gleicht Kuvert diesen Anruf daher alle
 * FAST_POLL_MS ab statt alle POLL_MS. Mit dem LiveKit-Webhook (participant_joined) fliegt sie sofort.
 */
const FAST_POLL_MS = 1_500;
const KICK_WATCH_MS = 15 * 60_000;
/** LiveKit-Identität von Gästen */
export const GUEST_PREFIX = 'guest:';
/** Anklopfen ohne Nachfrage des Gastes (Seite geschlossen) verfällt nach … */
const LOBBY_IDLE_MS = 60_000;
/** Höchstens so viele Wartende je Anruf/Meeting und insgesamt */
const LOBBY_MAX_PER_CALL = 20;
const LOBBY_MAX_TOTAL = 500;
/**
 * Höchstens so viele offene Anklopf-Anfragen je IP-Adresse und Anruf/Meeting (sonst füllt einer den Wartebereich).
 * IPv6 zählt je /64-Netz (ipBucket), sonst ließe sich die Grenze mit weiteren Adressen des eigenen Anschlusses umgehen.
 * Großzügig, weil sich viele Gäste eine Adresse teilen können (Büro-NAT, Mobilfunk-CGNAT) – die eigentliche
 * Begrenzung sind LOBBY_MAX_PER_CALL und LOBBY_KNOCKS_PER_MIN je Anruf/Meeting.
 */
const LOBBY_MAX_PER_IP = 10;
/**
 * Höchstens so viele neue Anklopf-Anfragen je Anruf/Meeting und Minute (unabhängig von der Adresse): Wer
 * Wartende abbricht und neu anklopfen lässt, überschwemmt die Teilnehmenden sonst trotz LOBBY_MAX_PER_CALL mit Hinweisen.
 */
const LOBBY_KNOCKS_PER_MIN = 60;
/**
 * Klingeln je Anrufer und Unterhaltung höchstens so oft: Wer einen Anruf startet, auflegt und wieder startet,
 * löst sonst jedes Mal Klingeln, Push und „verpasst“ bei allen Mitgliedern aus. Ein Anruf innerhalb der Sperre
 * startet trotzdem (die Karte im Verlauf zeigt ihn), klingelt aber nicht. Je Anrufer, damit ein Rückruf der
 * angerufenen Person sofort klingelt. Gleiches gilt für „Person hinzufügen“ je Anruf und eingeladener Person.
 */
const RING_COOLDOWN_MS = 30_000;
/**
 * Klingeln je Anrufer und angeklingelter Person über alle Anrufe hinweg höchstens alle PAIR_RING_COOLDOWN_MS
 * (= RING_MS – solange eine Klingel noch offen ist, klingelt dieselbe Person nicht erneut): Sonst ließe sich
 * dieselbe Person über immer neue Anrufe (Gruppen, Meetings, Auflegen und neu Starten) beliebig oft anklingeln.
 * Betrifft Klingeln beim Start und „Person hinzufügen“; der Anruf selbst und die Einladung gelten trotzdem.
 * Die Sperre gilt nur für offene Klingeln: Annehmen, Ablehnen, Anrufende und Ablauf geben sie frei (releasePairRings).
 */
const PAIR_RING_COOLDOWN_MS = RING_MS;
/** „Person hinzufügen“: höchstens so viele Personen je Anrufer und Minute anklingeln (über alle Anrufe) */
const INVITE_RINGS_PER_MIN = 20;
/** Verwaiste Räume so oft aufräumen; der erste Durchlauf erst nach einer kurzen Schonfrist nach dem Start */
const REAP_MS = 60_000;
const REAP_START_MS = 20_000;

const isGuest = (identity: string) => identity.startsWith(GUEST_PREFIX);

/**
 * LiveKit-Identität eines Kuvert-Benutzers: Benutzer-ID plus Gerätekennung. LiveKit wirft bei
 * doppelter Identität die ältere Verbindung hinaus – so kann man mit Laptop und Handy zugleich drin sein.
 */
const DEVICE_SEP = '#';
export const memberIdentity = (userId: string, device: string) => `${userId}${DEVICE_SEP}${device}`;
export const newDeviceId = () => randomBytes(6).toString('hex');
/** Benutzer-ID aus der Identität (ältere Beitritte ohne Gerätekennung bleiben, wie sie sind) */
const userOfIdentity = (identity: string) => identity.split(DEVICE_SEP)[0]!;

interface GuestInfo {
  name: string;
  /** Zugelassen, aber von LiveKit noch nicht gemeldet (Zeitpunkt), sonst null */
  pendingSince: number | null;
  requestId: string;
}

interface ActiveCall {
  id: string;
  /** c:<Unterhaltung> oder m:<Meeting> */
  key: string;
  conversationId: string | null;
  meetingId: string | null;
  /** Titel bei Meetings (Unterhaltungen: aus dem Chat) */
  title: string;
  room: string;
  startedAt: string;
  ownerId: string;
  /** Kuvert-Benutzer gerade im Anruf */
  participants: Set<string>;
  /** War irgendwann dabei (für die Karte im Verlauf) */
  everJoined: Set<string>;
  /** Token abgeholt, aber (noch) nicht von LiveKit bestätigt: userId → Zeitpunkt */
  pending: Map<string, number>;
  declined: Set<string>;
  /** Eingeladene Kuvert-Benutzer, die nicht Mitglied der Unterhaltung sind bzw. ins Meeting geholt wurden */
  invited: Set<string>;
  /** Über den Meeting-Link gestartet (wer danach per Link kommt, steht in invited) */
  linkJoined: Set<string>;
  /** Zugelassene Gäste: LiveKit-Identität → Info */
  guests: Map<string, GuestInfo>;
  everGuests: Set<string>;
  /** Entfernte Gäste: tauchen sie wieder auf, fliegen sie erneut */
  removed: Set<string>;
  /** Hinausgeworfene LiveKit-Identitäten → zuletzt gesehen (schnellerer Abgleich, siehe FAST_POLL_MS) */
  kicked: Map<string, number>;
  /** Laufende Abgleiche (der Takt überspringt den Anruf, solange einer läuft) */
  syncing: number;
  /** Gast-Link dieses Anrufs (nur Unterhaltungen; Meetings haben ihren festen Link) */
  guestToken: string | null;
  messageId: string;
  ringTimer: NodeJS.Timeout | null;
  /** Hat beim Start geklingelt (sonst gibt es auch kein „verpasst“, siehe RING_COOLDOWN_MS) */
  rang: boolean;
  /** Zuletzt per „Person hinzufügen“ angeklingelt: userId → Zeitpunkt */
  inviteRung: Map<string, number>;
  /** Beim Start tatsächlich angeklingelte Mitglieder (nur sie bekommen „verpasst“) */
  rungMembers: Set<string>;
}

interface LobbyRequest {
  id: string;
  /** Anruf-Schlüssel (c:… bzw. m:…) */
  key: string;
  name: string;
  secret: string;
  at: number;
  lastSeen: number;
  status: 'waiting' | 'admitted' | 'denied' | 'ended';
  guestIdentity?: string;
  callId?: string;
  /** Über den Gast-Link eines Anrufs gekommen (fällt beim Widerruf weg) */
  viaCallLink: boolean;
  /** Client-Netz (ipBucket der von Fastify ermittelten IP, TRUST_PROXY beachtet) – Begrenzung je IP */
  ip: string;
}

const calls = new Map<string, ActiveCall>();
const byId = new Map<string, ActiveCall>();
/** Gast-Link eines laufenden Anrufs → Anruf-ID */
const callLinks = new Map<string, string>();
const lobby = new Map<string, LobbyRequest>();
/** Zuletzt geklingelt je Anrufer und Unterhaltung (`<Unterhaltung>:<Benutzer>` → Zeitpunkt) */
const lastRing = new Map<string, number>();
/**
 * Offene Klingeln je Anrufer und angeklingelter Person (`<Anrufer>:<Person>` → Zeitpunkt und Anruf), siehe
 * PAIR_RING_COOLDOWN_MS. Der Anruf, der die Klingel ausgelöst hat, gibt den Eintrag frei, sobald sie nicht mehr offen ist.
 */
const pairRing = new Map<string, { at: number; callId: string }>();
/** Per „Person hinzufügen“ angeklingelte Personen je Anrufer in der laufenden Minute */
const inviteRingWindows = new Map<string, { start: number; n: number }>();

/** Darf der Anrufer diese Person jetzt anklingeln? Wenn ja, wird es für diesen Anruf vermerkt (PAIR_RING_COOLDOWN_MS) */
function takePairRing(callerId: string, targetId: string, now: number, callId: string): boolean {
  const k = `${callerId}:${targetId}`;
  if (now - (pairRing.get(k)?.at ?? 0) < PAIR_RING_COOLDOWN_MS) return false;
  pairRing.set(k, { at: now, callId });
  return true;
}

/**
 * Klingelsperre je Paar freigeben, die dieser Anruf hält – für eine Person (angenommen, abgelehnt) oder alle
 * (Anrufende, Ablauf des Klingelns). Einträge anderer Anrufe bleiben unberührt.
 */
function releasePairRings(callId: string, targetId?: string) {
  const suffix = targetId === undefined ? null : `:${targetId}`;
  for (const [k, v] of pairRing) {
    if (v.callId === callId && (suffix === null || k.endsWith(suffix))) pairRing.delete(k);
  }
}
/** Neue Anklopf-Anfragen je Anruf-Schlüssel in der laufenden Minute */
const knockWindows = new Map<string, { start: number; n: number }>();

let ctxRef: ModuleContext | null = null;
let pollTimer: NodeJS.Timeout | null = null;
let fastTimer: NodeJS.Timeout | null = null;
let reapTimer: NodeJS.Timeout | null = null;

const convKey = (conversationId: string) => `c:${conversationId}`;
const meetingKey = (meetingId: string) => `m:${meetingId}`;

const publish = (userIds: Iterable<string>, event: ServerEvent) => {
  for (const id of userIds) ctxRef?.bus.publish(id, event);
};

const userName = (id: string) => users.get(id)?.name ?? 'Jemand';

/** Kuvert-Gastkonto (eingeladene Externe mit Konto) – nicht zu verwechseln mit Gästen ohne Konto (guest:…) */
const isGuestAccount = (userId: string) => !!users.row(userId)?.is_guest;

/**
 * Name für Klingeln, Push, Einladungen und Gastseite: Gastkonten wählen ihren Namen selbst und sind
 * mit „ (Gast)“ gekennzeichnet (wie im Anruf selbst), damit sich niemand als Kollegin oder Kollege ausgibt
 */
const callerName = (id: string) => (isGuestAccount(id) ? `${userName(id)} (Gast)` : userName(id));

/** Gastkonten dürfen im Anruf keine Gäste zulassen, abweisen oder entfernen und keine Gast-Links sehen */
function requireNoGuestAccount(userId: string) {
  if (isGuestAccount(userId)) throw new AppError(403, 'guest_forbidden', 'Für Gäste nicht verfügbar');
}

/**
 * Darf dieser Kuvert-Benutzer (noch) im Anruf sein? Mitglied der Unterhaltung, eingeladen bzw. per
 * Link beigetreten – und nicht gesperrt. Wer aus der Gruppe entfernt wurde, fliegt beim Abgleich hinaus.
 */
function mayStay(c: ActiveCall, userId: string): boolean {
  const u = users.row(userId);
  if (!u || u.disabled) return false;
  if (c.invited.has(userId) || c.linkJoined.has(userId)) return true;
  return !!c.conversationId && !!chatStore.member(c.conversationId, userId);
}

/** Darf diese LiveKit-Identität im Raum sein? Gäste: zugelassen und nicht entfernt; Kuvert-Benutzer: mayStay */
function identityAllowed(c: ActiveCall, identity: string, may: (userId: string) => boolean = (id) => mayStay(c, id)): boolean {
  if (isGuest(identity)) return c.guests.has(identity) && !c.removed.has(identity);
  return may(userOfIdentity(identity));
}

/** Aus dem LiveKit-Raum werfen und merken (taucht die Identität wieder auf, wird der Anruf öfter abgeglichen) */
function kick(c: ActiveCall, identity: string, why: string) {
  if (!c.kicked.has(identity)) ctxRef?.log.info({ callId: c.id, identity, why }, 'Nicht (mehr) berechtigte Person aus dem Anruf entfernt');
  c.kicked.set(identity, Date.now());
  void livekit.removeParticipant(c.room, identity).catch(() => undefined);
}

function view(c: ActiveCall): ChatCall {
  return { kuvert: true, startedAt: c.startedAt, ownerId: c.ownerId, participantIds: [...c.participants] };
}

/**
 * Stand für eine Person: Gastkonten sehen nur Benutzer, die sie auch im Chat sehen (wie beim Online-Status) –
 * im Anruf können Eingeladene sein, die nicht zur Unterhaltung gehören.
 */
function viewFor(c: ActiveCall, userId: string): ChatCall {
  return chatStore.callFor(view(c), userId);
}

/** Anruf-Karte an die Mitglieder melden – je Person aufbereitet (Gastkonten sehen nicht alle Teilnehmenden) */
function publishCard(members: string[], type: 'chat.message' | 'chat.message.updated', conversationId: string, msg: ChatMessage) {
  for (const id of members) publish([id], { type, conversationId, message: chatStore.messageFor(msg, id) });
}

function cardEvent(c: ActiveCall, endedAt: string | null): ChatSystemEvent {
  const call: ChatCallInfo = {
    startedAt: c.startedAt,
    endedAt,
    participantIds: [...(endedAt ? c.everJoined : c.participants)],
    ...(c.everGuests.size ? { guestCount: c.everGuests.size } : {}),
  };
  return { action: 'call', actorId: c.ownerId, call };
}

function ringInfo(c: ActiveCall, missed = false): ChatRing {
  const conv = chatStore.conversationRow(c.conversationId!);
  return {
    caller: callerName(c.ownerId),
    title: conv.name ?? '',
    direct: conv.kind === 'direct',
    ...(missed ? { missed: true } : {}),
  };
}

/** Anzeigename des Anrufs für eine Person (Einladung, Gastseite) */
function callTitle(c: ActiveCall, forUserId?: string): string {
  if (c.meetingId) return c.title;
  let conv: ReturnType<typeof chatStore.conversationRow>;
  try {
    conv = chatStore.conversationRow(c.conversationId!);
  } catch {
    return 'Anruf'; // Unterhaltung inzwischen gelöscht
  }
  if (conv.name) return conv.name;
  // Direktnachricht: die andere Person bzw. die beiden Beteiligten
  const names = chatStore
    .memberIds(c.conversationId!)
    .filter((id) => id !== forUserId)
    .map(callerName);
  return names.length ? `Anruf mit ${names.join(' und ')}` : 'Anruf';
}

/** Darf diese Person für die Unterhaltung benachrichtigt werden (Chat-Einstellung, stummgeschaltet)? */
function wantsRing(userId: string, conversationId: string | null): boolean {
  const notify = (users.getSettings(userId).modules?.chat as { notify?: boolean } | undefined)?.notify;
  if (notify === false) return false;
  return conversationId ? !chatStore.member(conversationId, userId)?.muted : true;
}

async function sendPush(userId: string, payload: Parameters<typeof pushStore.send>[1]) {
  const ctx = ctxRef;
  if (!ctx?.registry.modules.some((m) => m.id === 'notifications')) return;
  if (!pushStore.hasSubscriptions(userId)) return;
  try {
    await pushStore.send(userId, payload);
  } catch (err) {
    ctx.log.debug({ err }, 'Anruf-Push fehlgeschlagen');
  }
}

function pushRing(userId: string, c: ActiveCall, info: ChatRing) {
  void sendPush(userId, {
    ...(info.missed
      ? { title: `Verpasster Anruf von ${info.caller}`, body: info.direct ? 'Zum Zurückrufen öffnen' : `In ${info.title}` }
      : {
          title: info.direct ? `📞 ${info.caller} ruft an` : `📞 ${info.caller} startet einen Anruf in ${info.title}`,
          body: 'Zum Beitreten öffnen',
          requireInteraction: true,
        }),
    url: `/chat/${encodeURIComponent(c.conversationId!)}${info.missed ? '' : '?call=join'}`,
    // Gleicher Tag: „Verpasst“ ersetzt auf dem Gerät die Klingel-Benachrichtigung
    tag: `chat-call-${c.conversationId}`,
  });
}

/* ───────────── Stand für die Kuvert-Teilnehmenden ───────────── */

function guestLinkOf(c: ActiveCall): string | null {
  if (!meetConfig.get().guests) return null;
  if (c.meetingId) {
    const m = meetings.get(c.meetingId);
    return m ? joinUrl(m.token) : null;
  }
  return c.guestToken ? joinUrl(c.guestToken) : null;
}

/** Stand für eine Person; Gastkonten sehen weder Gast-Link noch Wartebereich (dürfen niemanden zulassen) */
function stateOf(c: ActiveCall, forGuestAccount: boolean): MeetCallState {
  return {
    callId: c.id,
    guestLink: forGuestAccount ? null : guestLinkOf(c),
    guestLinkRevocable: !forGuestAccount && !c.meetingId && !!c.guestToken,
    lobby: forGuestAccount
      ? []
      : [...lobby.values()]
          .filter((r) => r.key === c.key && r.status === 'waiting')
          .sort((a, b) => a.at - b.at)
          .map((r) => ({ id: r.id, name: r.name, at: new Date(r.at).toISOString() })),
    guests: [...c.guests].map(([identity, g]) => ({ identity, name: g.name })),
    invitedIds: [...c.invited].filter((id) => !c.participants.has(id)),
  };
}

/** Stand für eine Person; Gastkonten erfahren nur von Eingeladenen, die sie auch im Chat sehen */
function stateFor(c: ActiveCall, userId: string): MeetCallState {
  if (!isGuestAccount(userId)) return stateOf(c, false);
  const s = stateOf(c, true);
  const visible = chatStore.visibleUserIds(userId);
  return { ...s, invitedIds: s.invitedIds.filter((id) => visible.has(id)) };
}

function publishState(c: ActiveCall) {
  let full: MeetCallState | null = null;
  for (const id of c.participants) {
    publish([id], { type: 'meet.state', state: isGuestAccount(id) ? stateFor(c, id) : (full ??= stateOf(c, false)) });
  }
}

/** Aktuellen Stand an alle melden (Unterhaltung: Mitglieder; immer: Teilnehmende) */
function broadcast(c: ActiveCall) {
  if (c.conversationId) {
    const conversationId = c.conversationId;
    kuvertCalls.set(conversationId, view(c));
    for (const id of chatStore.memberIds(conversationId)) publish([id], { type: 'chat.call', conversationId, call: viewFor(c, id) });
  }
  publishState(c);
}

/* ───────────── Start und Ende ───────────── */

function create(opts: { key: string; conversationId: string | null; meetingId: string | null; title: string; ownerId: string }): ActiveCall {
  const id = randomUUID();
  const base = opts.conversationId ?? opts.meetingId ?? 'x';
  const c: ActiveCall = {
    id,
    key: opts.key,
    conversationId: opts.conversationId,
    meetingId: opts.meetingId,
    title: opts.title,
    room: `${ROOM_PREFIX}${base}-${id.slice(0, 8)}`,
    startedAt: new Date().toISOString(),
    ownerId: opts.ownerId,
    participants: new Set([opts.ownerId]),
    everJoined: new Set([opts.ownerId]),
    pending: new Map([[opts.ownerId, Date.now()]]),
    declined: new Set(),
    invited: new Set(),
    linkJoined: new Set(),
    guests: new Map(),
    everGuests: new Set(),
    removed: new Set(),
    kicked: new Map(),
    syncing: 0,
    guestToken: null,
    messageId: '',
    ringTimer: null,
    rang: false,
    inviteRung: new Map(),
    rungMembers: new Set(),
  };
  calls.set(c.key, c);
  byId.set(c.id, c);
  return c;
}

/**
 * Anruf in einer Unterhaltung bekannt machen, sobald sein LiveKit-Raum steht: Anruf-Karte im Verlauf, Klingeln
 * bei den Mitgliedern (außer bei Wiederholung innerhalb RING_COOLDOWN_MS) und Ende ohne Antwort bei Direktanrufen.
 */
function announceConversationCall(c: ActiveCall) {
  const conversationId = c.conversationId!;
  const conv = chatStore.conversationRow(conversationId);

  // Anruf-Karte im Verlauf (zählt nicht als ungelesen, meldet sich über das Klingeln)
  const msg = chatStore.addSystemMessage(conversationId, cardEvent(c, null));
  c.messageId = msg.id;
  publishCard(chatStore.memberIds(conversationId), 'chat.message', conversationId, msg);

  kuvertCalls.set(conversationId, view(c));
  const now = Date.now();
  const ringKey = `${conversationId}:${c.ownerId}`;
  c.rang = now - (lastRing.get(ringKey) ?? 0) >= RING_COOLDOWN_MS;
  if (c.rang) lastRing.set(ringKey, now);
  else ctxRef?.log.info({ callId: c.id, conversationId }, 'Anruf gestartet, Klingeln wegen kurz zuvor ausgelöstem Klingeln unterdrückt');
  const info = ringInfo(c);
  for (const member of chatStore.memberIds(conversationId)) {
    // Wer schon im Anruf ist (Anrufer, während des Raum-Anlegens Beigetretene), klingelt nicht
    const ring = c.rang && !c.participants.has(member) && wantsRing(member, conversationId) && takePairRing(c.ownerId, member, now, c.id);
    if (ring) c.rungMembers.add(member);
    publish([member], { type: 'chat.call', conversationId, call: viewFor(c, member), ...(ring ? { ring: info } : {}) });
    if (ring) pushRing(member, c, info);
  }

  c.ringTimer = setTimeout(() => {
    c.ringTimer = null;
    // Klingeln beim Start abgelaufen → Sperre je Paar freigeben (Einladungen verfallen über PAIR_RING_COOLDOWN_MS)
    releasePairRings(c.id);
    // Direktanruf ohne Antwort beenden; in Gruppen läuft der Anruf weiter, solange jemand drin ist.
    // Wer schon Gäste oder weitere Personen eingeladen hat, wartet auf diese – kein Abbruch.
    if (conv.kind === 'direct' && c.everJoined.size <= 1 && !c.everGuests.size && !c.guestToken && !c.invited.size) void end(c, 'no_answer');
  }, RING_MS);
  c.ringTimer.unref();
  publishState(c);
}

/**
 * Neuen Anruf mit LiveKit-Raum starten: Der Anruf steht schon in `calls` (gleichzeitige Beitritte schließen sich an,
 * der Abgleich schließt den Raum nicht als verwaist), wird aber erst bekannt gemacht (Karte, Klingeln), wenn
 * CreateRoom geklappt hat. Scheitert es, verschwindet der Anruf spurlos – niemand wird angeklingelt.
 */
async function startWithRoom(c: ActiveCall, announce: (c: ActiveCall) => void): Promise<void> {
  try {
    await livekit.createRoom(c.room);
  } catch (err) {
    discard(c);
    throw err;
  }
  if (calls.get(c.key) !== c) {
    // Währenddessen beendet (z. B. Anrufe abgeschaltet)
    closeOrphan(c.room, 'Anruf während des Starts beendet');
    throw new AppError(410, 'call_ended', 'Der Anruf ist bereits vorbei');
  }
  try {
    announce(c);
  } catch (err) {
    // z. B. Unterhaltung währenddessen gelöscht
    void end(c, 'empty');
    throw err;
  }
}

/** Nicht zustande gekommenen Anruf (LiveKit-Raum ließ sich nicht anlegen) ohne Karte und Klingeln verwerfen */
function discard(c: ActiveCall) {
  if (calls.get(c.key) !== c) return;
  calls.delete(c.key);
  byId.delete(c.id);
  if (c.ringTimer) clearTimeout(c.ringTimer);
  if (c.conversationId) {
    const conversationId = c.conversationId;
    // Hat sich währenddessen jemand angeschlossen, wurde der Anruf schon gemeldet – wieder austragen
    if (kuvertCalls.delete(conversationId)) {
      for (const id of chatStore.memberIds(conversationId)) publish([id], { type: 'chat.call', conversationId, call: null });
    }
  }
  ctxRef?.log.warn({ callId: c.id }, 'Anruf nicht gestartet: LiveKit-Raum ließ sich nicht anlegen');
}

async function startMeetingCall(m: Meeting, userId: string): Promise<ActiveCall> {
  const c = create({ key: meetingKey(m.id), conversationId: null, meetingId: m.id, title: m.title, ownerId: userId });
  c.linkJoined.add(userId);
  await startWithRoom(c, publishState);
  return c;
}

async function end(c: ActiveCall, reason: 'empty' | 'no_answer' | 'declined' | 'ended' | 'shutdown') {
  if (calls.get(c.key) !== c) return;
  calls.delete(c.key);
  byId.delete(c.id);
  if (c.conversationId) kuvertCalls.delete(c.conversationId);
  if (c.ringTimer) clearTimeout(c.ringTimer);
  if (c.guestToken) callLinks.delete(c.guestToken);
  // Keine Klingel dieses Anrufs ist mehr offen → Wiederwahl darf sofort wieder klingeln
  releasePairRings(c.id);

  // Wartebereich: Gäste dieses Anrufs sind fertig; bei Meetings warten Anklopfende weiter auf den nächsten Beitritt
  for (const r of lobby.values()) {
    if (r.key !== c.key) continue;
    if (r.status === 'admitted' || (r.status === 'waiting' && r.viaCallLink)) r.status = 'ended';
  }

  // Eingeladene, die nicht beigetreten sind: Klingeln beenden
  const title = callTitle(c);
  for (const id of c.invited) {
    if (!c.participants.has(id)) publish([id], { type: 'meet.invite', callId: c.id, title, caller: callerName(c.ownerId), active: false });
  }

  if (c.conversationId) {
    const conversationId = c.conversationId;
    const endedAt = new Date().toISOString();
    const members = chatStore.memberIds(conversationId);
    try {
      const msg = chatStore.updateSystemMessage(c.messageId, cardEvent(c, endedAt));
      publishCard(members, 'chat.message.updated', conversationId, msg);
    } catch {
      /* Unterhaltung inzwischen gelöscht */
    }

    let missedInfo: ChatRing | null = null;
    try {
      missedInfo = ringInfo(c, true);
    } catch {
      /* Unterhaltung gelöscht: kein „verpasst“ mehr */
    }
    // Sofort wieder vorbei (z. B. Verbindung des Anrufers gescheitert): kein „verpasst“
    const tooShort = reason === 'empty' && Date.now() - new Date(c.startedAt).getTime() < 4_000;
    for (const member of members) {
      // Verpasst: nie beigetreten, nicht abgelehnt; nicht beim Herunterfahren und nicht ohne Klingeln
      // (RING_COOLDOWN_MS bzw. PAIR_RING_COOLDOWN_MS – sonst wäre „verpasst“ selbst der Spam)
      const missed =
        !!missedInfo &&
        c.rungMembers.has(member) &&
        reason !== 'shutdown' &&
        !tooShort &&
        !c.everJoined.has(member) &&
        !c.declined.has(member) &&
        wantsRing(member, conversationId);
      publish([member], { type: 'chat.call', conversationId, call: null, ...(missed ? { ring: missedInfo! } : {}) });
      if (missed) pushRing(member, c, missedInfo!);
    }
  }

  if (reason !== 'shutdown') {
    try {
      await livekit.deleteRoom(c.room);
    } catch (err) {
      ctxRef?.log.debug({ err }, 'LiveKit-Raum ließ sich nicht schließen');
    }
  }
}

/** Mit LiveKit abgleichen: wer ist wirklich (noch) im Raum? */
/** Abgelaufene spontane Meetings höchstens alle 10 Minuten aufräumen */
let lastCleanup = 0;

async function poll() {
  const now = Date.now();
  if (now - lastCleanup > 10 * 60_000) {
    lastCleanup = now;
    try {
      const n = meetings.deleteExpired((id) => calls.has(meetingKey(id)));
      if (n) ctxRef?.log.info({ count: n }, 'Abgelaufene spontane Meetings entfernt');
    } catch (err) {
      ctxRef?.log.warn({ err }, 'Aufräumen der Meetings fehlgeschlagen');
    }
  }
  // Abgelaufene Sperren fürs Klingeln und Anklopf-Zähler aufräumen
  for (const [k, at] of lastRing) if (now - at >= RING_COOLDOWN_MS) lastRing.delete(k);
  for (const [k, w] of knockWindows) if (now - w.start >= 60_000) knockWindows.delete(k);
  for (const [k, v] of pairRing) if (now - v.at >= PAIR_RING_COOLDOWN_MS) pairRing.delete(k);
  for (const [k, w] of inviteRingWindows) if (now - w.start >= 60_000) inviteRingWindows.delete(k);
  // Verwaiste Anklopf-Anfragen (Seite geschlossen) und erledigte aufräumen
  const touched = new Set<string>();
  for (const [id, r] of lobby) {
    const idle = now - r.lastSeen > LOBBY_IDLE_MS;
    if ((r.status === 'waiting' && idle) || (r.status !== 'waiting' && idle && r.status !== 'admitted') || now - r.lastSeen > 12 * 3600_000) {
      lobby.delete(id);
      if (r.status === 'waiting') touched.add(r.key);
    }
  }
  for (const key of touched) {
    const c = calls.get(key);
    if (c) publishState(c);
  }

  // Anrufe, in denen gerade ein Abgleich läuft (z. B. der schnelle Takt), überspringen
  for (const c of [...calls.values()]) if (!c.syncing) await sync(c);
}

/** Anrufe, in denen kürzlich eine hinausgeworfene Identität (wieder) auftauchte – alte Einträge verfallen */
function watched(c: ActiveCall, now: number): boolean {
  for (const [identity, at] of c.kicked) if (now - at > KICK_WATCH_MS) c.kicked.delete(identity);
  return c.kicked.size > 0;
}

/** Schneller Takt: nur Anrufe mit kürzlich Hinausgeworfenen, damit eine Wiedereinwahl nur kurz währt */
let fastBusy = false;
async function fastPoll() {
  if (fastBusy) return;
  fastBusy = true;
  try {
    const now = Date.now();
    await Promise.all([...calls.values()].filter((c) => !c.syncing && watched(c, now)).map((c) => sync(c)));
  } finally {
    fastBusy = false;
  }
}

/* ───────────── Verwaiste LiveKit-Räume ───────────── */

const isKuvertRoom = (room: string) => room.startsWith(ROOM_PREFIX);
/** Gehört der Raum zu einem laufenden Anruf? (Nachschlagen erst nach der LiveKit-Antwort, ohne await dazwischen) */
const activeRoom = (room: string) => [...calls.values()].some((c) => c.room === room);

/** Kuvert-Raum ohne laufenden Anruf schließen – alle darin fliegen hinaus, erneuerte Tokens taugen nichts mehr */
function closeOrphan(room: string, why: string) {
  ctxRef?.log.info({ room, why }, 'Verwaisten LiveKit-Raum ohne laufenden Anruf geschlossen');
  void livekit.deleteRoom(room).catch((err) => ctxRef?.log.debug({ err, room }, 'Verwaister LiveKit-Raum ließ sich nicht schließen'));
}

/**
 * Räume mit Kuvert-Präfix, zu denen kein Anruf läuft, schließen: nach einem Neustart (Anrufe liegen nur im
 * Speicher) bzw. wenn LiveKit einen beendeten Raum für jemanden mit erneuertem Token neu angelegt hat
 * (room.auto_create). Ein neuer Anruf steht in `calls`, bevor sein Raum angelegt bzw. ein Token ausgestellt
 * wird; geprüft wird erst nach der Antwort von LiveKit – ein gerade startender Anruf wird also nie erfasst.
 */
let reaping = false;
async function reapOrphans() {
  if (reaping || !meetConfig.ready()) return;
  reaping = true;
  try {
    const rooms = await livekit.listRooms();
    for (const r of rooms) if (isKuvertRoom(r.name) && !activeRoom(r.name)) closeOrphan(r.name, 'Abgleich');
  } catch (err) {
    ctxRef?.log.debug({ err }, 'LiveKit-Räume nicht abrufbar');
  } finally {
    reaping = false;
  }
}

/** Einen Anruf mit LiveKit abgleichen; wer nicht (mehr) hineindarf, fliegt hinaus */
async function sync(c: ActiveCall) {
  c.syncing++;
  try {
    await syncCall(c);
  } catch (err) {
    ctxRef?.log.warn({ err, callId: c.id }, 'Abgleich des Anrufs fehlgeschlagen');
  } finally {
    c.syncing--;
  }
}

async function syncCall(c: ActiveCall) {
  let present: string[];
  try {
    present = await livekit.participants(c.room);
  } catch (err) {
    ctxRef?.log.debug({ err }, 'LiveKit-Teilnehmer nicht abrufbar');
    return;
  }
  if (calls.get(c.key) !== c) return;
  const t = Date.now();

  // Kuvert-Benutzer – nur Mitglieder, Eingeladene und per Link Beigetretene; alle anderen
  // (z. B. aus der Gruppe entfernt, gesperrt) mit ihrem womöglich noch gültigen Token hinauswerfen
  const next = new Set<string>();
  const allowed = new Map<string, boolean>();
  const may = (userId: string) => {
    let ok = allowed.get(userId);
    if (ok === undefined) allowed.set(userId, (ok = mayStay(c, userId)));
    return ok;
  };
  for (const identity of present) {
    if (isGuest(identity)) continue;
    if (identityAllowed(c, identity, may)) next.add(userOfIdentity(identity));
    else kick(c, identity, 'Abgleich');
  }
  for (const [userId, at] of c.pending) {
    if (next.has(userId) || !may(userId)) c.pending.delete(userId);
    else if (t - at < JOIN_GRACE_MS) next.add(userId);
    else c.pending.delete(userId);
  }
  for (const id of next) {
    c.everJoined.add(id);
    releasePairRings(c.id, id); // angenommen → Klingel nicht mehr offen
  }
  let changed = next.size !== c.participants.size || [...next].some((id) => !c.participants.has(id));
  const joinedNow = [...next].filter((id) => !c.participants.has(id));
  c.participants = next;

  // Gäste: unbekannte/entfernte hinauswerfen, gegangene austragen
  const guestsHere = new Set(present.filter(isGuest));
  for (const identity of guestsHere) {
    if (!identityAllowed(c, identity)) {
      kick(c, identity, 'Abgleich');
      continue;
    }
    const g = c.guests.get(identity)!;
    if (g.pendingSince !== null) g.pendingSince = null;
  }
  for (const [identity, g] of c.guests) {
    if (guestsHere.has(identity)) continue;
    if (g.pendingSince !== null && t - g.pendingSince < JOIN_GRACE_MS) continue;
    c.guests.delete(identity);
    const r = lobby.get(g.requestId);
    if (r) r.status = 'ended';
    changed = true;
  }

  if (!next.size) await end(c, 'empty');
  else if (changed) {
    broadcast(c);
    // Neu Hinzugekommene brauchen den vollen Stand (Wartebereich, Gäste)
    for (const id of joinedNow) publish([id], { type: 'meet.state', state: stateFor(c, id) });
  }
}

/* ───────────── Prüfungen ───────────── */

function requireCall(callId: string): ActiveCall {
  const c = byId.get(callId);
  if (!c) throw new AppError(410, 'call_ended', 'Der Anruf ist bereits vorbei');
  return c;
}

/** Nur wer selbst (aus Kuvert) im Anruf ist, darf einladen, zulassen und Gäste entfernen (Gastkonten: nur einladen) */
function requireParticipant(c: ActiveCall, userId: string) {
  if (!c.participants.has(userId)) throw new AppError(403, 'not_in_call', 'Nur wer im Anruf ist, kann das tun');
}

function requireGuestsAllowed() {
  if (!meetConfig.get().guests) throw new AppError(403, 'meet_guests_disabled', 'Gäste sind für Anrufe nicht freigeschaltet');
}

const secretOk = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

function requireRequest(requestId: string, secret: string): LobbyRequest {
  const r = lobby.get(requestId);
  if (!r || !secretOk(r.secret, secret)) throw new AppError(404, 'not_found', 'Anfrage nicht gefunden oder abgelaufen');
  return r;
}

/** Einladungslink auflösen: Gast-Link eines laufenden Anrufs oder Meeting-Link */
function resolveLink(token: string): { call: ActiveCall | null; meeting: Meeting | null; key: string } | null {
  const callId = callLinks.get(token);
  if (callId) {
    const c = byId.get(callId);
    return c ? { call: c, meeting: null, key: c.key } : null;
  }
  const m = meetings.byToken(token);
  if (!m) return null;
  return { call: calls.get(meetingKey(m.id)) ?? null, meeting: m, key: meetingKey(m.id) };
}

function enter(c: ActiveCall, userId: string) {
  c.pending.set(userId, Date.now());
  c.declined.delete(userId);
  releasePairRings(c.id, userId); // angenommen → Klingel nicht mehr offen
  const isNew = !c.participants.has(userId);
  c.participants.add(userId);
  c.everJoined.add(userId);
  if (isNew) {
    broadcast(c);
    // Eingeladene: auf anderen Geräten nicht mehr klingeln lassen
    if (c.invited.has(userId)) publish([userId], { type: 'meet.invite', callId: c.id, title: callTitle(c, userId), caller: callerName(c.ownerId), active: false });
  } else publish([userId], { type: 'meet.state', state: stateFor(c, userId) });
}

export interface CallJoin {
  callId: string;
  room: string;
  conversationId: string | null;
  title: string;
  /** Darf den Anruf für alle beenden (wer ihn gestartet bzw. das Meeting angelegt hat) */
  host: boolean;
  /** LiveKit-Raum gerade beim Start angelegt (ensureRoom entfällt) */
  roomReady?: boolean;
}

/** Besitzer des Meetings (bei Meetings) */
const ownsMeeting = (c: ActiveCall, userId: string) => !!c.meetingId && meetings.get(c.meetingId)?.ownerId === userId;

/** Gastgeber: wer den Anruf gestartet hat bzw. bei Meetings auch, wer das Meeting angelegt hat */
function isHost(c: ActiveCall, userId: string): boolean {
  return c.ownerId === userId || ownsMeeting(c, userId);
}

const joinInfo = (c: ActiveCall, userId: string): CallJoin => ({
  callId: c.id,
  room: c.room,
  conversationId: c.conversationId,
  title: c.meetingId ? c.title : c.conversationId && chatStore.member(c.conversationId, userId) ? '' : callTitle(c, userId),
  host: isHost(c, userId),
});

export const meetCalls = {
  init(ctx: ModuleContext) {
    ctxRef = ctx;
    pollTimer = setInterval(() => void poll(), POLL_MS);
    pollTimer.unref();
    fastTimer = setInterval(() => void fastPoll(), FAST_POLL_MS);
    fastTimer.unref();
    // Verwaiste Räume: erster Durchlauf nach einer Schonfrist, danach regelmäßig
    reapTimer = setTimeout(function reap() {
      void reapOrphans();
      reapTimer = setTimeout(reap, REAP_MS);
      reapTimer.unref();
    }, REAP_START_MS);
    reapTimer.unref();
    // Mitglied aus der Gruppe entfernt bzw. ausgetreten: sofort abgleichen (und hinauswerfen), nicht erst beim nächsten Takt
    callHooks.membersChanged = (conversationId) => {
      const c = calls.get(convKey(conversationId));
      if (c) void sync(c);
    };
  },

  async shutdown() {
    if (pollTimer) clearInterval(pollTimer);
    if (fastTimer) clearInterval(fastTimer);
    if (reapTimer) clearTimeout(reapTimer);
    pollTimer = null;
    fastTimer = null;
    reapTimer = null;
    callHooks.membersChanged = undefined;
    for (const c of [...calls.values()]) await end(c, 'shutdown');
  },

  /**
   * Anruf in einer Unterhaltung starten oder beitreten (Mitglieder und Eingeladene). Ein neuer Anruf klingelt
   * erst, wenn sein LiveKit-Raum angelegt ist; scheitert das, gibt es weder Anruf noch Karte noch Klingeln.
   */
  async joinConversation(conversationId: string, userId: string): Promise<CallJoin> {
    const c = calls.get(convKey(conversationId));
    if (c?.invited.has(userId)) {
      enter(c, userId);
      return joinInfo(c, userId);
    }
    chatStore.requireMember(conversationId, userId);
    if (c) {
      enter(c, userId);
      return joinInfo(c, userId);
    }
    const started = create({ key: convKey(conversationId), conversationId, meetingId: null, title: '', ownerId: userId });
    await startWithRoom(started, announceConversationCall);
    return { ...joinInfo(started, userId), roomReady: true };
  },

  /** Laufendem Anruf per ID beitreten (Einladung „Person hinzufügen“) */
  joinById(callId: string, userId: string): CallJoin {
    const c = requireCall(callId);
    if (!mayStay(c, userId)) throw new AppError(403, 'not_invited', 'Du bist zu diesem Anruf nicht eingeladen');
    enter(c, userId);
    return joinInfo(c, userId);
  },

  /** Angemeldet über einen Einladungslink: direkt als Kuvert-Benutzer hinein */
  async joinByLink(token: string, userId: string): Promise<CallJoin> {
    const link = resolveLink(token);
    if (!link) throw new AppError(404, 'not_found', 'Der Link ist ungültig oder abgelaufen');
    // Gastkonten kommen über einen Link nicht direkt hinein (sonst wären sie per Link sofort im Anruf und
    // dauerhaft „eingeladen“), sondern klopfen wie externe Gäste an – außer sie dürfen ohnehin hinein
    // (Mitglied der Unterhaltung, eingeladen bzw. schon per Link drin) oder das Meeting gehört ihnen
    if (isGuestAccount(userId)) {
      const ok = link.call ? mayStay(link.call, userId) : !!link.meeting && link.meeting.ownerId === userId;
      if (!ok) throw new AppError(403, 'guest_account_must_knock', 'Mit einem Gastkonto bitte über den Link anklopfen – jemand im Anruf lässt dich dann herein');
    }
    // Gast-Link eines Anrufs in einer Unterhaltung: Er ist für Gäste ohne Konto gedacht. Kuvert-Benutzer
    // ohne Zugang (nicht Mitglied, nicht eingeladen – z. B. gerade aus der Gruppe entfernt) kommen darüber
    // nicht direkt hinein und landeten sonst dauerhaft in `invited`, sondern klopfen ebenfalls an.
    // Meeting-Links bleiben für angemeldete Benutzer direkt nutzbar (dafür sind sie da).
    if (link.call && !link.call.meetingId && !mayStay(link.call, userId)) {
      throw new AppError(403, 'must_knock', 'Du gehörst nicht zu dieser Unterhaltung – bitte über den Link anklopfen, jemand im Anruf lässt dich dann herein');
    }
    if (link.call) {
      // Meetings: wer per Link kommt, gilt als eingeladen (Unterhaltungen: schon über mayStay berechtigt)
      if (link.call.meetingId && !link.call.participants.has(userId)) link.call.invited.add(userId);
      enter(link.call, userId);
      return joinInfo(link.call, userId);
    }
    if (!link.meeting) throw new AppError(410, 'call_ended', 'Der Anruf ist bereits vorbei');
    const c = await startMeetingCall(link.meeting, userId);
    return { ...joinInfo(c, userId), roomReady: true };
  },

  async leave(callId: string, userId: string, device?: string) {
    const c = byId.get(callId);
    if (!c) return;
    c.pending.delete(userId);
    if (!c.participants.has(userId)) return;
    if (device) {
      // Mit einem weiteren Gerät noch im Anruf? Dann bleibt man Teilnehmer, der Anruf läuft weiter
      const own = memberIdentity(userId, device);
      try {
        const present = await livekit.participants(c.room);
        if (byId.get(callId) !== c) return;
        if (present.some((id) => id !== own && !isGuest(id) && userOfIdentity(id) === userId)) return;
      } catch {
        /* LiveKit nicht erreichbar: wie bisher austragen */
      }
    }
    if (!c.participants.delete(userId)) return;
    if (!c.participants.size) void end(c, 'empty');
    else broadcast(c);
  },

  /** Anruf für alle beenden (nur Gastgeber) – auch Gäste fliegen hinaus, der LiveKit-Raum wird geschlossen */
  async endForAll(callId: string, userId: string) {
    const c = requireCall(callId);
    if (!isHost(c, userId)) throw new AppError(403, 'not_host', 'Nur wer den Anruf gestartet hat, kann ihn für alle beenden');
    // Wer den Anruf gestartet hat, inzwischen aber nicht mehr dazugehört (aus der Gruppe entfernt, gesperrt), beendet
    // ihn nicht mehr für alle; Meeting-Besitzer dürfen es immer (solange ihr Konto aktiv ist)
    const u = users.row(userId);
    if (!u || u.disabled || !(mayStay(c, userId) || ownsMeeting(c, userId))) {
      throw new AppError(403, 'not_host', 'Du gehörst nicht mehr zu diesem Anruf und kannst ihn nicht für alle beenden');
    }
    ctxRef?.log.info({ callId: c.id, by: userId }, 'Anruf für alle beendet');
    await end(c, 'ended');
  },

  /** Austritt über die Unterhaltung (ältere Clients) */
  leaveConversation(conversationId: string, userId: string) {
    const c = calls.get(convKey(conversationId));
    if (c) void this.leave(c.id, userId);
  },

  /** Klingeln ablehnen; ein Direktanruf endet damit */
  decline(conversationId: string, userId: string) {
    chatStore.requireMember(conversationId, userId);
    const c = calls.get(convKey(conversationId));
    if (!c) return;
    c.declined.add(userId);
    releasePairRings(c.id, userId); // abgelehnt → Klingel nicht mehr offen
    const conv = chatStore.conversationRow(conversationId);
    for (const id of c.participants) {
      // Gastkonten (z. B. eingeladen, ohne Mitglied zu sein) erfahren nur von Personen, die sie auch im Chat sehen
      const known = !isGuestAccount(id) || chatStore.visibleUserIds(id).has(userId);
      publish([id], { type: 'chat.call', conversationId, call: viewFor(c, id), ...(known ? { declinedBy: userId } : {}) });
    }
    if (conv.kind === 'direct' && c.everJoined.size <= 1 && !c.invited.size && !c.everGuests.size) void end(c, 'declined');
  },

  /** Einladung („Person hinzufügen“) ablehnen */
  declineInvite(callId: string, userId: string) {
    const c = byId.get(callId);
    // Schon im Anruf (z. B. „Ablehnen“ auf einem zweiten Gerät): eingeladen bleiben – sonst wirft der
    // Abgleich die Person hinaus, weil sie ohne Einladung nicht mehr hineindarf
    if (!c || c.participants.has(userId) || c.pending.has(userId)) return;
    if (!c.invited.delete(userId)) return;
    releasePairRings(c.id, userId); // abgelehnt → Klingel nicht mehr offen
    publish([userId], { type: 'meet.invite', callId: c.id, title: callTitle(c, userId), caller: callerName(c.ownerId), active: false });
    publishState(c);
  },

  /**
   * Weitere Kuvert-Benutzer in den laufenden Anruf holen. Eingeladen (darf beitreten) wird jede sichtbare Person;
   * angeklingelt (Hinweis, Push) nur innerhalb der Klingelsperren – je Anruf und Person (RING_COOLDOWN_MS), je
   * Anrufer und Person über alle Anrufe (PAIR_RING_COOLDOWN_MS) und je Anrufer und Minute (INVITE_RINGS_PER_MIN).
   * Liefert die Personen, die wegen einer Sperre nicht angeklingelt wurden.
   */
  invite(callId: string, byUserId: string, userIds: string[]): { notRung: string[] } {
    const c = requireCall(callId);
    requireParticipant(c, byUserId);
    const caller = callerName(byUserId);
    const now = Date.now();
    let win = inviteRingWindows.get(byUserId);
    if (!win || now - win.start >= 60_000) inviteRingWindows.set(byUserId, (win = { start: now, n: 0 }));
    const notRung: string[] = [];
    // Nur Personen, die man auch im Chat sieht (Gäste sehen nicht alle Benutzer)
    const visible = chatStore.visibleUserIds(byUserId);
    for (const id of new Set(userIds)) {
      if (!visible.has(id)) continue;
      const u = users.get(id);
      if (!u || users.require(id).disabled || c.participants.has(id)) continue;
      c.invited.add(id);
      // Dieselbe Person höchstens alle RING_COOLDOWN_MS anklingeln (sonst Dauerklingeln/Push-Spam per Wiederholung),
      // über alle Anrufe höchstens alle PAIR_RING_COOLDOWN_MS und insgesamt höchstens INVITE_RINGS_PER_MIN Personen je Minute
      if (now - (c.inviteRung.get(id) ?? 0) < RING_COOLDOWN_MS || win.n >= INVITE_RINGS_PER_MIN || !takePairRing(byUserId, id, now, c.id)) {
        notRung.push(id);
        continue;
      }
      win.n++;
      c.inviteRung.set(id, now);
      const title = callTitle(c, id);
      publish([id], { type: 'meet.invite', callId: c.id, title, caller, active: true });
      if (wantsRing(id, null)) {
        void sendPush(id, {
          title: `📞 ${caller} holt dich in einen Anruf`,
          body: title,
          requireInteraction: true,
          url: `/?meetInvite=${c.id}`,
          tag: `meet-invite-${c.id}`,
        });
      }
    }
    if (notRung.length) ctxRef?.log.info({ callId: c.id, by: byUserId, count: notRung.length }, 'Einladung ohne Klingeln (Klingelsperre)');
    publishState(c);
    return { notRung };
  },

  /** Stand für den Einladen-Bereich */
  state(callId: string, userId: string): MeetCallState {
    const c = requireCall(callId);
    requireParticipant(c, userId);
    return stateFor(c, userId);
  },

  /** Gast-Link des Anrufs anlegen (bzw. vorhandenen liefern) */
  guestLink(callId: string, userId: string): string {
    requireGuestsAllowed();
    const c = requireCall(callId);
    requireParticipant(c, userId);
    requireNoGuestAccount(userId);
    if (!c.meetingId && !c.guestToken) {
      c.guestToken = newLinkToken();
      callLinks.set(c.guestToken, c.id);
      publishState(c);
    }
    return guestLinkOf(c)!;
  },

  /** Gast-Link widerrufen: Wer noch anklopft, wird abgewiesen; zugelassene Gäste bleiben */
  revokeGuestLink(callId: string, userId: string) {
    const c = requireCall(callId);
    requireParticipant(c, userId);
    requireNoGuestAccount(userId);
    if (c.meetingId || !c.guestToken) return;
    callLinks.delete(c.guestToken);
    c.guestToken = null;
    for (const r of lobby.values()) if (r.key === c.key && r.status === 'waiting' && r.viaCallLink) r.status = 'denied';
    publishState(c);
  },

  /** Anklopfenden Gast zulassen bzw. abweisen (nur Kuvert-Benutzer im Anruf, keine Gastkonten) */
  answer(requestId: string, userId: string, admit: boolean) {
    const r = lobby.get(requestId);
    if (!r || r.status !== 'waiting') throw new AppError(404, 'not_found', 'Die Anfrage ist nicht mehr offen');
    const c = calls.get(r.key);
    if (!c) throw new AppError(410, 'call_ended', 'Der Anruf ist bereits vorbei');
    requireParticipant(c, userId);
    // Unabhängig von der Routen-Freigabe: Gastkonten lassen niemanden herein
    requireNoGuestAccount(userId);
    if (admit) {
      requireGuestsAllowed();
      const identity = `${GUEST_PREFIX}${randomUUID()}`;
      r.status = 'admitted';
      r.guestIdentity = identity;
      r.callId = c.id;
      c.guests.set(identity, { name: r.name, pendingSince: Date.now(), requestId: r.id });
      c.everGuests.add(identity);
      ctxRef?.log.info({ callId: c.id, by: userId }, 'Gast im Anruf zugelassen');
    } else {
      r.status = 'denied';
    }
    publishState(c);
  },

  /** Gast aus dem Anruf entfernen */
  async removeGuest(callId: string, userId: string, identity: string) {
    const c = requireCall(callId);
    requireParticipant(c, userId);
    requireNoGuestAccount(userId);
    if (!isGuest(identity)) throw new BadRequestError('Nur Gäste lassen sich entfernen');
    const g = c.guests.get(identity);
    c.guests.delete(identity);
    c.removed.add(identity);
    // Mit dem von LiveKit erneuerten Token könnte der Gast gleich wieder hinein → öfter abgleichen
    c.kicked.set(identity, Date.now());
    if (g) {
      const r = lobby.get(g.requestId);
      if (r) r.status = 'ended';
    }
    publishState(c);
    await livekit.removeParticipant(c.room, identity);
  },

  /**
   * LiveKit-Webhook „participant_joined“ (Signatur bereits geprüft): Wer nicht hineindarf, fliegt sofort –
   * nicht erst beim nächsten Abgleich. Kuvert-Räume ohne laufenden Anruf werden sofort geschlossen;
   * fremde Räume (anderes Präfix) bleiben unberührt.
   */
  participantJoined(room: string, identity: string) {
    const c = [...calls.values()].find((x) => x.room === room);
    if (!c) {
      if (isKuvertRoom(room)) closeOrphan(room, 'Webhook participant_joined');
      return;
    }
    if (identityAllowed(c, identity)) return;
    kick(c, identity, 'Webhook');
  },

  /** LiveKit-Webhook „room_started“: Kuvert-Raum ohne laufenden Anruf (z. B. von LiveKit neu angelegt) sofort schließen */
  roomStarted(room: string) {
    if (isKuvertRoom(room) && !activeRoom(room)) closeOrphan(room, 'Webhook room_started');
  },

  /**
   * LiveKit-Raum eines laufenden Anrufs anlegen, bevor ein Token ausgestellt wird (nötig bei
   * room.auto_create: false; sonst unschädlich). Endet der Anruf währenddessen, wird der Raum wieder
   * geschlossen und der Beitritt abgelehnt.
   */
  async ensureRoom(callId: string): Promise<void> {
    const c = requireCall(callId);
    await livekit.createRoom(c.room);
    if (byId.get(callId) !== c) {
      closeOrphan(c.room, 'Anruf während des Beitritts beendet');
      throw new AppError(410, 'call_ended', 'Der Anruf ist bereits vorbei');
    }
  },

  /* ───────────── Öffentlich (Gäste) ───────────── */

  linkInfo(token: string): MeetLinkInfo {
    const link = resolveLink(token);
    if (!link) throw new AppError(404, 'not_found', 'Der Link ist ungültig oder abgelaufen');
    if (link.meeting) {
      return {
        kind: 'meeting',
        title: link.meeting.title,
        host: callerName(link.meeting.ownerId),
        active: !!link.call,
        guestsAllowed: meetConfig.get().guests,
      };
    }
    const c = link.call!;
    return { kind: 'call', title: callTitle(c), host: callerName(c.ownerId), active: true, guestsAllowed: meetConfig.get().guests };
  },

  /** Gast klopft an */
  knock(token: string, name: string, ip: string): { requestId: string; secret: string } {
    requireGuestsAllowed();
    const link = resolveLink(token);
    if (!link) throw new AppError(404, 'not_found', 'Der Link ist ungültig oder abgelaufen');
    const waiting = [...lobby.values()].filter((r) => r.status === 'waiting');
    const here = waiting.filter((r) => r.key === link.key);
    if (waiting.length >= LOBBY_MAX_TOTAL || here.length >= LOBBY_MAX_PER_CALL) {
      throw new AppError(429, 'lobby_full', 'Gerade warten zu viele Personen – bitte später erneut versuchen');
    }
    if (here.filter((r) => r.ip === ip).length >= LOBBY_MAX_PER_IP) {
      throw new AppError(429, 'lobby_full_ip', 'Aus deinem Netz klopfen gerade schon mehrere Personen an – bitte warten, bis sie hereingelassen wurden');
    }
    // Neue Anfragen je Anruf/Meeting und Minute begrenzen (über alle Adressen)
    const now = Date.now();
    let win = knockWindows.get(link.key);
    if (!win || now - win.start >= 60_000) knockWindows.set(link.key, (win = { start: now, n: 0 }));
    if (win.n >= LOBBY_KNOCKS_PER_MIN) {
      throw new AppError(429, 'lobby_busy', 'Gerade klopfen sehr viele Personen an – bitte in einer Minute erneut versuchen');
    }
    win.n++;
    const r: LobbyRequest = {
      id: randomUUID(),
      key: link.key,
      name,
      secret: newLinkToken(),
      at: now,
      lastSeen: now,
      status: 'waiting',
      viaCallLink: !link.meeting,
      ip,
    };
    lobby.set(r.id, r);
    if (link.call) publishState(link.call);
    return { requestId: r.id, secret: r.secret };
  },

  /** Gast fragt nach dem Stand; bei Zulassung liefert er die Angaben für das Token */
  lobbyStatus(
    requestId: string,
    secret: string,
  ): { status: 'waiting' | 'denied' | 'ended' } | { status: 'admitted'; callId: string; room: string; identity: string; name: string; title: string } {
    const r = requireRequest(requestId, secret);
    r.lastSeen = Date.now();
    if (r.status !== 'admitted') {
      // Meeting ohne laufenden Anruf bzw. widerrufener Link: weiter warten oder vorbei
      if (r.status === 'waiting' && r.viaCallLink && !calls.has(r.key)) r.status = 'ended';
      return { status: r.status };
    }
    const c = byId.get(r.callId!);
    if (!c || !r.guestIdentity || !c.guests.has(r.guestIdentity)) {
      r.status = 'ended';
      return { status: 'ended' };
    }
    return { status: 'admitted', callId: c.id, room: c.room, identity: r.guestIdentity, name: r.name, title: callTitle(c) };
  },

  /** Gast verlässt den Anruf bzw. bricht das Warten ab */
  guestLeave(requestId: string, secret: string) {
    const r = requireRequest(requestId, secret);
    const wasWaiting = r.status === 'waiting';
    r.status = 'ended';
    const c = r.callId ? byId.get(r.callId) : calls.get(r.key);
    if (!c) return;
    if (r.guestIdentity) c.guests.delete(r.guestIdentity);
    if (wasWaiting || r.guestIdentity) publishState(c);
  },

  /** Laufender Anruf einer Unterhaltung (für Prüfungen) */
  get(conversationId: string): { id: string; room: string } | null {
    const c = calls.get(convKey(conversationId));
    return c ? { id: c.id, room: c.room } : null;
  },

  /**
   * Meeting gelöscht: laufenden Anruf für alle beenden (LiveKit-Raum schließen – alle fliegen hinaus, auch mit noch
   * gültigem bzw. von LiveKit erneuertem Token) und den Wartebereich des Meetings schließen. Der Link selbst gilt
   * schon nicht mehr (Meeting vorher aus der Datenbank entfernt).
   */
  async endMeeting(meetingId: string) {
    const key = meetingKey(meetingId);
    // Anklopfende und zugelassene Gäste: Die Gastseite meldet beim nächsten Nachfragen „vorbei“
    for (const r of lobby.values()) if (r.key === key && r.status !== 'denied') r.status = 'ended';
    knockWindows.delete(key);
    const c = calls.get(key);
    if (!c) return;
    ctxRef?.log.info({ callId: c.id, meetingId }, 'Meeting gelöscht – Anruf für alle beendet');
    // end() schließt den LiveKit-Raum (die Clients melden „Der Anruf wurde beendet“) und beendet offene Einladungen
    await end(c, 'ended');
  },

  /** Anrufe sofort für alle beenden (z. B. Anbindung abgeschaltet) */
  async endAll() {
    for (const c of [...calls.values()]) await end(c, 'empty');
  },

  /** Gäste abgeschaltet: Gast-Links und Wartebereiche sofort schließen (zugelassene Gäste bleiben) */
  closeGuestAccess() {
    for (const c of calls.values()) {
      if (c.guestToken) callLinks.delete(c.guestToken);
      c.guestToken = null;
    }
    for (const r of lobby.values()) if (r.status === 'waiting') r.status = 'denied';
    for (const c of calls.values()) publishState(c);
  },

  ensureReady() {
    if (!meetConfig.ready()) throw new AppError(503, 'meet_disabled', 'Anrufe sind nicht eingerichtet – bitte an den Administrator wenden');
  },
};
