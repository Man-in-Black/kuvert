/**
 * Anruf-Fenster (LiveKit): Videokacheln bzw. Bildschirmfreigabe im Fokus, Whiteboard,
 * Steuerleiste (Mikrofon, Kamera, Geräte, Bildschirm, Whiteboard, Auflegen).
 * Lässt sich verkleinern – der Anruf läuft dann in einer kleinen Karte weiter (anfangs unten rechts,
 * per Ziehen verschiebbar), während man Kuvert normal benutzt.
 */
import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  AudioTrack,
  CarouselLayout,
  ConnectionQualityIndicator,
  ConnectionStateToast,
  FocusToggle,
  GridLayout,
  LayoutContextProvider,
  LiveKitRoom,
  LockLockedIcon,
  MediaDeviceMenu,
  ParticipantPlaceholder,
  ParticipantTile,
  RoomAudioRenderer,
  ScreenShareIcon,
  StartAudio,
  TrackMutedIndicator,
  TrackToggle,
  VideoTrack,
  isTrackReference,
  useConnectionState,
  useEnsureTrackRef,
  useIsEncrypted,
  useLocalParticipant,
  useParticipants,
  useRoomContext,
  useTracks,
} from '@livekit/components-react';
import { ConnectionState, DisconnectReason, MediaDeviceFailure, Room, RoomEvent, Track, VideoPresets } from 'livekit-client';
import '@livekit/components-styles';
import { toast } from 'sonner';
import { Maximize2, MessageSquare, Mic, MicOff, Minimize2, MonitorUp, MonitorX, PenLine, PhoneOff, UserPlus, Users, Video, VideoOff } from 'lucide-react';
import { cn } from '@/lib/utils';
import { callState, endCallForAll, leaveCall, type ActiveCall } from './store';
import { BackgroundMenu } from './BackgroundMenu';
import { effectsActive, ensureEffect } from './effects';
import { WhiteboardSync } from './whiteboard-sync';
import { ChatSync } from './chat-sync';
import { CallChatPanel } from './CallChat';
import { lobbyWaiting, PeoplePanel, useMeetCallState } from './People';
import { GUEST_PREFIX, ParticipantLabel } from './names';

const Whiteboard = lazy(() => import('./Whiteboard'));

/** Zugriff auf Mikrofon/Kamera möglich? (nur in sicheren Kontexten: HTTPS bzw. localhost) */
/** Auf einer HTTPS-Seite immer wss (ws:// blockiert der Browser als Mixed Content) */
const signalUrl = (url: string) => (typeof location !== 'undefined' && location.protocol === 'https:' ? url.replace(/^ws:\/\//i, 'wss://') : url);

const canCapture = () => typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;

/** Fehler beim Starten von Mikrofon/Kamera (getUserMedia) – kein Grund, den Anruf zu verlassen */
const DEVICE_ERRORS = new Set([
  'NotAllowedError',
  'PermissionDeniedError',
  'NotFoundError',
  'DevicesNotFoundError',
  'NotReadableError',
  'TrackStartError',
  'OverconstrainedError',
  'DeviceUnsupportedError',
]);

/**
 * Verbindungsfehler von LiveKit verständlich machen. Die Signalisierung läuft über Kuvert (/api/meet/lk),
 * Ton und Bild dagegen direkt zum LiveKit-Server (WebRTC, UDP 7882 / TCP 7881) – scheitert nur Letzteres,
 * liegt es an den Ports, nicht am Proxy.
 */
function connectionErrorText(err: Error): { title: string; description: string } | null {
  const reason = err.name === 'ConnectionError' ? (err as Error & { reasonName?: string }).reasonName : undefined;
  if (reason === 'Cancelled' || reason === 'LeaveRequest') return null;
  if (/pc connection/i.test(err.message) || reason === 'Timeout') {
    return {
      title: 'Keine Verbindung für Ton und Bild',
      description:
        'Die Anmeldung beim Anruf hat geklappt, aber der LiveKit-Server ist für Ton und Bild nicht direkt erreichbar. ' +
        'Administration: UDP 7882 und TCP 7881 zum LiveKit-Server freigeben bzw. weiterleiten – ein Cloudflare-Tunnel ' +
        'oder Reverse Proxy leitet diesen Verkehr nicht weiter.',
    };
  }
  if (reason === 'NotAllowed') {
    return {
      title: 'Zugang zum Anruf abgelehnt',
      description: 'LiveKit hat die Anmeldung abgelehnt. Administration: API-Schlüssel und Geheimnis unter Admin → Anrufe prüfen.',
    };
  }
  if (reason === 'ServerUnreachable' || reason === 'WebSocket' || reason === 'ServiceNotFound') {
    return {
      title: 'Anruf-Server nicht erreichbar',
      description:
        'Die Verbindung zu LiveKit kam nicht zustande. Administration: Läuft LiveKit (Admin → Anrufe → Verbindung testen), ' +
        'und leitet ein vorgeschalteter Proxy WebSockets für /api/meet/lk weiter?',
    };
  }
  return { title: 'Anruf fehlgeschlagen', description: err.message || 'Unbekannter Fehler beim Verbinden' };
}

/* ───────────── Position der kleinen Karte ───────────── */

/** Abstand der kleinen Karte zum rechten/unteren Fensterrand in px */
type MiniPos = { right: number; bottom: number };
const MINI_POS_KEY = 'kuvert.meet.miniPos';
const MINI_DEFAULT: MiniPos = { right: 16, bottom: 16 };
const MINI_EDGE = 8;
/** Maße der kleinen Karte (wie in den Klassen unten: h-[210px], w-[min(360px,calc(100vw-2rem))]) */
const miniSize = () => ({ width: Math.min(360, window.innerWidth - 32), height: 210 });

function loadMiniPos(): MiniPos {
  try {
    const v = JSON.parse(localStorage.getItem(MINI_POS_KEY) ?? 'null') as Partial<MiniPos> | null;
    if (v && typeof v.right === 'number' && typeof v.bottom === 'number') return { right: v.right, bottom: v.bottom };
  } catch {
    /* ungültig oder nicht verfügbar */
  }
  return MINI_DEFAULT;
}

function saveMiniPos(pos: MiniPos) {
  try {
    localStorage.setItem(MINI_POS_KEY, JSON.stringify(pos));
  } catch {
    /* egal */
  }
}

/** Karte vollständig im Fenster halten */
function clampMiniPos(pos: MiniPos, size = miniSize()): MiniPos {
  const clamp = (v: number, max: number) => Math.round(Math.min(Math.max(v, MINI_EDGE), Math.max(MINI_EDGE, max)));
  return {
    right: clamp(pos.right, window.innerWidth - size.width - MINI_EDGE),
    bottom: clamp(pos.bottom, window.innerHeight - size.height - MINI_EDGE),
  };
}

/**
 * Ziehen der kleinen Karte: erst ab ein paar Pixeln Bewegung (sonst bleibt es ein Klick zum Vergrößern bzw.
 * auf die Knöpfe). Während des Ziehens wird nur das Element verschoben, die Position am Ende übernommen.
 */
function startMiniDrag(e: ReactPointerEvent<HTMLElement>, onDone: (pos: MiniPos) => void) {
  if (e.button !== 0) return;
  const win = e.currentTarget.closest<HTMLElement>('.kuvert-call');
  if (!win) return;
  const rect = win.getBoundingClientRect();
  const size = { width: rect.width, height: rect.height };
  const start = { x: e.clientX, y: e.clientY, right: window.innerWidth - rect.right, bottom: window.innerHeight - rect.bottom };
  let pos: MiniPos = { right: start.right, bottom: start.bottom };
  let moved = false;

  const move = (ev: PointerEvent) => {
    const dx = ev.clientX - start.x;
    const dy = ev.clientY - start.y;
    if (!moved) {
      if (Math.hypot(dx, dy) < 5) return;
      moved = true;
      document.body.style.userSelect = 'none';
      win.style.cursor = 'grabbing';
    }
    pos = clampMiniPos({ right: start.right - dx, bottom: start.bottom - dy }, size);
    win.style.right = `${pos.right}px`;
    win.style.bottom = `${pos.bottom}px`;
  };
  const end = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    if (!moved) return;
    document.body.style.userSelect = '';
    win.style.cursor = '';
    // Den Klick, der auf das Loslassen folgt, schlucken – sonst würde die Karte vergrößert
    const swallow = (ev: MouseEvent) => {
      ev.stopPropagation();
      ev.preventDefault();
    };
    window.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
    onDone(pos);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
}

export default function CallRoom({ call, title }: { call: ActiveCall; title: string }) {
  // Eigener Room je Beitritt: Optionen für Videoqualität und sparsame Übertragung
  const room = useMemo(
    () =>
      new Room({
        adaptiveStream: true,
        dynacast: true,
        videoCaptureDefaults: { resolution: VideoPresets.h720.resolution },
        publishDefaults: { simulcast: true },
      }),
    [call.token],
  );

  // Position der kleinen Karte (bleibt über Anrufe hinweg erhalten); bei Größenänderung des Fensters nachziehen
  const [miniPos, setMiniPos] = useState(loadMiniPos);
  const [, setViewport] = useState(0);
  useEffect(() => {
    if (!call.minimized) return;
    const onResize = () => setViewport((n) => n + 1);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [call.minimized]);
  const moveMini = (pos: MiniPos) => {
    setMiniPos(pos);
    saveMiniPos(pos);
  };
  const mini = call.minimized ? clampMiniPos(miniPos) : null;

  // Ohne sicheren Kontext (HTTPS) gibt es keinen Zugriff auf Mikrofon und Kamera: nur zuhören und zusehen
  useEffect(() => {
    if (!canCapture()) {
      toast.warning('Mikrofon und Kamera sind nicht verfügbar', {
        id: 'meet-no-capture',
        description: 'Der Browser erlaubt den Zugriff nur über HTTPS. Du kannst zuhören und zusehen.',
        duration: 15_000,
      });
    }
  }, []);

  return (
    <LiveKitRoom
      room={room}
      serverUrl={signalUrl(call.url)}
      token={call.token}
      connect
      audio={canCapture()}
      video={canCapture() && call.video}
      data-lk-theme="default"
      onDisconnected={(reason) => {
        if (reason === DisconnectReason.PARTICIPANT_REMOVED) toast('Du wurdest aus dem Anruf entfernt', { id: 'meet-removed' });
        // Unterhaltungen meldet der Chat („Anruf beendet“); Gäste, Meetings und Dazugeholte nicht
        else if (reason === DisconnectReason.ROOM_DELETED && (call.guest || !call.conversationId || call.title)) {
          toast('Der Anruf wurde beendet', { id: `meet-ended-${call.callId}` });
        }
        else if (reason !== undefined && reason !== DisconnectReason.CLIENT_INITIATED && reason !== DisconnectReason.ROOM_DELETED) {
          toast.error('Verbindung zum Anruf verloren');
        }
        leaveCall();
      }}
      onError={(err) => {
        // Mikrofon/Kamera verweigert oder nicht vorhanden: im Anruf bleiben (zuhören, Whiteboard …);
        // die Meldung dazu kommt über onMediaDeviceFailure
        if (DEVICE_ERRORS.has(err.name) || (err instanceof TypeError && /getUserMedia|mediaDevices/.test(err.message))) return;
        const text = connectionErrorText(err);
        if (text) toast.error(text.title, { description: text.description, duration: 15_000 });
        leaveCall();
      }}
      onMediaDeviceFailure={(failure, kind) => {
        const what = kind === 'videoinput' ? 'Kamera' : kind === 'audioinput' ? 'Mikrofon' : 'Gerät';
        toast.error(
          failure === MediaDeviceFailure.PermissionDenied
            ? `Kein Zugriff auf ${what} – bitte im Browser erlauben`
            : failure === MediaDeviceFailure.NotFound
              ? `${what} nicht gefunden`
              : failure === MediaDeviceFailure.DeviceInUse
                ? `${what} wird von einem anderen Programm verwendet`
                : `${what} lässt sich nicht verwenden`,
        );
      }}
      className={cn(
        // „!“: das LiveKit-Stylesheet setzt .lk-room-container auf position: relative, 100 % Breite/Höhe
        'kuvert-call fixed! z-[70] flex flex-col overflow-hidden text-white shadow-2xl',
        call.minimized
          ? 'h-[210px]! w-[min(360px,calc(100vw-2rem))]! touch-none rounded-2xl ring-1 ring-white/10'
          : 'inset-0',
      )}
      style={{ background: '#0f1115', ...(mini && { right: mini.right, bottom: mini.bottom }) }}
    >
      <LayoutContextProvider>
        <CallContent call={call} title={title} onMiniMove={moveMini} />
      </LayoutContextProvider>
      <RoomAudioRenderer />
      <ConnectionStateToast />
    </LiveKitRoom>
  );
}

function CallContent({ call, title, onMiniMove }: { call: ActiveCall; title: string; onMiniMove: (pos: MiniPos) => void }) {
  const room = useRoomContext();
  const state = useConnectionState();
  const participants = useParticipants();
  const { localParticipant } = useLocalParticipant();
  const allowScreen = call.allowScreenShare;
  const allowWhiteboard = call.allowWhiteboard;
  const meetState = useMeetCallState(call);
  const [wbActivity, setWbActivity] = useState(false);
  const elapsed = useElapsed(call.joinedAt);

  const tracks = useTracks(
    [
      { source: Track.Source.Camera, withPlaceholder: true },
      { source: Track.Source.ScreenShare, withPlaceholder: false },
    ],
    { updateOnlyOn: [RoomEvent.ActiveSpeakersChanged], onlySubscribed: false },
  );
  const screens = tracks.filter((t) => isTrackReference(t) && t.source === Track.Source.ScreenShare);
  const cameras = tracks.filter((t) => t.source === Track.Source.Camera);

  // Whiteboard-Abgleich läuft, solange man im Anruf ist (auch bei geschlossenem Whiteboard)
  const sync = useMemo(() => new WhiteboardSync(room), [room]);
  useEffect(() => () => sync.dispose(), [sync]);
  useEffect(() => {
    if (state === ConnectionState.Connected) sync.requestState();
  }, [state, sync]);

  // Chat im Anruf: in Meetings ohne Team-Unterhaltung, für Gäste und sobald Gäste dabei sind
  // (sonst schreibt man im Team-Chat der Unterhaltung)
  const chat = useMemo(() => new ChatSync(room), [room]);
  useEffect(() => () => chat.dispose(), [chat]);
  useEffect(() => {
    if (state === ConnectionState.Connected) chat.requestHistory();
  }, [state, chat]);
  const chatAvailable = !call.conversationId || call.guest || participants.some((p) => p.identity.startsWith(GUEST_PREFIX));
  const [unread, setUnread] = useState(0);
  useEffect(() => {
    if (call.chat) setUnread(0);
  }, [call.chat]);
  useEffect(
    () =>
      chat.onIncoming((m) => {
        const c = callState.get();
        if (c?.chat && !c.minimized) return;
        setUnread((n) => n + 1);
        toast(m.name, {
          id: 'meet-chat',
          description: m.text.length > 140 ? `${m.text.slice(0, 140)} …` : m.text,
          action: { label: 'Antworten', onClick: () => callState.patch({ chat: true, people: false, minimized: false }) },
        });
      }),
    [chat],
  );
  useEffect(
    () =>
      sync.onOpen((name) => {
        setWbActivity(true);
        if (callState.get()?.whiteboard) return;
        toast(`${name} hat das Whiteboard geöffnet`, {
          id: 'meet-wb-open',
          action: { label: 'Öffnen', onClick: () => callState.patch({ whiteboard: true, minimized: false }) },
        });
      }),
    [sync],
  );
  useEffect(() => sync.onScene(() => setWbActivity(true)), [sync]);

  // Gespeicherten Kamera-Effekt anwenden, sobald die Kamera läuft (auch nach Aus-/Einschalten)
  useEffect(() => {
    const apply = (source?: Track.Source) => {
      if (source !== Track.Source.Camera || !effectsActive()) return;
      const track = room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
      if (!track || track.getProcessor()) return;
      ensureEffect(room).catch((err: unknown) =>
        toast.error('Hintergrund lässt sich nicht anwenden', { id: 'meet-effect', description: err instanceof Error ? err.message : String(err) }),
      );
    };
    const onPublished = (pub: { source: Track.Source }) => apply(pub.source);
    const onUnmuted = (pub: { source: Track.Source }, participant: { isLocal: boolean }) => participant.isLocal && apply(pub.source);
    room.on(RoomEvent.LocalTrackPublished, onPublished).on(RoomEvent.TrackUnmuted, onUnmuted);
    apply(Track.Source.Camera);
    return () => {
      room.off(RoomEvent.LocalTrackPublished, onPublished).off(RoomEvent.TrackUnmuted, onUnmuted);
    };
  }, [room]);

  const others = participants.filter((p) => p.identity !== localParticipant.identity).length;
  useEffect(() => {
    if (others > 0 && !callState.get()?.othersJoined) callState.patch({ othersJoined: true });
  }, [others]);

  const connecting = state === ConnectionState.Connecting || state === ConnectionState.Reconnecting;
  const waiting = state === ConnectionState.Connected && others === 0;

  /* ───────────── Klein (verschiebbar, anfangs unten rechts) ───────────── */
  if (call.minimized) {
    const remote = screens[0] ?? cameras.find((t) => t.participant.identity !== localParticipant.identity) ?? cameras[0];
    return (
      <div className="relative flex h-full flex-col" onPointerDown={(e) => startMiniDrag(e, onMiniMove)}>
        <div className="relative min-h-0 flex-1">
          {remote ? <Tile trackRef={remote} className="h-full w-full" /> : <div className="h-full w-full" />}
          <button
            type="button"
            onClick={() => callState.patch({ minimized: false })}
            className="absolute inset-0 z-10 cursor-pointer"
            title="Anruf vergrößern – zum Verschieben ziehen"
            aria-label="Anruf vergrößern"
          />
        </div>
        <div className="flex items-center gap-1.5 bg-black/60 px-2 py-1.5">
          <span className="min-w-0 flex-1 cursor-grab truncate text-xs" title="Zum Verschieben ziehen">
            <span className="font-medium">{title}</span>
            <span className="text-white/60"> · {waiting ? 'Klingelt …' : elapsed}</span>
          </span>
          {canCapture() && <MicToggle small />}
          <RoundButton small label="Vergrößern" onClick={() => callState.patch({ minimized: false })}>
            <Maximize2 className="h-4 w-4" />
          </RoundButton>
          <RoundButton small danger label="Auflegen" onClick={leaveCall}>
            <PhoneOff className="h-4 w-4" />
          </RoundButton>
        </div>
      </div>
    );
  }

  /* ───────────── Vollbild ───────────── */
  const strip = [...screens.slice(call.whiteboard ? 0 : 1), ...cameras];
  let stage: ReactNode;
  if (call.whiteboard) {
    stage = (
      // Kacheln erst ab xl daneben: Excalidraws Werkzeugleiste braucht in der Desktop-Ansicht rund 1000 px
      <div className="flex h-full min-h-0 flex-col gap-2 xl:flex-row">
        <div className="min-h-0 min-w-0 flex-1">
          <Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-white/60">Whiteboard wird geladen …</div>}>
            <Whiteboard sync={sync} conversationId={call.guest ? null : call.conversationId} myName={localParticipant.name || 'Jemand'} />
          </Suspense>
        </div>
        <div className="h-28 shrink-0 xl:h-auto xl:w-56">
          <CarouselLayout tracks={strip} className="lk-carousel h-full">
            <Tile />
          </CarouselLayout>
        </div>
      </div>
    );
  } else if (screens.length) {
    stage = (
      <div className="flex h-full min-h-0 flex-col gap-2 md:flex-row">
        <div className="min-h-0 min-w-0 flex-1">
          <Tile trackRef={screens[0]} className="h-full w-full" />
        </div>
        {strip.length > 0 && (
          <div className="h-28 shrink-0 md:h-auto md:w-56">
            <CarouselLayout tracks={strip} className="lk-carousel h-full">
              <Tile />
            </CarouselLayout>
          </div>
        )}
      </div>
    );
  } else {
    stage = (
      <GridLayout tracks={cameras} className="h-full">
        <Tile />
      </GridLayout>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Kopf */}
      <header className="flex h-12 shrink-0 items-center gap-3 px-3 sm:px-4">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold">{title}</span>
          <span className="block truncate text-xs text-white/60">
            {connecting ? 'Verbinde …' : waiting ? (call.conversationId ? 'Klingelt … warte auf die anderen' : 'Warte auf die anderen …') : elapsed}
          </span>
        </span>
        <span className="flex items-center gap-1 text-xs text-white/70" title="Im Anruf">
          <Users className="h-4 w-4" />
          {participants.length}
        </span>
        {!call.guest && (
          <RoundButton label="Verkleinern – Kuvert weiter benutzen" onClick={() => callState.patch({ minimized: true })}>
            <Minimize2 className="h-4 w-4" />
          </RoundButton>
        )}
      </header>

      {/* Bühne, daneben (bzw. auf kleinen Bildschirmen darüber) der Einladen-Bereich */}
      <div className="relative flex min-h-0 flex-1 gap-2 px-2 sm:px-3">
        <div className="min-h-0 min-w-0 flex-1">{stage}</div>
        {call.people && call.canInvite && (
          <div className="absolute inset-0 z-20 px-2 sm:px-3 md:static md:w-80 md:shrink-0 md:px-0">
            <PeoplePanel call={call} state={meetState} />
          </div>
        )}
        {call.chat && chatAvailable && !(call.people && call.canInvite) && (
          <div className="absolute inset-0 z-20 px-2 sm:px-3 md:static md:w-80 md:shrink-0 md:px-0">
            <CallChatPanel chat={chat} />
          </div>
        )}
      </div>

      {/* Steuerleiste */}
      <footer className="flex shrink-0 flex-wrap items-center justify-center gap-2 px-3 py-3">
        {canCapture() && (
          <>
            <MicToggle />
            <MediaDeviceMenu kind="audioinput" className="kuvert-call-device" title="Mikrofon wählen" />
            <TrackToggle
              source={Track.Source.Camera}
              showIcon={false}
              className={toggleClass}
              title="Kamera an/aus"
              onDeviceError={() => toast.error('Kamera lässt sich nicht starten')}
            >
              <CameraIcon />
            </TrackToggle>
            <MediaDeviceMenu kind="videoinput" className="kuvert-call-device" title="Kamera wählen" />
            <BackgroundMenu />
          </>
        )}
        {allowScreen && !!navigator.mediaDevices?.getDisplayMedia && (
          <TrackToggle
            source={Track.Source.ScreenShare}
            showIcon={false}
            className={cn(toggleClass, 'data-[lk-enabled=true]:!bg-primary data-[lk-enabled=false]:!bg-white/10')}
            title="Bildschirm freigeben"
            captureOptions={{ audio: true, selfBrowserSurface: 'exclude', surfaceSwitching: 'include' }}
            onDeviceError={(err) => {
              if (err?.name !== 'NotAllowedError') toast.error('Bildschirmfreigabe nicht möglich');
            }}
          >
            <ScreenIcon />
          </TrackToggle>
        )}
        {allowWhiteboard && (
          <RoundButton
            label={call.whiteboard ? 'Whiteboard schließen' : 'Whiteboard öffnen'}
            active={call.whiteboard}
            dot={!call.whiteboard && wbActivity}
            onClick={() => {
              setWbActivity(false);
              callState.patch({ whiteboard: !call.whiteboard });
            }}
          >
            <PenLine className="h-5 w-5" />
          </RoundButton>
        )}
        {chatAvailable && (
          <RoundButton
            label={call.chat ? 'Chat schließen' : 'Chat'}
            active={call.chat}
            dot={!call.chat && unread > 0}
            onClick={() => callState.patch({ chat: !call.chat, people: false })}
          >
            <MessageSquare className="h-5 w-5" />
          </RoundButton>
        )}
        {call.canInvite && (
          <RoundButton
            label={call.people ? 'Personen ausblenden' : 'Personen und Gäste einladen'}
            active={call.people}
            dot={!call.people && lobbyWaiting(meetState)}
            onClick={() => callState.patch({ people: !call.people, chat: false })}
          >
            <UserPlus className="h-5 w-5" />
          </RoundButton>
        )}
        <HangUp canEndForAll={call.canEndForAll} />
        <StartAudio label="Ton aktivieren" className="ml-2 rounded-full bg-warning px-4 py-2 text-sm font-medium text-black" />
      </footer>
    </div>
  );
}

/* ───────────────────────────── Bausteine ───────────────────────────── */

/**
 * Kachel wie LiveKits ParticipantTile (gleicher Aufbau und dieselben CSS-Klassen), aber mit eigenem
 * Namensfeld: Gäste und Gastkonten tragen das Abzeichen „Gast“ vor dem Namen (siehe names.tsx).
 */
function Tile(props: Omit<ComponentProps<typeof ParticipantTile>, 'children'>) {
  return (
    <ParticipantTile {...props}>
      <TileBody />
    </ParticipantTile>
  );
}

function TileBody() {
  const trackRef = useEnsureTrackRef();
  const encrypted = useIsEncrypted(trackRef.participant);
  const camera = trackRef.source === Track.Source.Camera;
  return (
    <>
      {isTrackReference(trackRef) &&
        (trackRef.publication.kind === 'video' || camera || trackRef.source === Track.Source.ScreenShare ? (
          <VideoTrack trackRef={trackRef} />
        ) : (
          <AudioTrack trackRef={trackRef} />
        ))}
      <div className="lk-participant-placeholder">
        <ParticipantPlaceholder />
      </div>
      <div className="lk-participant-metadata">
        <div className="lk-participant-metadata-item min-w-0">
          {camera ? (
            <>
              {encrypted && <LockLockedIcon style={{ marginRight: '0.25rem' }} />}
              <TrackMutedIndicator trackRef={{ participant: trackRef.participant, source: Track.Source.Microphone }} show="muted" />
              <ParticipantLabel participant={trackRef.participant} />
            </>
          ) : (
            <>
              <ScreenShareIcon style={{ marginRight: '0.25rem' }} />
              <ParticipantLabel participant={trackRef.participant} suffix=" – Bildschirm" />
            </>
          )}
        </div>
        <ConnectionQualityIndicator className="lk-participant-metadata-item" />
      </div>
      <FocusToggle trackRef={trackRef} />
    </>
  );
}

const toggleClass =
  'flex h-11 w-11 items-center justify-center rounded-full transition-colors data-[lk-enabled=true]:bg-white/10 data-[lk-enabled=true]:hover:bg-white/20 data-[lk-enabled=false]:bg-danger data-[lk-enabled=false]:hover:brightness-110';

function MicToggle({ small }: { small?: boolean }) {
  const { isMicrophoneEnabled } = useLocalParticipant();
  return (
    <TrackToggle
      source={Track.Source.Microphone}
      showIcon={false}
      className={cn(toggleClass, small && '!h-8 !w-8')}
      title={isMicrophoneEnabled ? 'Stummschalten' : 'Stummschaltung aufheben'}
      onDeviceError={() => toast.error('Mikrofon lässt sich nicht starten')}
    >
      {isMicrophoneEnabled ? <Mic className={small ? 'h-4 w-4' : 'h-5 w-5'} /> : <MicOff className={small ? 'h-4 w-4' : 'h-5 w-5'} />}
    </TrackToggle>
  );
}

function CameraIcon() {
  const { isCameraEnabled } = useLocalParticipant();
  return isCameraEnabled ? <Video className="h-5 w-5" /> : <VideoOff className="h-5 w-5" />;
}

function ScreenIcon() {
  const { isScreenShareEnabled } = useLocalParticipant();
  return isScreenShareEnabled ? <MonitorX className="h-5 w-5" /> : <MonitorUp className="h-5 w-5" />;
}

/** Auflegen; wer den Anruf gestartet hat, kann ihn auch für alle beenden */
function HangUp({ canEndForAll }: { canEndForAll: boolean }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!canEndForAll) {
    return (
      <RoundButton danger label="Auflegen" onClick={leaveCall} className="ml-2 w-16">
        <PhoneOff className="h-5 w-5" />
      </RoundButton>
    );
  }
  return (
    <div ref={box} className="relative ml-2">
      <RoundButton danger label="Auflegen …" onClick={() => setOpen((v) => !v)} className="w-16">
        <PhoneOff className="h-5 w-5" />
      </RoundButton>
      {open && (
        <div className="absolute bottom-full right-0 z-30 mb-3 w-56 overflow-hidden rounded-xl bg-[#181b21] text-sm shadow-2xl ring-1 ring-white/10">
          <button type="button" onClick={leaveCall} className="flex w-full items-center gap-2 px-3 py-2.5 text-left hover:bg-white/10">
            <PhoneOff className="h-4 w-4 shrink-0" />
            <span>
              Anruf verlassen
              <span className="block text-xs text-white/50">Die anderen können weitersprechen</span>
            </span>
          </button>
          <button
            type="button"
            onClick={() => void endCallForAll()}
            className="flex w-full items-center gap-2 border-t border-white/10 px-3 py-2.5 text-left text-danger hover:bg-danger/15"
          >
            <Users className="h-4 w-4 shrink-0" />
            <span>
              Für alle beenden
              <span className="block text-xs text-white/50">Alle, auch Gäste, werden getrennt</span>
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

function RoundButton({
  label,
  onClick,
  children,
  danger,
  active,
  dot,
  small,
  className,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
  danger?: boolean;
  active?: boolean;
  dot?: boolean;
  small?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className={cn(
        'relative flex shrink-0 items-center justify-center rounded-full transition-colors',
        small ? 'h-8 w-8' : 'h-11 w-11',
        danger ? 'bg-danger hover:brightness-110' : active ? 'bg-primary hover:brightness-110' : 'bg-white/10 hover:bg-white/20',
        className,
      )}
    >
      {children}
      {dot && <span className="absolute right-1.5 top-1.5 h-2.5 w-2.5 rounded-full bg-primary ring-2 ring-[#0f1115]" />}
    </button>
  );
}

/** Laufzeit des Anrufs (mm:ss bzw. h:mm:ss) */
function useElapsed(since: number): string {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
