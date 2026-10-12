import * as THREE from 'three';
import {
  BlendFunction,
  BloomEffect,
  BrightnessContrastEffect,
  EffectComposer,
  EffectPass,
  HueSaturationEffect,
  NoiseEffect,
  RenderPass,
  SMAAEffect,
  ToneMappingEffect,
  ToneMappingMode,
  VignetteEffect,
} from 'postprocessing';
import { postLevel } from '../core/settings';
import { GroundAOEffect } from './ao';

// Post stack (pmndrs postprocessing: effects merge into few fullscreen passes,
// which matters on a fillrate-bound iGPU). MSAA is off; SMAA replaces it.
// The grading wow-loop (stream 4) owns the final look: tune the exported
// effects/dials, keep the pass structure.
//
// TONE CURVE — the composer renders into a HalfFloat target, and three disables
// renderer.toneMapping for any target that is not the canvas. Without an
// explicit operator here the frame went to screen as raw linear radiance with
// no toe and no shoulder, which put every capture inside about 2.5 stops
// (measured ground p1..p99 = 0.201..0.515, against 0.006..0.799 on the PUBG
// reference). ACES runs FIRST of the display-referred effects, after bloom
// (which has to see the real HDR values) and before hue/contrast/vignette so
// the grade operates on display-referred pixels. renderer.toneMappingExposure
// is 0.6, which cancels the `exposure / 0.6` term inside three's ACES fit, so
// the operator runs at unity and the scene is authored against it directly.

export class PostPipeline {
  readonly composer: EffectComposer;
  readonly bloom: BloomEffect;
  readonly toneMapping: ToneMappingEffect;
  readonly vignette: VignetteEffect;
  readonly hueSat: HueSaturationEffect;
  readonly contrast: BrightnessContrastEffect;
  readonly grain: NoiseEffect;
  /** Screen-space contact occlusion; null on the lite/min stacks or ?noao. */
  ao: GroundAOEffect | null = null;
  /**
   * Work that renders into its own targets and belongs to this frame's GPU
   * cost (the sky-cache band refresh). Runs at the head of render(), so the
   * bench's and the profiler's timer around render() include it.
   */
  readonly preRender: Array<() => void> = [];

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera) {
    this.composer = new EffectComposer(renderer, {
      frameBufferType: THREE.HalfFloatType,
      multisampling: 0,
    });
    this.composer.addPass(new RenderPass(scene, camera));

    // PERF: every effect here is a full-screen pass over every pixel, which is
    // exactly what this GPU is short of. `lite` keeps the tone curve (the whole
    // scene is authored against it, so it is not optional) plus a cheap AA and
    // the grade, and drops bloom — whose mipmap blur chain is the single most
    // expensive effect in the stack. `min` keeps the tone curve alone.
    if (postLevel !== 'full') {
      this.bloom = new BloomEffect({ intensity: 0, luminanceThreshold: 4, mipmapBlur: false });
      this.toneMapping = new ToneMappingEffect({ mode: ToneMappingMode.ACES_FILMIC });
      this.vignette = new VignetteEffect({ darkness: 0.34, offset: 0.3 });
      this.hueSat = new HueSaturationEffect({ saturation: 0.06 });
      this.contrast = new BrightnessContrastEffect({ brightness: 0.0, contrast: 0.05 });
      this.grain = new NoiseEffect({ blendFunction: BlendFunction.OVERLAY, premultiply: true });
      this.grain.blendMode.opacity.value = 0.0;
      const effects =
        postLevel === 'lite'
          ? [this.toneMapping, this.hueSat, this.contrast, this.vignette]
          : [this.toneMapping];
      this.composer.addPass(new EffectPass(camera, ...effects));
      return;
    }

    // CONTACT OCCLUSION first, on the linear HDR frame, before anything
    // display-referred. `?off=ao` (the ablation set tools/profile.mjs drives)
    // or `?noao=1` drops it for an A/B capture. Only the `full` stack carries
    // it: it is three half-res passes plus a full-screen composite and the
    // composer's per-frame depth blit, which the medium/low presets cannot
    // afford on this GPU.
    const q = new URLSearchParams(location.search);
    const off = new Set((q.get('off') ?? '').split(',').filter(Boolean));
    if (!q.has('noao') && !off.has('ao') && (camera as THREE.PerspectiveCamera).isPerspectiveCamera) {
      this.ao = new GroundAOEffect(camera as THREE.PerspectiveCamera);
      this.composer.addPass(new EffectPass(camera, this.ao));
    }

    const smaa = new SMAAEffect();

    // HDR frame: the analytic sky's sun lobe exceeds 1.0 by design, so the
    // threshold sits above it or the whole sun side of the sky blooms out.
    this.bloom = new BloomEffect({
      intensity: 0.3,
      luminanceThreshold: 1.12,
      luminanceSmoothing: 0.18,
      mipmapBlur: true,
    });
    this.toneMapping = new ToneMappingEffect({ mode: ToneMappingMode.ACES_FILMIC });
    this.vignette = new VignetteEffect({ darkness: 0.42, offset: 0.28 });
    // PUBG grade: ACES already desaturates the highlights, so the saturation
    // trim comes back to zero and a small positive lift replaces it.
    this.hueSat = new HueSaturationEffect({ saturation: 0.06 });
    this.contrast = new BrightnessContrastEffect({ brightness: 0.0, contrast: 0.05 });
    this.grain = new NoiseEffect({ blendFunction: BlendFunction.OVERLAY, premultiply: true });
    this.grain.blendMode.opacity.value = 0.05;

    this.composer.addPass(new EffectPass(camera, smaa));
    this.composer.addPass(
      new EffectPass(
        camera,
        this.bloom,
        this.toneMapping,
        this.hueSat,
        this.contrast,
        this.vignette,
        this.grain
      )
    );
  }

  setSize(w: number, h: number): void {
    this.composer.setSize(w, h);
  }

  render(dt: number): void {
    for (const fn of this.preRender) fn();
    this.composer.render(dt);
  }

  dispose(): void {
    this.composer.dispose();
  }
}
