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
out vec4 fragColor;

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
    fragColor = vec4(center, center, center, 1.0);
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
  float v = sum / max(weights, 1e-5);
  fragColor = vec4(v, v, v, 1.0);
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
    this.ru = loc(this.refine, ['u_mask', 'u_frame', 'u_step', 'u_colorK', 'u_spaceK']);
    this.buffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, -1, 1, 1, 1, -1, -1, 1, 1, 1, -1]), gl.STATIC_DRAW);
    this.coarse = [this.target(), this.target()];
    this.fine = this.target();
    this.frameTex = this.texture();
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
  process(confidence: WebGLTexture, backgroundMask: boolean, frame: VideoFrame): WebGLTexture {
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
    gl.deleteTexture(this.frameTex);
    gl.deleteBuffer(this.buffer);
    gl.deleteProgram(this.temporal);
    gl.deleteProgram(this.refine);
  }
}

/**
 * BackgroundTransformer mit Wahrscheinlichkeits-Maske, Glättung und Kantenverfeinerung.
 * Zusammensetzen (Weichzeichnen, Hintergrundbild, Kantenverlauf) übernimmt weiterhin LiveKits WebGL-Pipeline.
 */
export class SmoothBackgroundTransformer extends BackgroundTransformer {
  private refiner?: MaskRefiner;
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
    } catch {
      /* Kontext schon weg */
    }
    this.refiner = undefined;
  }

  private refineMask(result: ImageSegmenterResult, frame: VideoFrame) {
    // Selfie-Modell: eine Maske „Person“; Mehrklassen-Modell: Maske 0 = Hintergrund
    const mask = result.confidenceMasks?.[0];
    if (!mask || !this.gl || !this.canvas) return;
    // Liefert den bestehenden Kontext, den sich MediaPipe und LiveKit teilen
    const gl = (this.canvas as OffscreenCanvas).getContext('webgl2');
    if (!gl) return;
    this.refiner ??= new MaskRefiner(gl);
    const multiclass = (result.confidenceMasks?.length ?? 0) > 1;
    this.gl.updateMask(this.refiner.process(mask.getAsWebGLTexture(), multiclass, frame));
  }

  /** Wie im Original, nur mit refineMask statt der Kategorie-Maske */
  override async transform(frame: VideoFrame, controller: TransformStreamDefaultController<VideoFrame>) {
    let enqueued = false;
    try {
      if (!(frame instanceof VideoFrame) || frame.codedWidth === 0 || frame.codedHeight === 0) return;

      const skip =
        this.isDisabled ||
        (this.options.backgroundDisabled ?? false) ||
        (typeof this.options.blurRadius !== 'number' && typeof this.options.imagePath !== 'string');
      if (skip) {
        controller.enqueue(frame);
        enqueued = true;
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
      const ctx = (this.canvas as OffscreenCanvas).getContext('webgl2');
      if (ctx) {
        ctx.blendFunc(ctx.SRC_ALPHA, ctx.ONE_MINUS_SRC_ALPHA);
        ctx.blendEquation(ctx.FUNC_ADD);
      }
      this.gl?.renderFrame(frame);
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

/** Wie LiveKits BackgroundProcessor(), aber mit der verbesserten Maske */
export function SmoothBackgroundProcessor(opts: BackgroundOptions, quality: SegmentationQuality = 'standard') {
  return new BackgroundProcessorWrapper(new SmoothBackgroundTransformer(opts, quality), 'background-processor');
}
