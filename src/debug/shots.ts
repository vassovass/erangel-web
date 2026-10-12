import * as THREE from 'three';
import type { Heightfield } from '../gen/terraingen';

// Named camera poses for the capture harness. Positions are (x, heightAboveGround, z);
// the pose resolves against the heightfield at boot so terrain changes never
// bury a camera. The capture script waits for window.__SHOT_READY__.

export interface ShotPose {
  name: string;
  pos: [number, number, number];
  target: [number, number, number];
  fov?: number;
}

export const POSES: ShotPose[] = [
  // Phase 1 world poses
  { name: 'terrain-vista', pos: [-260, 38, -300], target: [180, 6, 320], fov: 66 },
  { name: 'fields-low', pos: [120, 1.8, 200], target: [-300, 30, -260], fov: 74 },
  { name: 'hill-ridge', pos: [-330, 24, -410], target: [200, 2, 300], fov: 70 },
  { name: 'road-level', pos: [-90, 1.7, 108], target: [200, 4, 115], fov: 74 },
  { name: 'coast-line', pos: [430, 12, 380], target: [-100, 2, 560], fov: 70 },
  { name: 'village-street', pos: [-20, 1.7, 82], target: [120, 3, 100], fov: 74 },
  { name: 'forest-edge', pos: [-150, 2.2, -60], target: [-320, 18, -260], fov: 74 },
  // Vegetation stream poses
  { name: 'meadow-close', pos: [220, 1.5, 260], target: [150, 4, 180], fov: 74 },
  { name: 'treeline', pos: [-120, 2.0, -140], target: [-240, 12, -240], fov: 66 },
  { name: 'grass-ground', pos: [160, 0.9, 300], target: [80, 2, 240], fov: 78 },
  // Buildings stream poses
  { name: 'village-yard', pos: [40, 1.7, 60], target: [-30, 3, 95], fov: 70 },
  { name: 'farm-compound', pos: [-50, 2.2, -100], target: [-75, 3, -122], fov: 70 },
  // The two-storey house at (12, 69) with its yard dressing (haystack, logs,
  // crates, barrels at x 2..14, z 78..84) on the left third of the frame. The
  // old eyepoint (18,78 -> -15,95) looked past every building in the village.
  // BACKLIT from the east yard: the sun sits front-left, so the house's east
  // face is in sky-filled shade toward the lens and the roof's shadow and the
  // crate stack's shadow fall TOWARD the camera across the grass. Every
  // earlier pose put the sun behind the camera, which hides every cast shadow
  // behind its own caster and is why three panels read "no shadows".
  { name: 'house-close', pos: [30, 1.7, 76], target: [14, 3.0, 71], fov: 62 },
  // Combat-visual stream poses (weapon-* poses spawn the viewmodel rig)
  { name: 'weapon-hip', pos: [0, 1.68, 95], target: [60, 4, 40], fov: 74 },
  { name: 'weapon-ads', pos: [0, 1.68, 95], target: [60, 4, 40], fov: 74 },
  // Down the village street looking WEST into the sun, so the squad (staged
  // by main.ts relative to this camera, 8-32 m out, line-of-sight checked)
  // throws its body shadows toward the lens instead of behind itself. The
  // old eyepoint (30,120) stood ten metres from the barn's blank wall.
  { name: 'bots-mid', pos: [72, 1.8, 98], target: [-8, 2.5, 84], fov: 66 },
];

declare global {
  interface Window {
    __SHOT_READY__?: boolean;
    __BENCH_RESULT__?: string;
    /**
     * Per-frame draw calls and triangles for the current pose, averaged over a
     * few frames INCLUDING the post passes (resolves asynchronously).
     */
    __INFO__?: () => Promise<FrameInfo>;
    /**
     * Average renderer.info over `n` frames (default 20). Works in shot and
     * game modes; NOT while a BenchFly is measuring (BenchFly resets
     * renderer.info every frame, so the average reads ~calls/n and the closing
     * reset pushes a bogus 0 sample into the bench). It reads the renderer the
     * sky bake parks on __RS__. Resolves null when no renderer is parked yet.
     */
    __FRAMEINFO__?: (n?: number) => Promise<FrameInfo | null>;
    /** Re-pose without a reload (shot mode); returns false for an unknown pose. */
    __APPLY_POSE__?: (name: string) => boolean;
    /** The post pipeline, for in-page A/B of an effect without a reboot. */
    __PIPE__?: unknown;
    /** Ground contact-skirt coverage (world/bld-shadow.ts). */
    __DECALS__?: { casters: number; drawn: number; vertices: number };
  }
}

export function findPose(name: string): ShotPose | undefined {
  return POSES.find((p) => p.name === name);
}

export function applyPose(camera: THREE.PerspectiveCamera, hf: Heightfield, pose: ShotPose): void {
  const [px, py, pz] = pose.pos;
  const [tx, ty, tz] = pose.target;
  camera.position.set(px, hf.height(px, pz) + py, pz);
  camera.lookAt(tx, hf.height(tx, tz) + ty, tz);
  if (pose.fov) {
    camera.fov = pose.fov;
    camera.updateProjectionMatrix();
  }
}

export interface FrameInfo {
  calls: number;
  triangles: number;
  frames: number;
}

/**
 * Real per-frame renderer cost. With the post composer on, renderer.info is
 * reset by every internal render, so a plain read after the frame reports only
 * the LAST full-screen pass (calls: 1). Freeze autoReset, count `n` frames,
 * divide, restore. No per-frame cost: it runs only when called.
 */
export function measureFrameInfo(renderer: THREE.WebGLRenderer, n = 20): Promise<FrameInfo> {
  const frames = Math.max(1, Math.floor(n));
  return new Promise((resolve) => {
    const info = renderer.info;
    const prev = info.autoReset;
    let f = -1;
    const tick = () => {
      f++;
      // Start counting at a frame boundary, not mid-frame.
      if (f === 0) {
        info.autoReset = false;
        info.reset();
        requestAnimationFrame(tick);
        return;
      }
      if (f >= frames) {
        const out = {
          calls: Math.round(info.render.calls / frames),
          triangles: Math.round(info.render.triangles / frames),
          frames,
        };
        info.autoReset = prev;
        info.reset();
        resolve(out);
      } else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

// Installed at import so the bench, the game and the shots all share one
// measurement. sky.ts parks { renderer, scene } on window.__RS__ during the
// environment bake in every mode.
if (typeof window !== 'undefined') {
  window.__FRAMEINFO__ = (n = 20) => {
    const rs = (window as unknown as { __RS__?: { renderer?: THREE.WebGLRenderer } }).__RS__;
    return rs?.renderer ? measureFrameInfo(rs.renderer, n) : Promise.resolve(null);
  };
}

/** Flags readiness after `frames` rendered frames (lets shadows/mips settle). */
export function signalReadyAfter(frames: number, renderer: THREE.WebGLRenderer): void {
  let count = 0;
  const tick = () => {
    count++;
    if (count >= frames) {
      window.__INFO__ = () => measureFrameInfo(renderer, 10);
      window.__SHOT_READY__ = true;
    } else {
      requestAnimationFrame(tick);
    }
  };
  requestAnimationFrame(tick);
}
