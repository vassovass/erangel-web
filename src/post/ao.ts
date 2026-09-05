import * as THREE from 'three';
import { Effect, EffectAttribute, ShaderPass } from 'postprocessing';
import { VM_DEPTH_RANGE_MAX } from '../weapons/viewmodel';

// SCREEN-SPACE CONTACT OCCLUSION, depth-only.
//
// The final gauntlet's three critics named the same single root cause for
// "not AAA": nothing in the frame is occluded where it meets the world. Walls
// terminate on a razor line across lit grass, logs hover, canopies hang off
// their trunks. A cast shadow cannot fix that: it is the light that reaches
// a crease from the SKY that has to fall off, and that is ambient occlusion.
//
// Design, and why not the library's SSAOEffect: pmndrs' SSAO wants a normal
// buffer, which is a second full scene render through an override material.
// On this GPU the scene is ~1M alpha-tested blades; the geometry pass is the
// cost, so a second one is off the table. This reconstructs view-space
// position and normal from the depth buffer the composer already owns:
//
//   1. AO pass at HALF resolution: 16-tap normal-oriented hemisphere kernel
//      (Crytek/Chapman style) with a range check, per-pixel rotation from
//      interleaved gradient noise, radius in WORLD metres so a crease under a
//      barn and a crease under a log are the same physical size.
//   2. Two separable depth-aware blur passes at half res (noise -> smooth
//      pools that stop at silhouettes).
//   3. Composite at full res with a depth-aware 4-tap upsample, faded with
//      distance (vista frames stay clean and pay nothing), damped on bright
//      sunlit pixels (occlusion is an indirect-light phenomenon; the sun still
//      reaches a lit crease) and skipped inside the viewmodel's depth band.
//
// Cost note: declaring EffectAttribute.DEPTH is what makes the composer attach
// a depth texture to its buffers and blit the depth every frame; nothing in
// the stack asked for depth before this effect, so that blit is part of the
// AO's price on the `full` stack.
//
// The viewmodel draws with gl.depthRange squeezed into [0, VM_DEPTH_RANGE_MAX]
// (see viewmodel.ts), so its pixels read back as ~8 cm from the lens. Every
// depth read in here treats that band as "not scene": the centre pixel is
// passed through, a neighbour in the band is mirrored from the other side so
// the normal stays on the ground, and a kernel tap in the band is skipped.

const KERNEL = 16;
/** Occlusion radius, metres. */
const RADIUS = 0.85;
/** Occlusion strength inside the AO pass. */
const INTENSITY = 1.45;
/** Final blend strength; the composite clamps the result at zero. */
const STRENGTH = 1.1;
/** Beyond this many metres the effect fades to nothing. */
const MAX_DISTANCE = 140;
/** Internal resolution scale (0.5 = half-res AO). */
const RESOLUTION_SCALE = 0.5;
/** Depth-similarity falloff for the blur and the upsample (per metre). */
const DEPTH_K = 1.2;
/**
 * Window depth at or below which a pixel is the viewmodel. A hair above the
 * band so a rig pixel on the band's edge is never mistaken for the world.
 */
const RIG_DEPTH = VM_DEPTH_RANGE_MAX * 1.05;

function buildKernel(): THREE.Vector3[] {
  // Deterministic: a fixed kernel keeps captures byte-comparable.
  let s = 0x9e3779b9;
  const rnd = () => {
    s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x1b873593) >>> 0;
    return (s >>> 8) / 16777216;
  };
  const out: THREE.Vector3[] = [];
  for (let i = 0; i < KERNEL; i++) {
    const v = new THREE.Vector3(rnd() * 2 - 1, rnd() * 2 - 1, rnd());
    v.normalize();
    // Front-load samples toward the origin: contact creases live in the first
    // few decimetres, the outer band only softens the pool.
    const t = (i + 1) / KERNEL;
    v.multiplyScalar(0.1 + 0.9 * t * t);
    out.push(v);
  }
  return out;
}

const FULLSCREEN_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 1.0, 1.0);
}`;

const AO_FRAG = /* glsl */ `
precision highp float;
#define KERNEL ${KERNEL}
uniform sampler2D depthBuffer;
uniform mat4 uProj;
uniform mat4 uInvProj;
uniform float uNear;
uniform float uFar;
uniform float uRadius;
uniform float uBias;
uniform float uIntensity;
uniform float uMaxDist;
uniform float uMinDist;
uniform float uRigDepth;
uniform vec2 uResolution;
uniform vec3 uKernel[KERNEL];
varying vec2 vUv;

float rawDepth(vec2 uv) { return texture2D(depthBuffer, uv).r; }
float linZ(float d) {
  float z = d * 2.0 - 1.0;
  return 2.0 * uNear * uFar / (uFar + uNear - z * (uFar - uNear));
}
vec3 viewPos(vec2 uv, float d) {
  vec4 c = vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  vec4 v = uInvProj * c;
  return v.xyz / v.w;
}
// A neighbour that is the weapon (or off the edge of the buffer) is mirrored
// from the opposite side: the normal stays on the world surface and the
// silhouette test below sees no step.
float sideDepth(vec2 uv, float fallback) {
  float d = rawDepth(uv);
  return d <= uRigDepth ? fallback : d;
}

void main() {
  float d = rawDepth(vUv);
  float zc = linZ(d);
  if (d >= 0.99999 || d <= uRigDepth || zc > uMaxDist || zc < uMinDist) {
    gl_FragColor = vec4(1.0, min(zc, uFar) / uFar, 0.0, 1.0);
    return;
  }
  vec3 P = viewPos(vUv, d);
  vec2 tx = vec2(1.0 / uResolution.x, 0.0);
  vec2 ty = vec2(0.0, 1.0 / uResolution.y);
  float dR = sideDepth(vUv + tx, rawDepth(vUv - tx));
  float dL = sideDepth(vUv - tx, dR);
  float dU = sideDepth(vUv + ty, rawDepth(vUv - ty));
  float dD = sideDepth(vUv - ty, dU);
  vec3 Pr = viewPos(vUv + tx, dR);
  vec3 Pl = viewPos(vUv - tx, dL);
  vec3 Pu = viewPos(vUv + ty, dU);
  vec3 Pd = viewPos(vUv - ty, dD);
  float dxr = abs(Pr.z - P.z), dxl = abs(P.z - Pl.z);
  float dyu = abs(Pu.z - P.z), dyd = abs(P.z - Pd.z);
  // Smaller-difference neighbour on each axis: keeps the normal on the
  // surface at silhouettes instead of bridging the depth gap.
  vec3 dx = (dxr < dxl) ? Pr - P : P - Pl;
  vec3 dy = (dyu < dyd) ? Pu - P : P - Pd;
  vec3 N = normalize(cross(dx, dy));
  if (dot(N, -P) < 0.0) N = -N;
  // FOLIAGE MASK, part one. A blade of grass is a depth discontinuity on both
  // sides of nearly every pixel; a wall meeting the ground is a smooth depth
  // field with one crease. The ratio of the larger to the smaller neighbour
  // step is distance-independent: ~1 on a surface, huge across a silhouette.
  // Gated on the absolute step so a near-flat surface (both steps tiny, the
  // ratio a quotient of noise) and a lone silhouette line (one axis only,
  // diluted below by the blur) do not fire it; only clutter does.
  float eps = 0.004 * zc;
  float edgeX = max(dxr, dxl) / (min(dxr, dxl) + eps);
  float edgeY = max(dyu, dyd) / (min(dyu, dyd) + eps);
  float foliage = 0.5 * (step(4.0, edgeX) * step(0.06, max(dxr, dxl)) + step(4.0, edgeY) * step(0.06, max(dyu, dyd)));

  // Interleaved gradient noise: one rotation per pixel, blurred out below.
  float ang = 6.2831853 * fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  vec3 rnd = vec3(cos(ang), sin(ang), 0.0);
  vec3 T = rnd - N * dot(rnd, N);
  T = dot(T, T) > 1e-6 ? normalize(T) : normalize(cross(N, vec3(0.0, 0.0, 1.0)));
  vec3 B = cross(N, T);
  mat3 TBN = mat3(T, B, N);

  float occ = 0.0;
  float farOcc = 0.0;
  for (int i = 0; i < KERNEL; i++) {
    vec3 S = P + TBN * uKernel[i] * uRadius;
    vec4 c = uProj * vec4(S, 1.0);
    if (c.w <= 0.0) continue;
    vec2 suv = c.xy / c.w * 0.5 + 0.5;
    if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) continue;
    float sd = rawDepth(suv);
    if (sd <= uRigDepth) continue;
    // Only the depth of the scene point matters, and it is linZ by
    // construction: no inverse projection per tap.
    float spz = -linZ(sd);
    float gap = abs(P.z - spz);
    // Range check: geometry far outside the radius (a wall behind a blade)
    // must not occlude, or every silhouette grows a dark halo.
    float range = smoothstep(0.0, 1.0, uRadius / max(gap, 1e-4));
    bool front = spz >= S.z + uBias;
    occ += front ? range : 0.0;
    // Occluders well outside the radius but in FRONT are the signature of a
    // sward: blades standing between the lens and the ground behind them.
    farOcc += (front && gap > uRadius * 1.6) ? 1.0 : 0.0;
  }
  occ /= float(KERNEL);
  foliage = max(foliage, farOcc / float(KERNEL) * 2.5);
  float ao = clamp(1.0 - occ * uIntensity, 0.0, 1.0);
  gl_FragColor = vec4(ao, zc / uFar, clamp(foliage, 0.0, 1.0), 1.0);
}`;

const BLUR_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tex;
uniform vec2 uDir;
uniform float uFar;
uniform float uDepthK;
varying vec2 vUv;
void main() {
  vec3 c = texture2D(tex, vUv).rgb;
  float z = c.g;
  float sum = c.r;
  float fol = c.b;
  float w = 1.0;
  for (int i = 1; i <= 4; i++) {
    for (int s = -1; s <= 1; s += 2) {
      vec3 t = texture2D(tex, vUv + uDir * float(i * s)).rgb;
      // Depth-aware: a tap across a silhouette edge is nearly weightless.
      float wt = (1.0 - float(i) * 0.18) / (1.0 + abs(t.g - z) * uFar * uDepthK);
      sum += t.r * wt;
      fol += t.b * wt;
      w += wt;
    }
  }
  gl_FragColor = vec4(sum / w, z, fol / w, 1.0);
}`;

const COMPOSITE_FRAG = /* glsl */ `
uniform sampler2D aoBuffer;
uniform vec2 uAoTexel;
uniform float uWorldFar;
uniform float uStrength;
uniform float uMaxDist;
uniform float uMinDist;
uniform float uDepthK;
uniform float uLumDamp;
uniform vec2 uLumRange;
uniform float uFoliageDamp;

void mainImage(const in vec4 inputColor, const in vec2 uv, const in float depth, out vec4 outputColor) {
  float z = -getViewZ(depth);
  if (depth >= 0.99999 || z > uMaxDist || z < uMinDist) {
    outputColor = inputColor;
    return;
  }
  // Depth-aware bilinear upsample of the half-res AO.
  vec2 st = uv / uAoTexel - 0.5;
  vec2 f = fract(st);
  vec2 base = (floor(st) + 0.5) * uAoTexel;
  float wsum = 0.0;
  float ao = 0.0;
  float fol = 0.0;
  for (int j = 0; j < 2; j++) {
    for (int i = 0; i < 2; i++) {
      vec2 o = vec2(float(i), float(j));
      vec3 s = texture2D(aoBuffer, base + o * uAoTexel).rgb;
      float sz = s.g * uWorldFar;
      float w = ((i == 0) ? (1.0 - f.x) : f.x) * ((j == 0) ? (1.0 - f.y) : f.y);
      w *= 1.0 / (1.0 + abs(sz - z) * uDepthK);
      ao += s.r * w;
      fol += s.b * w;
      wsum += w;
    }
  }
  ao = wsum > 1e-4 ? ao / wsum : 1.0;
  fol = wsum > 1e-4 ? fol / wsum : 0.0;
  float fade = 1.0 - smoothstep(uMaxDist * 0.55, uMaxDist, z);
  float lum = dot(inputColor.rgb, vec3(0.2126, 0.7152, 0.0722));
  float k = uStrength * fade * (1.0 - uLumDamp * smoothstep(uLumRange.x, uLumRange.y, lum));
  // The sward shades itself in its own shader (vegLight's ao and the sward
  // interior ambient); stacking screen-space occlusion on top of it took the
  // near field down by ~40%. Where the mask says foliage, mostly stand down.
  k *= 1.0 - uFoliageDamp * smoothstep(0.10, 0.45, fol);
  // uStrength above 1 deepens a mid-tone crease; the clamp keeps a fully
  // occluded pixel at black instead of extrapolating into negative radiance.
  float shade = max(0.0, mix(1.0, ao, k));
  outputColor = vec4(inputColor.rgb * shade, inputColor.a);
}`;

export class GroundAOEffect extends Effect {
  private readonly aoMat: THREE.ShaderMaterial;
  private readonly blurMat: THREE.ShaderMaterial;
  private readonly aoPass: ShaderPass;
  private readonly blurPass: ShaderPass;
  private readonly rtA: THREE.WebGLRenderTarget;
  private readonly rtB: THREE.WebGLRenderTarget;

  constructor(private readonly camera: THREE.PerspectiveCamera) {
    // World distance the rig band reads back as, plus headroom: window depth
    // VM_DEPTH_RANGE_MAX maps to near / (1 - VM_DEPTH_RANGE_MAX) metres.
    const minDistance = (camera.near / (1 - VM_DEPTH_RANGE_MAX)) * 1.6;
    super('GroundAOEffect', COMPOSITE_FRAG, {
      attributes: EffectAttribute.DEPTH,
      uniforms: new Map<string, THREE.Uniform>([
        ['aoBuffer', new THREE.Uniform(null)],
        ['uAoTexel', new THREE.Uniform(new THREE.Vector2(1 / 960, 1 / 540))],
        ['uWorldFar', new THREE.Uniform(camera.far)],
        ['uStrength', new THREE.Uniform(STRENGTH)],
        ['uMaxDist', new THREE.Uniform(MAX_DISTANCE)],
        ['uMinDist', new THREE.Uniform(minDistance)],
        ['uDepthK', new THREE.Uniform(DEPTH_K)],
        // Sunlit pixels keep ~70% of the crease; scene-linear radiance,
        // authored against the ACES mapper (lit dry grass ~1.2-2.0). 0.45
        // left the pool under a crate on lit grass too faint to read at 6 m.
        ['uLumDamp', new THREE.Uniform(0.3)],
        ['uLumRange', new THREE.Uniform(new THREE.Vector2(0.55, 1.9))],
        ['uFoliageDamp', new THREE.Uniform(0.8)],
      ]),
    });

    const targetOpts: THREE.RenderTargetOptions = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      // HalfFloat for the packed linear depth in G (the blur's depth weight
      // needs sub-metre resolution over a 1600 m far plane); R and B would be
      // happy at 8 bits but a mixed format is not an option.
      type: THREE.HalfFloatType,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    };
    this.rtA = new THREE.WebGLRenderTarget(960, 540, targetOpts);
    this.rtB = new THREE.WebGLRenderTarget(960, 540, targetOpts);
    this.rtA.texture.name = 'GroundAO.a';
    this.rtB.texture.name = 'GroundAO.b';

    this.aoMat = new THREE.ShaderMaterial({
      uniforms: {
        depthBuffer: { value: null },
        uProj: { value: new THREE.Matrix4() },
        uInvProj: { value: new THREE.Matrix4() },
        uNear: { value: camera.near },
        uFar: { value: camera.far },
        uRadius: { value: RADIUS },
        uBias: { value: 0.025 },
        uIntensity: { value: INTENSITY },
        uMaxDist: { value: MAX_DISTANCE },
        uMinDist: { value: minDistance },
        uRigDepth: { value: RIG_DEPTH },
        uResolution: { value: new THREE.Vector2(960, 540) },
        uKernel: { value: buildKernel() },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: AO_FRAG,
      depthWrite: false,
      depthTest: false,
      blending: THREE.NoBlending,
    });
    this.blurMat = new THREE.ShaderMaterial({
      uniforms: {
        tex: { value: null },
        uDir: { value: new THREE.Vector2() },
        uFar: { value: camera.far },
        uDepthK: { value: DEPTH_K },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: BLUR_FRAG,
      depthWrite: false,
      depthTest: false,
      blending: THREE.NoBlending,
    });
    this.aoPass = new ShaderPass(this.aoMat);
    this.blurPass = new ShaderPass(this.blurMat, 'tex');
  }

  override setDepthTexture(
    depthTexture: THREE.Texture,
    depthPacking: THREE.DepthPackingStrategies = THREE.BasicDepthPacking
  ): void {
    super.setDepthTexture(depthTexture, depthPacking);
    if (depthPacking !== THREE.BasicDepthPacking) {
      // AO_FRAG reads .r as an unpacked depth; the composer never supplies
      // anything else today, so this is a tripwire rather than a code path.
      console.warn('[GroundAOEffect] packed depth is not supported; occlusion will be wrong');
    }
    this.aoMat.uniforms.depthBuffer.value = depthTexture;
  }

  override setSize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width * RESOLUTION_SCALE));
    const h = Math.max(1, Math.round(height * RESOLUTION_SCALE));
    this.rtA.setSize(w, h);
    this.rtB.setSize(w, h);
    (this.aoMat.uniforms.uResolution.value as THREE.Vector2).set(w, h);
    (this.uniforms.get('uAoTexel')!.value as THREE.Vector2).set(1 / w, 1 / h);
  }

  override update(renderer: THREE.WebGLRenderer, _inputBuffer: THREE.WebGLRenderTarget, _dt?: number): void {
    const cam = this.camera;
    const u = this.aoMat.uniforms;
    (u.uProj.value as THREE.Matrix4).copy(cam.projectionMatrix);
    (u.uInvProj.value as THREE.Matrix4).copy(cam.projectionMatrixInverse);
    u.uNear.value = cam.near;
    u.uFar.value = cam.far;
    this.blurMat.uniforms.uFar.value = cam.far;
    this.uniforms.get('uWorldFar')!.value = cam.far;

    const w = this.rtA.width;
    const h = this.rtA.height;
    this.aoPass.render(renderer, null, this.rtA);
    (this.blurMat.uniforms.uDir.value as THREE.Vector2).set(1 / w, 0);
    this.blurPass.render(renderer, this.rtA, this.rtB);
    (this.blurMat.uniforms.uDir.value as THREE.Vector2).set(0, 1 / h);
    this.blurPass.render(renderer, this.rtB, this.rtA);
    this.uniforms.get('aoBuffer')!.value = this.rtA.texture;
  }

  // Effect.dispose() already disposes every own-property render target,
  // material and pass, so there is nothing to add here.
}
