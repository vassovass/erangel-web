import * as THREE from 'three';

export interface System {
  /** Fixed-step simulation update at 60Hz. */
  fixedUpdate?(dt: number): void;
  /** Per-render-frame update (animations, camera smoothing). */
  update?(dt: number, alpha: number): void;
}

/** Fixed simulation step (s). Exported so mirrors of the accumulator (match.ts) stay in sync. */
export const FIXED_DT = 1 / 60;
/** Max fixed steps per render frame before the accumulator is dropped. */
export const MAX_STEPS = 5;

/**
 * Render/update loop with a fixed 60Hz simulation step decoupled from the
 * render rate, plus frame-time sampling for the bench harness.
 */
export interface RenderPipeline {
  render(dt: number): void;
  setSize(w: number, h: number): void;
}

export class Engine {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  /** Optional post pipeline; when set it replaces the direct renderer call. */
  pipeline: RenderPipeline | null = null;

  private systems: System[] = [];
  private accumulator = 0;
  private last = 0;
  private running = false;
  private frameTimes: number[] = [];
  private beforeRender: Array<(dt: number) => void> = [];

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    window.addEventListener('resize', () => this.onResize());
  }

  add(system: System): void {
    this.systems.push(system);
  }

  onBeforeRender(fn: (dt: number) => void): void {
    this.beforeRender.push(fn);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.last = performance.now();
    this.renderer.setAnimationLoop(() => this.tick());
  }

  stop(): void {
    this.running = false;
    this.renderer.setAnimationLoop(null);
  }

  private tick(): void {
    const now = performance.now();
    const raw = (now - this.last) / 1000;
    this.last = now;
    // Tab-switch hitch guard for the SIMULATION only. The bench statistics
    // record the raw interval: clamping them as well meant the bench's 1% low
    // could never read below 4.0 fps and avgFps over-read whenever a frame took
    // longer than 250 ms.
    const frame = raw > 0.25 ? 0.25 : raw;
    this.frameTimes.push(raw);
    // Bounded only as a leak guard (~20 min at 60 fps); a 30 s bench window
    // never reaches it, so stats() sees every frame since resetStats().
    if (this.frameTimes.length > 72000) this.frameTimes.splice(0, 36000);

    this.accumulator += frame;
    let steps = 0;
    while (this.accumulator >= FIXED_DT && steps < MAX_STEPS) {
      for (const s of this.systems) s.fixedUpdate?.(FIXED_DT);
      this.accumulator -= FIXED_DT;
      steps++;
    }
    if (steps === MAX_STEPS) this.accumulator = 0;

    const alpha = this.accumulator / FIXED_DT;
    for (const s of this.systems) s.update?.(frame, alpha);
    for (const fn of this.beforeRender) fn(frame);
    if (this.pipeline) this.pipeline.render(frame);
    else this.renderer.render(this.scene, this.camera);
  }

  /**
   * Frame-time stats over raw (unclamped) frame times. With no argument it
   * covers EVERY frame since resetStats(): the bench clock advances on the
   * clamped dt, so a "last N seconds of summed raw time" window would drop the
   * earliest measured frames whenever a hitch exceeded the clamp. Pass
   * `seconds` for a trailing window instead. maxFrameMs and over41ms (frames
   * slower than 24 fps) expose hitches the 1% low can average away.
   */
  stats(seconds?: number): { avgFps: number; p1Low: number; frames: number; maxFrameMs: number; over41ms: number } {
    let count = this.frameTimes.length;
    if (seconds !== undefined) {
      let total = 0;
      count = 0;
      for (let i = this.frameTimes.length - 1; i >= 0 && total < seconds; i--) {
        total += this.frameTimes[i];
        count++;
      }
    }
    const window_ = this.frameTimes.slice(this.frameTimes.length - count);
    if (window_.length === 0) return { avgFps: 0, p1Low: 0, frames: 0, maxFrameMs: 0, over41ms: 0 };
    const avg = window_.reduce((a, b) => a + b, 0) / window_.length;
    const sorted = [...window_].sort((a, b) => b - a); // worst first
    const p1Count = Math.max(1, Math.floor(sorted.length * 0.01));
    const p1Avg = sorted.slice(0, p1Count).reduce((a, b) => a + b, 0) / p1Count;
    let over = 0;
    for (const t of window_) if (t > 0.0417) over++;
    return { avgFps: 1 / avg, p1Low: 1 / p1Avg, frames: window_.length, maxFrameMs: sorted[0] * 1000, over41ms: over };
  }

  resetStats(): void {
    this.frameTimes.length = 0;
  }

  private onResize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.pipeline?.setSize(w, h);
  }
}
