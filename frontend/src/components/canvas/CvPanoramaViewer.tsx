// language: TypeScript (React TSX), file: frontend/src/components/canvas/CvPanoramaViewer.tsx
// Dependency-free 360° equirectangular viewer. WebGL2 first, WebGL1 fallback, <img> fallback when no GL context
// exists. One full-screen quad + one fragment shader that turns each pixel into a view ray from the camera
// yaw/pitch/fov and samples the equirect texture by longitude/latitude. rAF only runs while something is moving
// (drag, inertia, zoom, resize, texture upload), so a canvas full of these stays quiet at rest.
import { useEffect, useRef, useState } from 'react';
import '../../styles/canvas-panorama.css';

type GL = WebGLRenderingContext | WebGL2RenderingContext;

const DEG = Math.PI / 180;
const TAU = Math.PI * 2;
const PITCH_LIMIT = 85 * DEG;
const FOV_MIN = 25;
const FOV_MAX = 100;
const DPR_CAP = 2;
const INERTIA_DAMPING = 5.2; // velocity decay per second (exp)
const INERTIA_MIN_SPEED = 0.012; // rad/s — below this the glide is over and rAF stops
const INERTIA_START_SPEED = 0.05; // rad/s at release needed to start a glide
const FLING_IDLE_MS = 90; // released after a pause → drop the pointer, no glide
const WHEEL_ZOOM_RATE = 0.0012;

const VERTEX_SRC = `
attribute vec2 a_pos;
void main() {
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

// Screen pixel → camera-space ray → world direction → (lon, lat) → equirect (u, v).
// Equirect image layout: u = 0 at lon -PI, u = 1 at lon +PI; v = 0 is the top row (lat +PI/2), v = 1 the bottom.
const FRAGMENT_BODY = `
uniform sampler2D u_tex;
uniform vec2 u_res;
uniform float u_yaw;
uniform float u_pitch;
uniform float u_tan_half_fov;
const float PI = 3.141592653589793;
void main() {
  vec2 p = (gl_FragCoord.xy * 2.0 - u_res) / u_res.y;
  float cy = cos(u_yaw);
  float sy = sin(u_yaw);
  float cp = cos(u_pitch);
  float sp = sin(u_pitch);
  vec3 fwd = vec3(sy * cp, sp, -cy * cp);
  vec3 right = vec3(cy, 0.0, sy);
  vec3 up = vec3(-sy * sp, cp, cy * sp);
  vec3 dir = normalize(fwd + right * (p.x * u_tan_half_fov) + up * (p.y * u_tan_half_fov));
  float lon = atan(dir.x, -dir.z);
  float lat = asin(clamp(dir.y, -1.0, 1.0));
  vec2 uv = vec2(lon / (2.0 * PI) + 0.5, 0.5 - lat / PI);
  gl_FragColor = texture2D(u_tex, uv);
}
`;

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function wrapYaw(y: number): number {
  let out = (y + Math.PI) % TAU;
  if (out < 0) out += TAU;
  return out - Math.PI;
}

function isPowerOfTwo(v: number): boolean {
  return v > 0 && (v & (v - 1)) === 0;
}

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

interface EngineCallbacks {
  onContextLost: () => void;
  onContextRestored: (ok: boolean) => void;
}

interface InitialView {
  yaw: number;
  pitch: number;
  fov: number;
}

class PanoEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: GL;
  private readonly isWebGL2: boolean;
  private readonly cb: EngineCallbacks;

  private program: WebGLProgram | null = null;
  private quad: WebGLBuffer | null = null;
  private texture: WebGLTexture | null = null;
  private aPos = -1;
  private uRes: WebGLUniformLocation | null = null;
  private uYaw: WebGLUniformLocation | null = null;
  private uPitch: WebGLUniformLocation | null = null;
  private uTan: WebGLUniformLocation | null = null;
  private uTex: WebGLUniformLocation | null = null;

  private image: HTMLImageElement | null = null;
  private textureReady = false;
  private lost = false;
  private disposed = false;
  private interactive: boolean;

  // camera state. yaw = 0 looks down -Z, pitch = 0 is level, both in radians.
  private yaw = 0;
  private pitch = 0;
  private fov = 75;
  private vYaw = 0;
  private vPitch = 0;

  private raf = 0;
  private lastFrame = 0;
  private dragging = false;
  private pointerId = -1;
  private lastX = 0;
  private lastY = 0;
  private lastMoveAt = 0;

  static create(canvas: HTMLCanvasElement, view: InitialView, interactive: boolean, cb: EngineCallbacks): PanoEngine | null {
    const attrs: WebGLContextAttributes = {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
      powerPreference: 'default',
    };
    let gl: GL | null = null;
    let isWebGL2 = false;
    try {
      gl = canvas.getContext('webgl2', attrs);
      if (gl) isWebGL2 = true;
    } catch {
      gl = null;
    }
    if (!gl) {
      try {
        gl = canvas.getContext('webgl', attrs);
      } catch {
        gl = null;
      }
    }
    if (!gl) return null;
    const engine = new PanoEngine(canvas, gl, isWebGL2, view, interactive, cb);
    if (!engine.buildResources()) return null;
    return engine;
  }

  private constructor(canvas: HTMLCanvasElement, gl: GL, isWebGL2: boolean, view: InitialView, interactive: boolean, cb: EngineCallbacks) {
    this.canvas = canvas;
    this.gl = gl;
    this.isWebGL2 = isWebGL2;
    this.cb = cb;
    this.interactive = interactive;
    this.yaw = wrapYaw(finiteOr(view.yaw, 0));
    this.pitch = clamp(finiteOr(view.pitch, 0), -PITCH_LIMIT, PITCH_LIMIT);
    this.fov = clamp(finiteOr(view.fov, 75), FOV_MIN, FOV_MAX);
    this.bindListeners();
    this.syncSize();
  }

  // ---------- GL resources ----------

  private fragmentSource(): string {
    let precision = 'highp';
    try {
      const fmt = this.gl.getShaderPrecisionFormat(this.gl.FRAGMENT_SHADER, this.gl.HIGH_FLOAT);
      if (!fmt || fmt.precision === 0) precision = 'mediump';
    } catch {
      precision = 'mediump';
    }
    return `precision ${precision} float;\n${FRAGMENT_BODY}`;
  }

  private compileShader(type: number, src: string): WebGLShader | null {
    const gl = this.gl;
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  private buildProgram(): WebGLProgram | null {
    const gl = this.gl;
    const vs = this.compileShader(gl.VERTEX_SHADER, VERTEX_SRC);
    if (!vs) return null;
    const fs = this.compileShader(gl.FRAGMENT_SHADER, this.fragmentSource());
    if (!fs) {
      gl.deleteShader(vs);
      return null;
    }
    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return null;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.detachShader(program, vs);
    gl.detachShader(program, fs);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      return null;
    }
    return program;
  }

  // (Re)creates program / quad / uniform locations. Called on first init and after webglcontextrestored.
  private buildResources(): boolean {
    const gl = this.gl;
    try {
      const program = this.buildProgram();
      if (!program) return false;
      const quad = gl.createBuffer();
      if (!quad) {
        gl.deleteProgram(program);
        return false;
      }
      this.program = program;
      this.quad = quad;
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      // One triangle strip covering the whole clip volume: (-1,-1) (1,-1) (-1,1) (1,1).
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      this.aPos = gl.getAttribLocation(program, 'a_pos');
      this.uRes = gl.getUniformLocation(program, 'u_res');
      this.uYaw = gl.getUniformLocation(program, 'u_yaw');
      this.uPitch = gl.getUniformLocation(program, 'u_pitch');
      this.uTan = gl.getUniformLocation(program, 'u_tan_half_fov');
      this.uTex = gl.getUniformLocation(program, 'u_tex');
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.DITHER);
      gl.clearColor(0.043, 0.043, 0.043, 1);
      this.textureReady = false;
      this.texture = null;
      return true;
    } catch {
      return false;
    }
  }

  // ---------- texture ----------

  /** Stores the decoded equirect image and uploads it. Returns false only when the upload itself failed. */
  setImage(img: HTMLImageElement): boolean {
    this.image = img;
    if (this.lost || this.gl.isContextLost()) return true; // re-uploaded on context restore
    return this.uploadTexture(img);
  }

  clearImage(): void {
    this.image = null;
    this.textureReady = false;
    if (this.texture && !this.lost && !this.gl.isContextLost()) this.gl.deleteTexture(this.texture);
    this.texture = null;
    this.schedule();
  }

  private uploadTexture(img: HTMLImageElement): boolean {
    const gl = this.gl;
    if (this.disposed || this.lost || gl.isContextLost()) return false;
    try {
      if (!this.texture) this.texture = gl.createTexture();
      if (!this.texture) return false;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      // Plain bilinear filtering, no mipmaps: works for NPOT images on WebGL1 as well as WebGL2.
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      const repeatOk = this.isWebGL2 || (isPowerOfTwo(w) && isPowerOfTwo(h));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, repeatOk ? gl.REPEAT : gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    } catch {
      this.textureReady = false;
      return false;
    }
    this.textureReady = true;
    this.schedule();
    return true;
  }

  // ---------- sizing / rendering ----------

  private syncSize(): boolean {
    const c = this.canvas;
    const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), DPR_CAP);
    const w = Math.max(1, Math.round(Math.max(0, c.clientWidth) * dpr));
    const h = Math.max(1, Math.round(Math.max(0, c.clientHeight) * dpr));
    if (c.width === w && c.height === h) return false;
    c.width = w;
    c.height = h;
    return true;
  }

  resize(): void {
    if (this.disposed) return;
    if (this.syncSize()) this.schedule();
  }

  private schedule(): void {
    if (this.disposed || this.lost || this.raf !== 0) return;
    this.raf = requestAnimationFrame(this.frame);
  }

  private cancelFrame(): void {
    if (this.raf !== 0) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
  }

  private readonly frame = (now: number): void => {
    this.raf = 0;
    if (this.disposed || this.lost) return;
    const dt = clamp((now - this.lastFrame) / 1000, 0, 0.05);
    this.lastFrame = now;
    let gliding = false;
    if (!this.dragging && this.interactive) {
      const speed = Math.max(Math.abs(this.vYaw), Math.abs(this.vPitch));
      if (speed > INERTIA_MIN_SPEED) {
        this.yaw = wrapYaw(this.yaw + this.vYaw * dt);
        const rawPitch = this.pitch + this.vPitch * dt;
        if (rawPitch >= PITCH_LIMIT) {
          this.pitch = PITCH_LIMIT;
          this.vPitch = 0;
        } else if (rawPitch <= -PITCH_LIMIT) {
          this.pitch = -PITCH_LIMIT;
          this.vPitch = 0;
        } else {
          this.pitch = rawPitch;
        }
        const decay = Math.exp(-INERTIA_DAMPING * dt);
        this.vYaw *= decay;
        this.vPitch *= decay;
        if (Math.abs(this.vYaw) <= INERTIA_MIN_SPEED) this.vYaw = 0;
        if (Math.abs(this.vPitch) <= INERTIA_MIN_SPEED) this.vPitch = 0;
        gliding = this.vYaw !== 0 || this.vPitch !== 0;
      }
    }
    this.draw();
    if (gliding) this.schedule();
  };

  private draw(): void {
    const gl = this.gl;
    if (this.disposed || this.lost || gl.isContextLost()) return;
    this.syncSize();
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.clearColor(0.043, 0.043, 0.043, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!this.textureReady || !this.program || !this.quad || !this.texture) return;
    gl.useProgram(this.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.enableVertexAttribArray(this.aPos);
    gl.vertexAttribPointer(this.aPos, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.uniform1i(this.uTex, 0);
    gl.uniform2f(this.uRes, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.uniform1f(this.uYaw, this.yaw);
    gl.uniform1f(this.uPitch, this.pitch);
    gl.uniform1f(this.uTan, Math.tan((this.fov * DEG) / 2));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  // ---------- interaction ----------

  setInteractive(v: boolean): void {
    this.interactive = v;
    if (!v) this.abortDrag();
  }

  private radPerPixel(): number {
    const h = Math.max(1, this.canvas.clientHeight);
    return (this.fov * DEG) / h;
  }

  private orbit(dx: number, dy: number): void {
    const k = this.radPerPixel();
    // Grab-the-world feel: dragging right moves the picture right (camera turns left); dragging down moves the
    // picture down (camera tilts up).
    this.yaw = wrapYaw(this.yaw - dx * k);
    const rawPitch = this.pitch + dy * k;
    if (rawPitch >= PITCH_LIMIT) {
      this.pitch = PITCH_LIMIT;
      if (dy > 0) this.vPitch = 0;
    } else if (rawPitch <= -PITCH_LIMIT) {
      this.pitch = -PITCH_LIMIT;
      if (dy < 0) this.vPitch = 0;
    } else {
      this.pitch = rawPitch;
    }
  }

  private abortDrag(): void {
    if (this.dragging) {
      const id = this.pointerId;
      this.dragging = false;
      this.pointerId = -1;
      try {
        if (id >= 0 && this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id);
      } catch {
        /* capture may already be gone */
      }
    }
    this.vYaw = 0;
    this.vPitch = 0;
  }

  private readonly onPointerDown = (e: PointerEvent): void => {
    if (!this.interactive || this.lost) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // Keep the gesture on the viewer: no node drag, no canvas pan, no text selection. React's delegated
    // pointerdown on the node root never sees this event because bubbling stops at the canvas.
    e.stopPropagation();
    e.preventDefault();
    if (this.dragging) return; // ignore extra fingers while orbiting
    this.dragging = true;
    this.pointerId = e.pointerId;
    this.vYaw = 0;
    this.vPitch = 0;
    this.lastX = e.clientX;
    this.lastY = e.clientY;
    this.lastMoveAt = performance.now();
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      /* pointer capture is best-effort */
    }
    this.schedule();
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    if (!this.dragging || e.pointerId !== this.pointerId) return;
    e.stopPropagation();
    const now = performance.now();
    const dx = e.clientX - this.lastX;
    const dy = e.clientY - this.lastY;
    this.lastX = e.clientX;
    this.lastY = e.clientY;
    const dt = (now - this.lastMoveAt) / 1000;
    this.lastMoveAt = now;
    this.orbit(dx, dy);
    if (dt > 0.0005) {
      // Blend consecutive samples so one jittery event doesn't decide the glide speed.
      const k = 0.65;
      const rad = this.radPerPixel();
      this.vYaw = this.vYaw * (1 - k) + (-(dx * rad) / dt) * k;
      this.vPitch = this.vPitch * (1 - k) + ((dy * rad) / dt) * k;
      this.vYaw = clamp(this.vYaw, -14, 14);
      this.vPitch = clamp(this.vPitch, -14, 14);
    }
    this.schedule();
  };

  private endDrag(now: number): void {
    if (!this.dragging) return;
    this.dragging = false;
    const id = this.pointerId;
    this.pointerId = -1;
    try {
      if (id >= 0 && this.canvas.hasPointerCapture(id)) this.canvas.releasePointerCapture(id);
    } catch {
      /* ignore */
    }
    const idle = now - this.lastMoveAt > FLING_IDLE_MS;
    const speed = Math.max(Math.abs(this.vYaw), Math.abs(this.vPitch));
    if (idle || !this.interactive || speed < INERTIA_START_SPEED) {
      this.vYaw = 0;
      this.vPitch = 0;
      return;
    }
    this.lastFrame = now;
    this.schedule();
  }

  private readonly onPointerUp = (e: PointerEvent): void => {
    if (!this.dragging || e.pointerId !== this.pointerId) return;
    e.stopPropagation();
    this.endDrag(performance.now());
  };

  private readonly onPointerCancel = (e: PointerEvent): void => {
    if (!this.dragging || e.pointerId !== this.pointerId) return;
    e.stopPropagation();
    this.abortDrag();
  };

  private readonly onLostCapture = (e: PointerEvent): void => {
    if (!this.dragging || e.pointerId !== this.pointerId) return;
    // Capture stolen by the browser mid-drag: stop cleanly, no glide.
    this.abortDrag();
  };

  private readonly onWheel = (e: WheelEvent): void => {
    if (!this.interactive) return; // let the canvas zoom take the wheel when the viewer is display-only
    e.preventDefault();
    e.stopPropagation();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const delta = e.deltaY * unit;
    if (delta === 0) return;
    const rate = e.ctrlKey ? WHEEL_ZOOM_RATE * 6 : WHEEL_ZOOM_RATE; // ctrlKey = trackpad pinch
    const next = clamp(this.fov * Math.exp(delta * rate), FOV_MIN, FOV_MAX);
    if (next === this.fov) return;
    this.fov = next;
    this.vYaw = 0;
    this.vPitch = 0;
    this.schedule();
  };

  // ---------- context loss ----------

  private readonly onContextLost = (e: Event): void => {
    e.preventDefault();
    if (this.disposed) return;
    this.lost = true;
    this.cancelFrame();
    this.dragging = false;
    this.pointerId = -1;
    this.vYaw = 0;
    this.vPitch = 0;
    // Objects from the lost context are dead; drop the refs so restore rebuilds them.
    this.program = null;
    this.quad = null;
    this.texture = null;
    this.textureReady = false;
    this.cb.onContextLost();
  };

  private readonly onContextRestored = (): void => {
    if (this.disposed) return;
    this.lost = false;
    this.gl.getError(); // drain the stale flag so the fresh context starts clean
    const ok = this.buildResources();
    if (ok && this.image) this.uploadTexture(this.image);
    this.cb.onContextRestored(ok);
    if (ok) {
      this.syncSize();
      this.schedule();
    }
  };

  // ---------- listeners / teardown ----------

  private bindListeners(): void {
    const c = this.canvas;
    c.addEventListener('pointerdown', this.onPointerDown);
    c.addEventListener('pointermove', this.onPointerMove);
    c.addEventListener('pointerup', this.onPointerUp);
    c.addEventListener('pointercancel', this.onPointerCancel);
    c.addEventListener('lostpointercapture', this.onLostCapture);
    // passive:false so preventDefault() can stop the page from scrolling; stopPropagation keeps the wheel
    // from reaching the canvas surface's zoom listener.
    c.addEventListener('wheel', this.onWheel, { passive: false });
    c.addEventListener('webglcontextlost', this.onContextLost, false);
    c.addEventListener('webglcontextrestored', this.onContextRestored, false);
  }

  private unbindListeners(): void {
    const c = this.canvas;
    c.removeEventListener('pointerdown', this.onPointerDown);
    c.removeEventListener('pointermove', this.onPointerMove);
    c.removeEventListener('pointerup', this.onPointerUp);
    c.removeEventListener('pointercancel', this.onPointerCancel);
    c.removeEventListener('lostpointercapture', this.onLostCapture);
    c.removeEventListener('wheel', this.onWheel);
    c.removeEventListener('webglcontextlost', this.onContextLost);
    c.removeEventListener('webglcontextrestored', this.onContextRestored);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelFrame();
    this.unbindListeners();
    const gl = this.gl;
    try {
      if (!gl.isContextLost()) {
        if (this.texture) gl.deleteTexture(this.texture);
        if (this.quad) gl.deleteBuffer(this.quad);
        if (this.program) gl.deleteProgram(this.program);
      }
    } catch {
      /* context may already be gone */
    }
    this.texture = null;
    this.quad = null;
    this.program = null;
    this.image = null;
    this.textureReady = false;
    this.dragging = false;
    this.pointerId = -1;
  }
}

export interface CvPanoramaViewerProps {
  url: string;
  className?: string;
  interactive?: boolean;
  initialYaw?: number;
  initialPitch?: number;
  initialFov?: number;
  ariaLabel?: string;
}

type Phase = 'loading' | 'ready' | 'error';

export function CvPanoramaViewer(props: CvPanoramaViewerProps) {
  const { url, className, interactive = true, initialYaw = 0, initialPitch = 0, initialFov = 75, ariaLabel } = props;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<PanoEngine | null>(null);
  const initialRef = useRef<InitialView>({ yaw: initialYaw, pitch: initialPitch, fov: initialFov });
  const [supported, setSupported] = useState(true);
  const [phase, setPhase] = useState<Phase>('loading');
  const [lost, setLost] = useState(false);

  // Engine lifecycle: GL context, shaders, quad, listeners, ResizeObserver. Initial view is read once on mount.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const engine = PanoEngine.create(canvas, initialRef.current, interactive, {
      onContextLost: () => setLost(true),
      onContextRestored: (ok) => {
        setLost(false);
        if (!ok) setSupported(false);
      },
    });
    if (!engine) {
      setSupported(false);
      return undefined;
    }
    engineRef.current = engine;

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => { engine.resize(); });
      ro.observe(canvas);
    }
    const onWindowResize = (): void => { engine.resize(); };
    window.addEventListener('resize', onWindowResize);
    engine.resize();

    return () => {
      window.removeEventListener('resize', onWindowResize);
      if (ro) ro.disconnect();
      engine.dispose();
      if (engineRef.current === engine) engineRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    engineRef.current?.setInteractive(interactive);
  }, [interactive]);

  // Texture lifecycle: every url change drops the old texture, shows the placeholder, then uploads the new image.
  useEffect(() => {
    const engine = engineRef.current;
    if (!supported || !engine) return undefined;
    setPhase('loading');
    engine.clearImage();
    if (!url) {
      setPhase('error');
      return undefined;
    }
    let cancelled = false;
    let settled = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    const settle = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      img.onload = null;
      img.onerror = null;
      if (cancelled || engineRef.current !== engine) return;
      if (!ok) {
        engine.clearImage();
        setPhase('error');
        return;
      }
      setPhase(engine.setImage(img) ? 'ready' : 'error');
    };
    img.onload = () => settle(true);
    img.onerror = () => settle(false);
    img.src = url;
    // Cached images can already be decoded by the time the handlers are attached.
    if (img.complete) {
      if (img.naturalWidth > 0) settle(true);
      else if (img.src !== '') settle(false);
    }
    return () => {
      cancelled = true;
      img.onload = null;
      img.onerror = null;
    };
  }, [url, supported]);

  const label = ariaLabel || '360° 全景预览';
  const rootClass = ['cv-panorama', interactive ? '' : 'is-static', className || ''].filter(Boolean).join(' ');
  const state = !supported ? 'fallback' : lost ? 'lost' : phase;

  return (
    <div className={rootClass} data-panorama={supported ? 'webgl' : 'fallback'} data-panorama-state={state} data-interactive={interactive ? 'true' : 'false'}>
      <canvas
        ref={canvasRef}
        className="cv-panorama-canvas"
        hidden={!supported}
        role="img"
        aria-label={label}
      />
      {!supported && (
        <>
          {url ? (
            <img
              className="cv-panorama-fallback"
              src={url}
              alt={label}
              draggable={false}
              onDragStart={(e) => e.preventDefault()}
            />
          ) : null}
          <div className="cv-panorama-note">当前环境不支持 WebGL 全景预览</div>
        </>
      )}
      {supported && phase === 'error' && (
        <div className="cv-panorama-err" role="alert">全景图加载失败</div>
      )}
      {supported && phase !== 'error' && lost && (
        <div className="cv-panorama-loading is-lost" role="status">
          <span className="cv-panorama-spinner" aria-hidden="true" />
          <span>全景视图恢复中…</span>
        </div>
      )}
      {supported && phase === 'loading' && !lost && (
        <div className="cv-panorama-loading" role="status">
          <span className="cv-panorama-spinner" aria-hidden="true" />
          <span>全景加载中</span>
        </div>
      )}
    </div>
  );
}

export default CvPanoramaViewer;
