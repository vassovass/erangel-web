import * as THREE from 'three';
import type { Engine, System } from '../core/engine';
import type { Heightfield } from '../gen/terraingen';

// Scripted 30s benchmark flythrough: a wide orbit over the map plus a low
// sweep near the deck, which is the worst case (grass + terrain overdraw).
// Writes window.__BENCH_RESULT__ JSON for tools/capture.mjs --bench.
//
// REAL PER-FRAME COUNTERS. The post stack calls renderer.render() once per pass
// and three resets renderer.info on every call by default, so a plain read after
// the frame reported the LAST fullscreen pass: drawCalls 1, triangles 2, which
// is what every bench on record says. The bench now owns the counter: autoReset
// is frozen for the whole run and the counter is read and reset exactly once
// per frame, here, so drawCalls/triangles are the whole frame (shadow pass and
// post passes included). GPU time comes from EXT_disjoint_timer_query_webgl2
// around the frame's render call (null where the extension is missing).

const WARMUP_S = 3;
const MEASURE_S = 27;

interface GpuTimer {
  ext: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number };
  gl: WebGL2RenderingContext;
  pending: WebGLQuery[];
  samples: number[];
}

export class BenchFly implements System {
  private t = 0;
  private measuring = false;
  private done = false;
  private drawCallsMax = 0;
  private trianglesMax = 0;
  private callSamples: number[] = [];
  private triSamples: number[] = [];
  private gpu: GpuTimer | null = null;

  constructor(private engine: Engine, private hf: Heightfield) {
    const renderer = engine.renderer;
    renderer.info.autoReset = false;
    renderer.info.reset();
    this.installGpuTimer();
  }

  /** Wraps the frame's render call in a TIME_ELAPSED query (non-blocking reads). */
  private installGpuTimer(): void {
    const renderer = this.engine.renderer;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2') as GpuTimer['ext'] | null;
    if (!ext) return;
    const timer: GpuTimer = { ext, gl, pending: [], samples: [] };
    this.gpu = timer;
    const wrap = (render: (dt: number) => void) => (dt: number) => {
      let q: WebGLQuery | null = null;
      if (timer.pending.length < 4) {
        q = gl.createQuery();
        if (q) gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
      }
      render(dt);
      if (q) {
        gl.endQuery(ext.TIME_ELAPSED_EXT);
        timer.pending.push(q);
      }
      for (let i = timer.pending.length - 1; i >= 0; i--) {
        const qq = timer.pending[i];
        if (!gl.getQueryParameter(qq, gl.QUERY_RESULT_AVAILABLE)) continue;
        const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
        const ns = gl.getQueryParameter(qq, gl.QUERY_RESULT) as number;
        if (!disjoint && this.measuring) timer.samples.push(ns / 1e6);
        gl.deleteQuery(qq);
        timer.pending.splice(i, 1);
      }
    };
    const pipe = this.engine.pipeline;
    if (pipe) {
      const inner = pipe.render.bind(pipe);
      pipe.render = wrap(inner);
    } else {
      const r = renderer.render.bind(renderer);
      let busy = false;
      const framed = wrap(() => r(this.engine.scene, this.engine.camera));
      renderer.render = (s: THREE.Object3D, c: THREE.Camera) => {
        if (busy || s !== this.engine.scene) return r(s, c);
        busy = true;
        try {
          framed(0);
        } finally {
          busy = false;
        }
      };
    }
  }

  update(dt: number): void {
    if (this.done) return;
    // The counter now holds exactly the PREVIOUS frame's draws (update runs
    // before the render): read it, then start the next frame from zero.
    const info = this.engine.renderer.info.render;
    if (this.measuring) {
      if (info.calls > this.drawCallsMax) this.drawCallsMax = info.calls;
      if (info.triangles > this.trianglesMax) this.trianglesMax = info.triangles;
      this.callSamples.push(info.calls);
      this.triSamples.push(info.triangles);
    }
    this.engine.renderer.info.reset();

    this.t += dt;

    const total = WARMUP_S + MEASURE_S;
    const phase = Math.min(this.t / total, 1);
    const cam = this.engine.camera;

    // First 60%: orbit at altitude. Last 40%: low pass along the coastal road.
    if (phase < 0.6) {
      const a = (phase / 0.6) * Math.PI * 1.6 - Math.PI * 0.3;
      const r = 380 - phase * 180;
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      const y = this.hf.height(x, z) + 40 - phase * 20;
      cam.position.set(x, y, z);
      cam.lookAt(Math.cos(a + 0.5) * r * 0.4, 10, Math.sin(a + 0.5) * r * 0.4);
    } else {
      const t2 = (phase - 0.6) / 0.4;
      const x = -400 + t2 * 700;
      const z = 140 - t2 * 40;
      const y = this.hf.height(x, z) + 2.0;
      cam.position.set(x, y, z);
      cam.lookAt(x + 80, this.hf.height(x + 80, z - 5) + 3, z - 5);
    }

    if (!this.measuring && this.t >= WARMUP_S) {
      this.measuring = true;
      this.engine.resetStats();
    }

    if (this.t >= total) {
      this.done = true;
      // Every frame since resetStats() at the end of warm-up (see Engine.stats).
      const stats = this.engine.stats();
      const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
      const median = (a: number[]): number | null => {
        if (a.length === 0) return null;
        const s = [...a].sort((x, y) => x - y);
        return s[s.length >> 1];
      };
      const p95 = (a: number[]): number | null => {
        if (a.length === 0) return null;
        const s = [...a].sort((x, y) => x - y);
        return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
      };
      const r1 = (v: number | null) => (v == null ? null : Math.round(v * 10) / 10);
      const gpuSamples = this.gpu?.samples ?? [];
      window.__BENCH_RESULT__ = JSON.stringify({
        avgFps: Math.round(stats.avgFps * 10) / 10,
        p1Low: Math.round(stats.p1Low * 10) / 10,
        frames: stats.frames,
        maxFrameMs: Math.round(stats.maxFrameMs * 10) / 10,
        framesOver41ms: stats.over41ms,
        // Whole-frame counters (shadow + main + post passes), see the header.
        drawCalls: this.drawCallsMax,
        drawCallsMedian: median(this.callSamples),
        triangles: this.trianglesMax,
        trianglesMedian: median(this.triSamples),
        gpuMsMedian: r1(median(gpuSamples)),
        gpuMsP95: r1(p95(gpuSamples)),
        gpuSamples: gpuSamples.length,
        jsHeapMB: mem ? Math.round(mem.usedJSHeapSize / 1048576) : null,
        pixelRatio: this.engine.renderer.getPixelRatio(),
        renderer: this.rendererString(),
      });
    }
  }

  private rendererString(): string {
    const gl = this.engine.renderer.getContext();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : 'unknown';
  }
}
