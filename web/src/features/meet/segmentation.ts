/**
 * Bessere Personen-Maske für Hintergrund-Effekte.
 *
 * LiveKits BackgroundTransformer nimmt von MediaPipe nur die harte Kategorie-Maske (Person ja/nein
 * bei 50 %). Jeder Frame wird für sich entschieden, deshalb springen Kanten, Haare und Dinge, bei
 * denen das Modell unsicher ist (Stuhllehne, Jacke dahinter), von Frame zu Frame hin und her.
 *
 * Diese Variante holt stattdessen die Wahrscheinlichkeits-Maske und schiebt zwei eigene
 * WebGL-Schritte dazwischen, bevor LiveKit die Maske weichzeichnet und zusammensetzt:
 *
 * 1. Grobe Maske (Längste Kante 480 px):
 *    - leicht räumlich geglättet (einzelne Ausreißer-Pixel verschwinden),
 *    - Schwelle etwas über 50 % mit weichem Übergang (weniger heller Saum am Kopf,
 *      weniger halb erkannte Gegenstände),
 *    - zeitlich geglättet: kleine Änderungen werden stark gedämpft (kein Flackern), große
 *      Änderungen – echte Bewegung – kommen sofort durch (kein Nachziehen).
 * 2. Kantenverfeinerung am Kamerabild (gemeinsamer bilateraler Filter, Längste Kante 640 px):
 *    Jeder Masken-Pixel mittelt die grobe Maske seiner Umgebung, gewichtet danach, wie ähnlich die
 *    Farbe im Kamerabild ist. Der Rand legt sich so an die echten Kanten zwischen Person und
 *    Hintergrund, statt als weiche Rundung durch die Gegend zu laufen.
 *
 * Optional das Mehrklassen-Modell (Haare, Haut, Kleidung, Hintergrund) statt des kleinen
 * Selfie-Modells: genauer an Haaren und Kanten, braucht aber mehr Rechenleistung.
 *
 * Läuft im selben WebGL-Kontext wie MediaPipe und LiveKit; Maske und Bild verlassen die GPU nicht.
 */
import type { ImageSegmenterResult } from '@mediapipe/tasks-vision';
import {
  BackgroundProcessorWrapper,
  BackgroundTransformer,
  supportsBackgroundProcessors,
  type BackgroundOptions,
} from '@livekit/track-processors';

export { BackgroundProcessorWrapper, supportsBackgroundProcessors };

/** Welches Segmentierungsmodell */
export type SegmentationQuality = 'standard' | 'high';

/** Ab welcher Modell-Sicherheit ein Pixel als Person gilt (weicher Übergang dazwischen) */
const PERSON_FROM = 0.5;
const PERSON_FULL = 0.8;
/** Anteil des neuen Frames: ruhige Bereiche / bei deutlicher Änderung */
const FOLLOW_SLOW = 0.3;
const FOLLOW_FAST = 0.9;
/** Längste Kante der groben Maske bzw. der verfeinerten Maske in Pixeln */
const COARSE_EDGE = 480;
const FINE_EDGE = 640;
/** Kantenverfeinerung: Farbabstand (0–1 je Kanal), ab dem Nachbarn kaum noch zählen, und räumliche Reichweite */
const SIGMA_COLOR = 0.09;
const SIGMA_SPACE = 2.0;
/** „Nur eine Person“: Längste Kante der Auswahl-Maske, Mindestgröße einer Person (Anteil am Bild), Rand um die Auswahl */
const PICK_EDGE = 160;
const PICK_MIN_AREA = 0.004;
const PICK_DILATE = 2;

const VERTEX = `#version 300 es
in vec2 position;
out vec2 texCoords;
void main() {
  // Bewusst ohne Y-Spiegelung: diese Schritte sollen Maske und Bild 1:1 abbilden
  texCoords = (position + 1.0) / 2.0;
  gl_Position = vec4(position, 0.0, 1.0);
}`;

// Ausgabe wie LiveKits Kategorie-Maske: 1 = Hintergrund, 0 = Person (im Rotkanal)
const TEMPORAL = `#version 300 es
precision highp float;
in vec2 texCoords;
uniform sampler2D u_confidence;
uniform sampler2D u_previous;
uniform vec2 u_texel;
uniform vec2 u_range;
uniform vec2 u_follow;
uniform bool u_reset;
// true: die Maske ist die Hintergrund-Wahrscheinlichkeit (Mehrklassen-Modell), sonst Person
uniform bool u_backgroundMask;
out vec4 fragColor;

float conf(vec2 offset) {
  float v = texture(u_confidence, texCoords + offset * u_texel).r;
  return u_backgroundMask ? 1.0 - v : v;
}

void main() {
  // 3×3-Zeltfilter auf der Wahrscheinlichkeit
  float c = conf(vec2(0.0)) * 4.0
    + (conf(vec2(1.0, 0.0)) + conf(vec2(-1.0, 0.0)) + conf(vec2(0.0, 1.0)) + conf(vec2(0.0, -1.0))) * 2.0
    + conf(vec2(1.0, 1.0)) + conf(vec2(-1.0, 1.0)) + conf(vec2(1.0, -1.0)) + conf(vec2(-1.0, -1.0));
  c /= 16.0;

  float background = 1.0 - smoothstep(u_range.x, u_range.y, c);
  if (u_reset) {
    fragColor = vec4(background, background, background, 1.0);
    return;
  }
  float previous = texture(u_previous, texCoords).r;
  float follow = mix(u_follow.x, u_follow.y, smoothstep(0.15, 0.5, abs(background - previous)));
  float value = mix(previous, background, follow);
  fragColor = vec4(value, value, value, 1.0);
}`;

const REFINE = `#version 300 es
precision highp float;
in vec2 texCoords;
uniform sampler2D u_mask;
uniform sampler2D u_frame;
uniform vec2 u_step;
uniform float u_colorK;
uniform float u_spaceK;
// „Nur eine Person“: 1 = gehört zur gewählten Person (inkl. Rand), 0 = wird Hintergrund
uniform sampler2D u_keep;
uniform bool u_single;
out vec4 fragColor;

float finish(float v) {
  return u_single ? max(v, 1.0 - texture(u_keep, texCoords).r) : v;
}

void main() {
  float center = texture(u_mask, texCoords).r;
  // Abseits der Kante (rundum sicher Person bzw. Hintergrund) gibt es nichts zu verfeinern
  float lo = center;
  float hi = center;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      float m = texture(u_mask, texCoords + vec2(float(x), float(y)) * u_step * 3.0).r;
      lo = min(lo, m);
      hi = max(hi, m);
    }
  }
  if (hi < 0.02 || lo > 0.98) {
    float c = finish(center);
    fragColor = vec4(c, c, c, 1.0);
    return;
  }

  vec3 guide = texture(u_frame, texCoords).rgb;
  float sum = 0.0;
  float weights = 0.0;
  for (int y = -3; y <= 3; y++) {
    for (int x = -3; x <= 3; x++) {
      vec2 offset = vec2(float(x), float(y)) * u_step;
      vec3 d = texture(u_frame, texCoords + offset).rgb - guide;
      float w = exp(-dot(d, d) * u_colorK - float(x * x + y * y) * u_spaceK);
      sum += texture(u_mask, texCoords + offset).r * w;
      weights += w;
    }
  }
  float v = finish(sum / max(weights, 1e-5));
  fragColor = vec4(v, v, v, 1.0);
}`;

const COPY = `#version 300 es
precision mediump float;
in vec2 texCoords;
uniform sampler2D u_source;
out vec4 fragColor;
void main() {
  fragColor = texture(u_source, texCoords);
}`;

type Target = { tex: WebGLTexture; fb: WebGLFramebuffer };

/** Eigene GL-Schritte: Wahrscheinlichkeit → geglättete grobe Maske → am Bild verfeinerte Maske */
class MaskRefiner {
  private temporal: WebGLProgram;
  private refine: WebGLProgram;
  private buffer: WebGLBuffer;
  private coarse: Target[];
  private fine: Target;
  private frameTex: WebGLTexture;
  private copy: WebGLProgram;
  private copySource: WebGLUniformLocation | null;
  private pick: Target;
  private pickSize = [0, 0] as [number, number];
  private keepTex: WebGLTexture;
  private pixels = new Uint8Array(0);
  private labels = new Int32Array(0);
  private stack = new Int32Array(0);
  private keep = new Uint8Array(0);
  private keepTmp = new Uint8Array(0);
  /** Zuletzt gewählte Person (ohne Rand) – damit die Auswahl nicht zwischen zwei Personen springt */
  private chosen = new Uint8Array(0);
  private tu: Record<string, WebGLUniformLocation | null>;
  private ru: Record<string, WebGLUniformLocation | null>;
  private coarseSize = [0, 0] as [number, number];
  private fineSize = [0, 0] as [number, number];
  private current = 0;
  private fresh = true;

  constructor(private gl: WebGL2RenderingContext) {
    this.temporal = this.program(TEMPORAL);
    this.refine = this.program(REFINE);
    const loc = (p: WebGLProgram, names: string[]) => Object.fromEntries(names.map((n) => [n, gl.getUniformLocation(p, n)]));
    this.tu = loc(this.temporal, ['u_confidence', 'u_previous', 'u_texel', 'u_range', 'u_follow', 'u_reset', 'u_backgroundMask']);
    this.ru = loc(this.refine, ['u_mask', 'u_frame', 'u_step', 'u_colorK', 'u_spaceK', 'u_keep', 'u_single']);
    this.copy = this.program(COPY);
    this.copySource = gl.getUniformLocation(this.copy, 'u_source');
    this.buffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, -1, 1, 1, 1, -1, -1, 1, 1, 1, -1]), gl.STATIC_DRAW);
    this.coarse = [this.target(), this.target()];
    this.fine = this.target();
    this.frameTex = this.texture();
    this.pick = this.target();
    this.keepTex = this.texture();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private shader(type: number, source: string) {
    const gl = this.gl;
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(`Masken-Shader lässt sich nicht übersetzen: ${log}`);
    }
    return shader;
  }

  private program(fragment: string) {
    const gl = this.gl;
    const vs = this.shader(gl.VERTEX_SHADER, VERTEX);
    const fs = this.shader(gl.FRAGMENT_SHADER, fragment);
    const program = gl.createProgram()!;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.bindAttribLocation(program, 0, 'position');
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      throw new Error(`Masken-Shader lässt sich nicht linken: ${log}`);
    }
    return program;
  }

  private texture() {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    return tex;
  }

  private target(): Target {
    const gl = this.gl;
    const tex = this.texture();
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fb };
  }

  private resize(targets: Target[], size: [number, number], edge: number, frameWidth: number, frameHeight: number) {
    const scale = Math.min(1, edge / Math.max(frameWidth, frameHeight));
    const w = Math.max(1, Math.round(frameWidth * scale));
    const h = Math.max(1, Math.round(frameHeight * scale));
    if (w === size[0] && h === size[1]) return false;
    const gl = this.gl;
    for (const t of targets) {
      gl.bindTexture(gl.TEXTURE_2D, t.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    size[0] = w;
    size[1] = h;
    return true;
  }

  private draw(program: WebGLProgram, target: Target, size: [number, number]) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fb);
    gl.viewport(0, 0, size[0], size[1]);
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.enableVertexAttribArray(0);
  }

  /** Neue Wahrscheinlichkeits-Maske einarbeiten; liefert die verfeinerte Hintergrund-Maske */
  /**
   * „Nur eine Person“: grobe Maske klein zurücklesen, zusammenhängende Personen-Flächen suchen und
   * eine behalten – groß und nahe der Mitte, bevorzugt die bisher gewählte. Ergebnis als Textur (Rand inklusive).
   */
  private selectPerson(coarse: WebGLTexture, fw: number, fh: number) {
    const gl = this.gl;
    if (this.resize([this.pick], this.pickSize, PICK_EDGE, fw, fh)) this.chosen = new Uint8Array(0);
    const [w, h] = this.pickSize;
    const n = w * h;
    if (this.pixels.length !== n * 4) {
      this.pixels = new Uint8Array(n * 4);
      this.labels = new Int32Array(n);
      this.stack = new Int32Array(n);
      this.keep = new Uint8Array(n);
      this.keepTmp = new Uint8Array(n);
    }

    this.draw(this.copy, this.pick, this.pickSize);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, coarse);
    gl.uniform1i(this.copySource, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, this.pixels);

    // Zusammenhängende Flächen (4er-Nachbarschaft); Person = Hintergrundwert unter 50 %
    const { pixels, labels, stack, keep, keepTmp } = this;
    labels.fill(0);
    const prev = this.chosen.length === n ? this.chosen : null;
    const cx = (w - 1) / 2;
    const cy = (h - 1) / 2;
    const halfDiag = Math.hypot(w, h) / 2;
    let best = 0;
    let bestScore = 0;
    let label = 0;
    for (let start = 0; start < n; start++) {
      if (labels[start] || pixels[start * 4]! >= 128) continue;
      label++;
      let top = 0;
      stack[top++] = start;
      labels[start] = label;
      let area = 0;
      let sx = 0;
      let sy = 0;
      let overlap = 0;
      while (top) {
        const i = stack[--top]!;
        const x = i % w;
        const y = (i - x) / w;
        area++;
        sx += x;
        sy += y;
        if (prev?.[i]) overlap++;
        const visit = (j: number) => {
          if (!labels[j] && pixels[j * 4]! < 128) {
            labels[j] = label;
            stack[top++] = j;
          }
        };
        if (x > 0) visit(i - 1);
        if (x < w - 1) visit(i + 1);
        if (y > 0) visit(i - w);
        if (y < h - 1) visit(i + w);
      }
      if (area < n * PICK_MIN_AREA) continue;
      const d = Math.hypot(sx / area - cx, sy / area - cy) / halfDiag;
      let score = area * (1 - 0.7 * Math.min(1, d));
      if (prev && overlap > area * 0.3) score *= 2;
      if (score > bestScore) {
        bestScore = score;
        best = label;
      }
    }

    if (!best) {
      // Niemand erkannt: nichts einschränken
      keep.fill(255);
      this.chosen = new Uint8Array(0);
    } else {
      const chosen = new Uint8Array(n);
      for (let i = 0; i < n; i++) chosen[i] = labels[i] === best ? 1 : 0;
      this.chosen = chosen;
      // Rand um die Person (getrennt waagrecht/senkrecht), damit die Kantenverfeinerung Luft hat
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let v = 0;
          for (let k = Math.max(0, x - PICK_DILATE); k <= Math.min(w - 1, x + PICK_DILATE) && !v; k++) v = chosen[y * w + k]!;
          keepTmp[y * w + x] = v;
        }
      }
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let v = 0;
          for (let k = Math.max(0, y - PICK_DILATE); k <= Math.min(h - 1, y + PICK_DILATE) && !v; k++) v = keepTmp[k * w + x]!;
          keep[y * w + x] = v ? 255 : 0;
        }
      }
    }

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.keepTex);
    const align = gl.getParameter(gl.UNPACK_ALIGNMENT) as number;
    const flip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL) as boolean;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    if (flip) gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, keep);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, align);
    if (flip) gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  }

  process(confidence: WebGLTexture, backgroundMask: boolean, frame: VideoFrame, single: boolean): WebGLTexture {
    const gl = this.gl;
    const fw = frame.displayWidth;
    const fh = frame.displayHeight;
    if (this.resize(this.coarse, this.coarseSize, COARSE_EDGE, fw, fh)) this.fresh = true;
    this.resize([this.fine], this.fineSize, FINE_EDGE, fw, fh);
    gl.disable(gl.BLEND);

    // 1. Grobe Maske, zeitlich geglättet
    const previous = this.current;
    const next = 1 - previous;
    this.draw(this.temporal, this.coarse[next]!, this.coarseSize);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, confidence);
    gl.uniform1i(this.tu.u_confidence!, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.coarse[previous]!.tex);
    gl.uniform1i(this.tu.u_previous!, 1);
    gl.uniform2f(this.tu.u_texel!, 1 / this.coarseSize[0], 1 / this.coarseSize[1]);
    gl.uniform2f(this.tu.u_range!, PERSON_FROM, PERSON_FULL);
    gl.uniform2f(this.tu.u_follow!, FOLLOW_SLOW, FOLLOW_FAST);
    gl.uniform1i(this.tu.u_reset!, this.fresh ? 1 : 0);
    gl.uniform1i(this.tu.u_backgroundMask!, backgroundMask ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    this.current = next;
    this.fresh = false;
    if (single) this.selectPerson(this.coarse[next]!.tex, fw, fh);

    // 2. Kamerabild hochladen (wie LiveKit: ohne Y-Spiegelung) und Kanten verfeinern
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTex);
    const flip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL) as boolean;
    if (flip) gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    if (flip) gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);

    this.draw(this.refine, this.fine, this.fineSize);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.coarse[next]!.tex);
    gl.uniform1i(this.ru.u_mask!, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTex);
    gl.uniform1i(this.ru.u_frame!, 1);
    gl.uniform2f(this.ru.u_step!, 1 / this.coarseSize[0], 1 / this.coarseSize[1]);
    gl.uniform1f(this.ru.u_colorK!, 1 / (2 * SIGMA_COLOR * SIGMA_COLOR));
    gl.uniform1f(this.ru.u_spaceK!, 1 / (2 * SIGMA_SPACE * SIGMA_SPACE));
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.keepTex);
    gl.uniform1i(this.ru.u_keep!, 2);
    gl.uniform1i(this.ru.u_single!, single ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return this.fine.tex;
  }

  dispose() {
    const gl = this.gl;
    for (const t of [...this.coarse, this.fine]) {
      gl.deleteFramebuffer(t.fb);
      gl.deleteTexture(t.tex);
    }
    gl.deleteFramebuffer(this.pick.fb);
    gl.deleteTexture(this.pick.tex);
    gl.deleteTexture(this.keepTex);
    gl.deleteTexture(this.frameTex);
    gl.deleteBuffer(this.buffer);
    gl.deleteProgram(this.temporal);
    gl.deleteProgram(this.refine);
    gl.deleteProgram(this.copy);
  }
}

/* ───────────── Bild verbessern ───────────── */

/** Bildverbesserungen (jeweils an/aus) */
export interface Enhancements {
  /** Dunkle Bereiche aufhellen (schwaches Licht ausgleichen) */
  light: boolean;
  /** Haut weicher zeichnen, Kanten bleiben scharf */
  smooth: boolean;
  /** Etwas kräftigere, wärmere Farben */
  vivid: boolean;
}

export const NO_ENHANCEMENTS: Enhancements = { light: false, smooth: false, vivid: false };
export const anyEnhancement = (e: Enhancements) => e.light || e.smooth || e.vivid;

const ENHANCE_VERTEX = `#version 300 es
in vec2 position;
uniform bool u_flipY;
out vec2 texCoords;
void main() {
  texCoords = (position + 1.0) / 2.0;
  if (u_flipY) texCoords.y = 1.0 - texCoords.y;
  gl_Position = vec4(position, 0.0, 1.0);
}`;

const ENHANCE = `#version 300 es
precision highp float;
in vec2 texCoords;
uniform sampler2D u_source;
uniform vec2 u_texel;
uniform float u_light;
uniform float u_smooth;
uniform float u_vivid;
out vec4 fragColor;
const vec3 LUMA = vec3(0.299, 0.587, 0.114);

void main() {
  vec3 c = texture(u_source, texCoords).rgb;

  // Weicher Fokus: bilateraler Filter – glättet feine Struktur (Haut), Kanten mit Farbsprung bleiben
  if (u_smooth > 0.0) {
    vec3 sum = c;
    float weights = 1.0;
    for (int y = -2; y <= 2; y++) {
      for (int x = -2; x <= 2; x++) {
        if (x == 0 && y == 0) continue;
        vec3 s = texture(u_source, texCoords + vec2(float(x), float(y)) * u_texel * 2.0).rgb;
        vec3 d = s - c;
        float w = exp(-dot(d, d) * 180.0 - float(x * x + y * y) * 0.18);
        sum += s * w;
        weights += w;
      }
    }
    c = mix(c, sum / weights, 0.75 * u_smooth);
  }

  // Aufhellen: Tiefen und Mitten anheben, Lichter bleiben (kein Ausfressen)
  if (u_light > 0.0) {
    float l = dot(c, LUMA);
    float lifted = pow(max(l, 1e-4), 1.0 / (1.0 + 0.45 * u_light));
    c *= lifted / max(l, 1e-4);
    c = mix(c, c * c * (3.0 - 2.0 * c), 0.15 * u_light);
  }

  // Lebendige Farben: etwas mehr Sättigung, minimal wärmer
  if (u_vivid > 0.0) {
    float l = dot(c, LUMA);
    c = mix(vec3(l), c, 1.0 + 0.22 * u_vivid);
    c *= vec3(1.0 + 0.035 * u_vivid, 1.0 + 0.01 * u_vivid, 1.0 - 0.035 * u_vivid);
  }

  fragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

/** Letzter Schritt: verbessertes Bild in den Canvas zeichnen (nach LiveKit oder direkt vom Kamerabild) */
class Enhancer {
  private program: WebGLProgram;
  private buffer: WebGLBuffer;
  private source: WebGLTexture;
  private sourceSize = [0, 0];
  private u: Record<string, WebGLUniformLocation | null>;

  constructor(private gl: WebGL2RenderingContext) {
    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(`Bild-Shader: ${gl.getShaderInfoLog(sh)}`);
      return sh;
    };
    const vs = compile(gl.VERTEX_SHADER, ENHANCE_VERTEX);
    const fs = compile(gl.FRAGMENT_SHADER, ENHANCE);
    const program = gl.createProgram()!;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.bindAttribLocation(program, 0, 'position');
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`Bild-Shader: ${gl.getProgramInfoLog(program)}`);
    this.program = program;
    this.u = Object.fromEntries(
      ['u_source', 'u_texel', 'u_light', 'u_smooth', 'u_vivid', 'u_flipY'].map((n) => [n, gl.getUniformLocation(program, n)]),
    );
    this.buffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, -1, 1, 1, 1, -1, -1, 1, 1, 1, -1]), gl.STATIC_DRAW);
    this.source = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.source);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  }

  /**
   * Quelle: das von LiveKit gezeichnete Bild im Canvas (frame = null) oder direkt das Kamerabild.
   * Ergebnis landet im Canvas.
   */
  apply(e: Enhancements, width: number, height: number, frame: VideoFrame | null) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.source);
    if (frame) {
      const flip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL) as boolean;
      if (flip) gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      if (flip) gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    } else {
      if (this.sourceSize[0] !== width || this.sourceSize[1] !== height) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        this.sourceSize = [width, height];
      }
      gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, width, height);
    }
    gl.viewport(0, 0, width, height);
    gl.disable(gl.BLEND);
    gl.useProgram(this.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.enableVertexAttribArray(0);
    gl.uniform1i(this.u.u_source!, 0);
    gl.uniform2f(this.u.u_texel!, 1 / width, 1 / height);
    gl.uniform1f(this.u.u_light!, e.light ? 1 : 0);
    gl.uniform1f(this.u.u_smooth!, e.smooth ? 1 : 0);
    gl.uniform1f(this.u.u_vivid!, e.vivid ? 1 : 0);
    // Kamerabild liegt kopfüber in der Textur (erste Zeile oben), der Canvas-Inhalt nicht
    gl.uniform1i(this.u.u_flipY!, frame ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  dispose() {
    const gl = this.gl;
    gl.deleteTexture(this.source);
    gl.deleteBuffer(this.buffer);
    gl.deleteProgram(this.program);
  }
}

/**
 * BackgroundTransformer mit Wahrscheinlichkeits-Maske, Glättung und Kantenverfeinerung.
 * Zusammensetzen (Weichzeichnen, Hintergrundbild, Kantenverlauf) übernimmt weiterhin LiveKits WebGL-Pipeline.
 */
export class SmoothBackgroundTransformer extends BackgroundTransformer {
  private refiner?: MaskRefiner;
  private enhancer?: Enhancer;
  /** Nur die Person behalten, die am größten und am ehesten in der Mitte ist */
  singlePerson = true;
  /** Bildverbesserungen; wirken auch ohne Hintergrund-Effekt (backgroundDisabled) */
  enhancements: Enhancements = { ...NO_ENHANCEMENTS };
  /** MediaPipe verlangt streng steigende Zeitstempel, sonst bleibt der Graph dauerhaft im Fehlerzustand */
  private lastTimestamp = 0;

  constructor(
    opts: BackgroundOptions,
    readonly quality: SegmentationQuality = 'standard',
  ) {
    super(opts);
  }

  override async init(...args: Parameters<BackgroundTransformer['init']>) {
    this.disposeRefiner();
    await super.init(...args);
    await this.imageSegmenter?.setOptions({ outputCategoryMask: false, outputConfidenceMasks: true });
  }

  override async restart(...args: Parameters<BackgroundTransformer['restart']>) {
    // Neuer Canvas = neuer WebGL-Kontext; die alten Puffer gehören zum alten Kontext
    this.disposeRefiner();
    await super.restart(...args);
  }

  override async destroy(...args: Parameters<BackgroundTransformer['destroy']>) {
    this.disposeRefiner();
    await super.destroy(...args);
  }

  private disposeRefiner() {
    try {
      this.refiner?.dispose();
      this.enhancer?.dispose();
    } catch {
      /* Kontext schon weg */
    }
    this.refiner = undefined;
    this.enhancer = undefined;
  }

  private context() {
    // Liefert den bestehenden Kontext, den sich MediaPipe und LiveKit teilen
    return (this.canvas as OffscreenCanvas | undefined)?.getContext('webgl2') ?? null;
  }

  private enhance(width: number, height: number, frame: VideoFrame | null) {
    const gl = this.context();
    if (!gl) return;
    this.enhancer ??= new Enhancer(gl);
    this.enhancer.apply(this.enhancements, width, height, frame);
  }

  private refineMask(result: ImageSegmenterResult, frame: VideoFrame) {
    // Selfie-Modell: eine Maske „Person“; Mehrklassen-Modell: Maske 0 = Hintergrund
    const mask = result.confidenceMasks?.[0];
    if (!mask || !this.gl) return;
    const gl = this.context();
    if (!gl) return;
    this.refiner ??= new MaskRefiner(gl);
    const multiclass = (result.confidenceMasks?.length ?? 0) > 1;
    this.gl.updateMask(this.refiner.process(mask.getAsWebGLTexture(), multiclass, frame, this.singlePerson));
  }

  /** Wie im Original, nur mit refineMask statt der Kategorie-Maske */
  override async transform(frame: VideoFrame, controller: TransformStreamDefaultController<VideoFrame>) {
    let enqueued = false;
    try {
      if (!(frame instanceof VideoFrame) || frame.codedWidth === 0 || frame.codedHeight === 0) return;

      const noBackground =
        (this.options.backgroundDisabled ?? false) ||
        (typeof this.options.blurRadius !== 'number' && typeof this.options.imagePath !== 'string');
      const enhancing = anyEnhancement(this.enhancements);
      if (this.isDisabled || (noBackground && !enhancing)) {
        controller.enqueue(frame);
        enqueued = true;
        return;
      }

      // Nur Bild verbessern, ohne Hintergrund-Effekt: keine Segmentierung nötig
      if (noBackground) {
        if (!this.canvas) throw new TypeError('Canvas needs to be initialized first');
        this.canvas.width = frame.displayWidth;
        this.canvas.height = frame.displayHeight;
        this.enhance(frame.displayWidth, frame.displayHeight, frame);
        controller.enqueue(new VideoFrame(this.canvas, { timestamp: frame.timestamp || Date.now() }));
        return;
      }

      const frameTimeMs = Date.now();
      if (!this.canvas) throw new TypeError('Canvas needs to be initialized first');
      this.canvas.width = frame.displayWidth;
      this.canvas.height = frame.displayHeight;

      // Ersten Frame sofort unverändert zeigen, während Segmentierung und Zeichnen anlaufen
      if (this.isFirstFrame) {
        controller.enqueue(frame.clone());
        const video = this.inputVideo;
        if (video) {
          await new Promise((resolve) => {
            video.requestVideoFrameCallback((_now, e) => {
              setTimeout(resolve, e.expectedDisplayTime - e.presentationTime);
            });
          });
        }
      }
      if (this.isDisabled || !this.imageSegmenter) return;
      this.isFirstFrame = false;

      const filterStart = performance.now();
      // segmentForVideo läuft synchron, der Rückruf kommt noch vor dem Zeichnen
      const segmentStart = performance.now();
      this.lastTimestamp = Math.max(segmentStart, this.lastTimestamp + 1);
      this.imageSegmenter.segmentForVideo(frame, this.lastTimestamp, (result) => {
        this.segmentationTimeMs = performance.now() - segmentStart;
        try {
          this.refineMask(result, frame);
        } finally {
          result.close();
        }
      });

      // MediaPipe stellt beim Mehrklassen-Modell die Mischfunktion auf ONE/ONE und lässt sie so;
      // LiveKit setzt sie nur einmal beim Start und würde sonst ein weißes Bild zeichnen
      const ctx = this.context();
      if (ctx) {
        ctx.blendFunc(ctx.SRC_ALPHA, ctx.ONE_MINUS_SRC_ALPHA);
        ctx.blendEquation(ctx.FUNC_ADD);
      }
      this.gl?.renderFrame(frame);
      if (enhancing) this.enhance(frame.displayWidth, frame.displayHeight, null);
      if (this.canvas.width > 0 && this.canvas.height > 0) {
        controller.enqueue(new VideoFrame(this.canvas, { timestamp: frame.timestamp || frameTimeMs }));
        const filterTimeMs = performance.now() - filterStart;
        this.options.onFrameProcessed?.({
          processingTimeMs: this.segmentationTimeMs + filterTimeMs,
          segmentationTimeMs: this.segmentationTimeMs,
          filterTimeMs,
        });
      } else {
        controller.enqueue(frame);
        enqueued = true;
      }
    } catch (e) {
      console.error('Hintergrund-Effekt: Frame konnte nicht verarbeitet werden', e);
    } finally {
      if (!enqueued) frame.close();
    }
  }
}

/** Wie LiveKits BackgroundProcessor(), aber mit der verbesserten Maske und Bildverbesserungen */
export function SmoothBackgroundProcessor(
  opts: BackgroundOptions,
  quality: SegmentationQuality = 'standard',
  extra: { singlePerson?: boolean; enhancements?: Enhancements } = {},
) {
  const transformer = new SmoothBackgroundTransformer(opts, quality);
  if (extra.singlePerson !== undefined) transformer.singlePerson = extra.singlePerson;
  if (extra.enhancements) transformer.enhancements = { ...extra.enhancements };
  return new BackgroundProcessorWrapper(transformer, 'background-processor');
}
