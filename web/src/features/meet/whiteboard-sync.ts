/**
 * Abgleich des Whiteboards (Excalidraw) zwischen den Teilnehmenden über den Datenkanal des Anrufs.
 *
 * Kein Server-Zustand: Jeder hält die Szene; neue Teilnehmende fragen nach („request“), und einer
 * der anderen schickt den vollen Stand („full“). Änderungen gehen als „update“ mit den geänderten
 * Elementen raus. Konflikte löst die Elementversion (höhere gewinnt, bei Gleichstand die kleinere
 * versionNonce – wie bei Excalidraw selbst). Große Nachrichten werden in Stücke zerlegt, weil
 * zuverlässige Datenpakete bei LiveKit auf wenige KB begrenzt sind.
 *
 * Eingehendes ist nicht vertrauenswürdig (Gäste zeichnen mit): Elemente werden auf bekannte
 * Zeichen-Typen beschränkt (keine Einbettungen/iframes), nur bekannte Felder mit geprüften Typen und
 * Grenzen (sanitizeElement), customData entfernt, Links nur http(s);
 * Dateien nur als Bild-dataURL. restoreElements aus Excalidraw passt hier nicht – es vergibt bei
 * Teil-Updates neue Indizes und verwirft winzige (auch gelöschte) Elemente, das bräche den Abgleich.
 */
import { RoomEvent, type Room, type RemoteParticipant } from 'livekit-client';
import { MEET_TOPIC_WHITEBOARD } from '@kuvert/shared';

/** Excalidraw-Element (nur die Felder, die der Abgleich braucht) */
export interface WbElement {
  id: string;
  version: number;
  versionNonce: number;
  index?: string | null;
  isDeleted?: boolean;
  [key: string]: unknown;
}

/** Eingebettete Datei (Bild) */
export interface WbFile {
  id: string;
  dataURL: string;
  mimeType: string;
  created: number;
  [key: string]: unknown;
}

export interface WbPointer {
  identity: string;
  name: string;
  x: number;
  y: number;
  button: 'down' | 'up';
}

type Msg =
  | { t: 'update' | 'full'; els: WbElement[]; files?: WbFile[] }
  | { t: 'request' }
  | { t: 'open'; name: string }
  | { t: 'pointer'; x: number; y: number; button: 'down' | 'up' };

type Chunk = { t: 'chunk'; id: string; i: number; n: number; d: string };

const CHUNK = 12_000;
/** Empfang zerlegter Nachrichten (fremde Eingaben): höchstens so viele Stücke je Nachricht (~24 MB) … */
const MAX_CHUNKS = 2000;
/** … höchstens so viele offene Nachrichten je Absender und insgesamt so viele Zeichen gepuffert */
const MAX_OPEN_PER_SENDER = 4;
const MAX_BUFFERED = 2 * MAX_CHUNKS * CHUNK;
/** Unvollständige Nachrichten verwerfen: ohne neues Stück nach 30 s, spätestens nach 5 min */
const CHUNK_IDLE_MS = 30_000;
const CHUNK_MAX_AGE_MS = 5 * 60_000;
const enc = new TextEncoder();
const dec = new TextDecoder();

/** Erlaubte Element-Typen – bewusst ohne embeddable/iframe (betten fremde Seiten bzw. HTML ein) und magicframe */
const ALLOWED_TYPES = new Set(['rectangle', 'diamond', 'ellipse', 'arrow', 'line', 'freedraw', 'text', 'image', 'frame']);
/** Bildformate für eingebettete Dateien */
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif', 'image/x-icon', 'image/svg+xml']);
const MAX_FILE_URL = 12 * 1024 * 1024;

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Nur http(s)-Links durchlassen */
function safeLink(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 2000) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:' ? v : null;
  } catch {
    return null;
  }
}

/* ───────────── Prüfung fremder Elemente ─────────────
 * Excalidraw rendert, was es bekommt: NaN/Infinity, riesige Werte oder falsche Typen (z. B. points als
 * Zeichenkette) lassen das Zeichnen hängen oder abstürzen. Deshalb nur bekannte Felder (Excalidraw 0.18)
 * mit passenden Typen in sinnvollen Grenzen; unbekannte Felder fallen weg. Ein ungültiges bekanntes Feld
 * verwirft das ganze Element (Kuvert selbst schickt so etwas nie). */

const BAD = Symbol('bad');
type Check = (v: unknown) => unknown;

/** Koordinaten und Maße: weit über jede echte Zeichnung hinaus, aber endlich */
const COORD_MAX = 1e7;
const MAX_POINTS = 20_000;
const MAX_TEXT = 20_000;
const MAX_ID = 100;

const num = (min: number, max: number): Check => (v) => (isNum(v) && v >= min && v <= max ? v : BAD);
const int = (min: number, max: number): Check => (v) => (Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max ? v : BAD);
const str = (max: number): Check => (v) => (typeof v === 'string' && v.length <= max ? v : BAD);
const bool: Check = (v) => (typeof v === 'boolean' ? v : BAD);
const oneOf = (...values: string[]): Check => {
  const set = new Set(values);
  return (v) => (typeof v === 'string' && set.has(v) ? v : BAD);
};
const nullable = (check: Check): Check => (v) => (v === null ? null : check(v));
const coord = num(-COORD_MAX, COORD_MAX);
const point: Check = (v) => (Array.isArray(v) && v.length === 2 && coord(v[0]) !== BAD && coord(v[1]) !== BAD ? [v[0], v[1]] : BAD);
const arrayOf = (check: Check, max: number): Check => (v) => {
  if (!Array.isArray(v) || v.length > max) return BAD;
  const out: unknown[] = [];
  for (const item of v) {
    const r = check(item);
    if (r === BAD) return BAD;
    out.push(r);
  }
  return out;
};
/** Objekt mit genau diesen (geprüften) Feldern; optionale fehlen dürfen */
const shape = (fields: Record<string, Check>, optional: string[] = []): Check => (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return BAD;
  const o = v as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, check] of Object.entries(fields)) {
    if (o[k] === undefined && optional.includes(k)) continue;
    const r = check(o[k]);
    if (r === BAD) return BAD;
    out[k] = r;
  }
  return out;
};
const id = str(MAX_ID);
const binding = shape({ elementId: id, focus: num(-100, 100), gap: num(-COORD_MAX, COORD_MAX), fixedPoint: nullable(point) }, ['fixedPoint']);
const arrowhead = nullable((v) => (typeof v === 'string' && v.length <= 40 && /^[a-z_]+$/.test(v) ? v : BAD));

/** Bekannte Felder und ihre Prüfung (type, id, version, versionNonce, index, link, customData eigens) */
const FIELDS: Record<string, Check> = {
  // alle Elemente
  x: coord,
  y: coord,
  width: num(-COORD_MAX, COORD_MAX),
  height: num(-COORD_MAX, COORD_MAX),
  angle: num(-4 * Math.PI, 4 * Math.PI),
  strokeColor: str(64),
  backgroundColor: str(64),
  fillStyle: oneOf('hachure', 'cross-hatch', 'solid', 'zigzag'),
  strokeWidth: num(0, 200),
  strokeStyle: oneOf('solid', 'dashed', 'dotted'),
  roundness: nullable(shape({ type: int(0, 10), value: num(0, COORD_MAX) }, ['value'])),
  roughness: num(0, 10),
  opacity: num(0, 100),
  seed: int(-(2 ** 53 - 1), 2 ** 53 - 1),
  isDeleted: bool,
  groupIds: arrayOf(id, 100),
  frameId: nullable(id),
  boundElements: nullable(arrayOf(shape({ id, type: oneOf('arrow', 'text') }), 1000)),
  updated: num(0, 1e14),
  locked: bool,
  // Text
  fontSize: num(0.1, 10_000),
  fontFamily: int(0, 100),
  text: str(MAX_TEXT),
  originalText: str(MAX_TEXT),
  textAlign: oneOf('left', 'center', 'right'),
  verticalAlign: oneOf('top', 'middle', 'bottom'),
  containerId: nullable(id),
  autoResize: bool,
  lineHeight: num(0.1, 10),
  // Linien, Pfeile, Freihand
  points: arrayOf(point, MAX_POINTS),
  pressures: arrayOf(num(0, 1), MAX_POINTS),
  simulatePressure: bool,
  lastCommittedPoint: nullable(point),
  startBinding: nullable(binding),
  endBinding: nullable(binding),
  startArrowhead: arrowhead,
  endArrowhead: arrowhead,
  elbowed: bool,
  polygon: bool,
  fixedSegments: nullable(arrayOf(shape({ start: point, end: point, index: int(0, MAX_POINTS) }), 1000)),
  startIsSpecial: nullable(bool),
  endIsSpecial: nullable(bool),
  // Bild
  fileId: nullable(id),
  status: oneOf('pending', 'saved', 'error'),
  scale: (v) => (Array.isArray(v) && v.length === 2 && v.every((n) => isNum(n) && Math.abs(n) <= 100) ? [v[0], v[1]] : BAD),
  crop: nullable(
    shape({
      x: num(0, COORD_MAX),
      y: num(0, COORD_MAX),
      width: num(0, COORD_MAX),
      height: num(0, COORD_MAX),
      naturalWidth: num(0, COORD_MAX),
      naturalHeight: num(0, COORD_MAX),
    }),
  ),
  // Rahmen
  name: nullable(str(200)),
};

/** Pflichtfelder: ohne sie kann Excalidraw nicht zeichnen */
const REQUIRED = ['x', 'y', 'width', 'height', 'angle'];
const NEEDS_POINTS = new Set(['arrow', 'line', 'freedraw']);

/** Element von außen prüfen und bereinigen; null = verwerfen */
export function sanitizeElement(raw: unknown): WbElement | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  if (typeof e.id !== 'string' || !e.id || e.id.length > MAX_ID) return null;
  if (!Number.isSafeInteger(e.version) || !Number.isSafeInteger(e.versionNonce)) return null;
  if (typeof e.type !== 'string' || !ALLOWED_TYPES.has(e.type)) return null;
  if (e.index != null && (typeof e.index !== 'string' || e.index.length > 100)) return null;
  if (REQUIRED.some((k) => e[k] === undefined)) return null;
  if (NEEDS_POINTS.has(e.type) && e.points === undefined) return null;
  const out: Record<string, unknown> = {
    id: e.id,
    type: e.type,
    version: e.version,
    versionNonce: e.versionNonce,
    index: e.index ?? null,
    link: e.link == null ? null : safeLink(e.link),
  };
  for (const [k, check] of Object.entries(FIELDS)) {
    if (e[k] === undefined) continue;
    const v = check(e[k]);
    if (v === BAD) return null;
    out[k] = v;
  }
  return out as unknown as WbElement;
}

/** Datei von außen prüfen: nur Bilder als dataURL */
export function sanitizeFile(raw: unknown): WbFile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const f = raw as Record<string, unknown>;
  if (typeof f.id !== 'string' || !f.id || f.id.length > 100) return null;
  if (typeof f.mimeType !== 'string' || !IMAGE_TYPES.has(f.mimeType)) return null;
  if (typeof f.dataURL !== 'string' || f.dataURL.length > MAX_FILE_URL) return null;
  // dataURL muss zum angegebenen Bildtyp passen (kein text/html o. Ä. unter falschem mimeType)
  const head = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)(;[^,]*)?,/i.exec(f.dataURL);
  if (!head || head[1]!.toLowerCase() !== f.mimeType) return null;
  return {
    id: f.id,
    dataURL: f.dataURL,
    mimeType: f.mimeType,
    created: isNum(f.created) ? f.created : Date.now(),
    ...(isNum(f.lastRetrieved) ? { lastRetrieved: f.lastRetrieved } : {}),
  };
}

/** Gewinnt das entfernte Element gegen das bekannte? */
const newer = (remote: WbElement, local: WbElement | undefined) =>
  !local || remote.version > local.version || (remote.version === local.version && remote.versionNonce < local.versionNonce);

export class WhiteboardSync {
  readonly elements = new Map<string, WbElement>();
  readonly files = new Map<string, WbFile>();
  /** Höchste Version, die die anderen kennen (gesendet oder empfangen) */
  private known = new Map<string, number>();
  private knownFiles = new Set<string>();
  private outEls = new Map<string, WbElement>();
  private outFiles = new Map<string, WbFile>();
  private flushTimer: number | null = null;
  private replyTimer: number | null = null;
  private chunks = new Map<string, { sender: string; parts: string[]; n: number; got: number; size: number; at: number; last: number }>();
  private buffered = 0;
  private pruneTimer: number;
  private lastPointer = 0;

  private sceneListeners = new Set<(els: WbElement[], files: WbFile[]) => void>();
  private pointerListeners = new Set<(p: WbPointer) => void>();
  private openListeners = new Set<(name: string) => void>();

  constructor(private room: Room) {
    room.on(RoomEvent.DataReceived, this.onData);
    room.on(RoomEvent.ParticipantDisconnected, this.onLeft);
    room.on(RoomEvent.ParticipantConnected, this.onJoined);
    this.pruneTimer = window.setInterval(() => this.pruneChunks(Date.now()), CHUNK_IDLE_MS);
  }

  dispose() {
    this.room.off(RoomEvent.DataReceived, this.onData);
    this.room.off(RoomEvent.ParticipantDisconnected, this.onLeft);
    this.room.off(RoomEvent.ParticipantConnected, this.onJoined);
    if (this.flushTimer) window.clearTimeout(this.flushTimer);
    if (this.replyTimer) window.clearTimeout(this.replyTimer);
    window.clearInterval(this.pruneTimer);
    this.chunks.clear();
    this.buffered = 0;
  }

  get hasContent(): boolean {
    for (const e of this.elements.values()) if (!e.isDeleted) return true;
    return false;
  }

  /** Szene nach Excalidraw-Reihenfolge (fractional index) */
  sceneElements(): WbElement[] {
    return [...this.elements.values()].sort((a, b) => ((a.index ?? '') < (b.index ?? '') ? -1 : (a.index ?? '') > (b.index ?? '') ? 1 : 0));
  }

  onScene(fn: (els: WbElement[], files: WbFile[]) => void) {
    this.sceneListeners.add(fn);
    return () => void this.sceneListeners.delete(fn);
  }
  onPointer(fn: (p: WbPointer) => void) {
    this.pointerListeners.add(fn);
    return () => void this.pointerListeners.delete(fn);
  }
  onOpen(fn: (name: string) => void) {
    this.openListeners.add(fn);
    return () => void this.openListeners.delete(fn);
  }

  /* ───────────── Senden ───────────── */

  /** Lokale Änderung aus Excalidraw (onChange) */
  local(els: readonly WbElement[], files: Record<string, WbFile>) {
    for (const e of els) {
      // Einbettungen o. Ä. (falls Excalidraw sie doch anlegt) nicht verteilen
      if (typeof e.type !== 'string' || !ALLOWED_TYPES.has(e.type)) continue;
      const cur = this.elements.get(e.id);
      if (!cur || cur.version !== e.version || cur.versionNonce !== e.versionNonce) this.elements.set(e.id, e);
      if ((this.known.get(e.id) ?? -1) < e.version) {
        this.known.set(e.id, e.version);
        this.outEls.set(e.id, e);
      }
    }
    for (const f of Object.values(files)) {
      if (!IMAGE_TYPES.has(f.mimeType)) continue;
      this.files.set(f.id, f);
      if (!this.knownFiles.has(f.id)) {
        this.knownFiles.add(f.id);
        this.outFiles.set(f.id, f);
      }
    }
    if ((this.outEls.size || this.outFiles.size) && !this.flushTimer) this.flushTimer = window.setTimeout(this.flush, 120);
  }

  /** Whiteboard geöffnet: anderen Bescheid geben und ggf. den Stand erfragen */
  announceOpen(name: string) {
    this.send({ t: 'open', name });
    if (!this.hasContent) this.send({ t: 'request' });
  }

  /** Beim Betreten des Anrufs: vorhandenen Stand erfragen */
  requestState() {
    this.send({ t: 'request' });
  }

  pointer(x: number, y: number, button: 'down' | 'up') {
    const now = Date.now();
    if (now - this.lastPointer < 60) return;
    this.lastPointer = now;
    this.send({ t: 'pointer', x, y, button }, false);
  }

  private flush = () => {
    this.flushTimer = null;
    const els = [...this.outEls.values()];
    const files = [...this.outFiles.values()];
    this.outEls.clear();
    this.outFiles.clear();
    if (els.length || files.length) this.send({ t: 'update', els, ...(files.length ? { files } : {}) });
  };

  private send(msg: Msg, reliable = true, to?: string[]) {
    if (this.room.state !== 'connected' || this.room.remoteParticipants.size === 0) return;
    const text = JSON.stringify(msg);
    const lp = this.room.localParticipant;
    const opts = { reliable, topic: MEET_TOPIC_WHITEBOARD, ...(to ? { destinationIdentities: to } : {}) };
    if (text.length <= CHUNK) {
      void lp.publishData(enc.encode(text), opts).catch(() => undefined);
      return;
    }
    const id = Math.random().toString(36).slice(2, 10);
    const n = Math.ceil(text.length / CHUNK);
    void (async () => {
      for (let i = 0; i < n; i++) {
        const chunk: Chunk = { t: 'chunk', id, i, n, d: text.slice(i * CHUNK, (i + 1) * CHUNK) };
        try {
          await lp.publishData(enc.encode(JSON.stringify(chunk)), { ...opts, reliable: true });
        } catch {
          return;
        }
      }
    })();
  }

  /* ───────────── Empfangen ───────────── */

  /** Neu im Anruf: vorhandenen Stand direkt zuschicken (etwas verzögert, bis die Verbindung steht) */
  private onJoined = (p: RemoteParticipant) => {
    if (!this.hasContent) return;
    window.setTimeout(
      () => this.send({ t: 'full', els: [...this.elements.values()], files: [...this.files.values()] }, true, [p.identity]),
      800 + Math.random() * 800,
    );
  };

  private dropChunks(key: string) {
    const e = this.chunks.get(key);
    if (!e) return;
    this.buffered -= e.size;
    this.chunks.delete(key);
  }

  /** Unvollständige Nachrichten nach Zeit verwerfen */
  private pruneChunks(now: number) {
    for (const [k, v] of this.chunks) if (now - v.last > CHUNK_IDLE_MS || now - v.at > CHUNK_MAX_AGE_MS) this.dropChunks(k);
  }

  /** Stück einer zerlegten Nachricht annehmen; liefert die vollständige Nachricht (sonst null) */
  private addChunk(msg: Chunk, sender: string): string | null {
    const { id, i, n, d } = msg;
    // Fremde Eingabe: nur ganze Zahlen im erlaubten Bereich, Stücke höchstens so groß wie beim Senden
    if (typeof id !== 'string' || !id || id.length > 40 || typeof d !== 'string' || d.length > CHUNK) return null;
    if (!Number.isInteger(n) || n < 1 || n > MAX_CHUNKS || !Number.isInteger(i) || i < 0 || i >= n) return null;
    const now = Date.now();
    this.pruneChunks(now);
    const key = `${sender}:${id}`;
    let entry = this.chunks.get(key);
    if (entry && entry.n !== n) {
      this.dropChunks(key);
      return null;
    }
    if (!entry) {
      let open = 0;
      for (const v of this.chunks.values()) if (v.sender === sender) open++;
      if (open >= MAX_OPEN_PER_SENDER) return null;
      entry = { sender, parts: new Array<string>(n), n, got: 0, size: 0, at: now, last: now };
      this.chunks.set(key, entry);
    }
    const prev = entry.parts[i];
    const delta = d.length - (prev?.length ?? 0);
    if (this.buffered + delta > MAX_BUFFERED) {
      this.dropChunks(key);
      return null;
    }
    if (prev === undefined) entry.got++;
    entry.parts[i] = d;
    entry.size += delta;
    this.buffered += delta;
    entry.last = now;
    if (entry.got < n) return null;
    this.dropChunks(key);
    return entry.parts.join('');
  }

  private onLeft = (p: RemoteParticipant) => {
    for (const k of [...this.chunks.keys()]) if (this.chunks.get(k)!.sender === p.identity) this.dropChunks(k);
    for (const fn of this.pointerListeners) fn({ identity: p.identity, name: '', x: NaN, y: NaN, button: 'up' });
  };

  private onData = (payload: Uint8Array, participant?: RemoteParticipant, _kind?: unknown, topic?: string) => {
    if (topic !== MEET_TOPIC_WHITEBOARD || !participant) return;
    let msg: Msg | Chunk;
    try {
      msg = JSON.parse(dec.decode(payload)) as Msg | Chunk;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'chunk') {
      const text = this.addChunk(msg, participant.identity);
      if (text === null) return;
      try {
        msg = JSON.parse(text) as Msg;
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
    }
    this.handle(msg, participant);
  };

  private handle(msg: Msg, from: RemoteParticipant) {
    switch (msg.t) {
      case 'update':
      case 'full': {
        if (msg.t === 'full' && this.replyTimer) {
          // Jemand anderes hat schon geantwortet
          window.clearTimeout(this.replyTimer);
          this.replyTimer = null;
        }
        const accepted: WbElement[] = [];
        for (const raw of Array.isArray(msg.els) ? msg.els : []) {
          const e = sanitizeElement(raw);
          if (!e) continue;
          if ((this.known.get(e.id) ?? -1) < e.version) this.known.set(e.id, e.version);
          if (newer(e, this.elements.get(e.id))) {
            this.elements.set(e.id, e);
            accepted.push(e);
          }
        }
        const files: WbFile[] = [];
        for (const raw of Array.isArray(msg.files) ? msg.files : []) {
          const f = sanitizeFile(raw);
          if (!f) continue;
          this.knownFiles.add(f.id);
          if (!this.files.has(f.id)) {
            this.files.set(f.id, f);
            files.push(f);
          }
        }
        if (accepted.length || files.length) for (const fn of this.sceneListeners) fn(accepted, files);
        break;
      }
      case 'request': {
        if (!this.hasContent || this.replyTimer) return;
        // Leicht verzögert und zufällig, damit nicht alle gleichzeitig den vollen Stand schicken
        this.replyTimer = window.setTimeout(() => {
          this.replyTimer = null;
          this.send({ t: 'full', els: [...this.elements.values()], files: [...this.files.values()] });
        }, 150 + Math.random() * 600);
        break;
      }
      case 'open':
        // Nur den Namen aus LiveKit (vom Server im Token festgelegt) – msg.name wählt der Absender frei
        for (const fn of this.openListeners) fn(from.name || from.identity);
        break;
      case 'pointer':
        if (coord(msg.x) === BAD || coord(msg.y) === BAD) return;
        for (const fn of this.pointerListeners)
          fn({ identity: from.identity, name: from.name || from.identity, x: msg.x, y: msg.y, button: msg.button === 'down' ? 'down' : 'up' });
        break;
    }
  }
}
