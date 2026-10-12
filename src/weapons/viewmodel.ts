import * as THREE from 'three';
import type { System } from '../core/engine';
import type { TextureFactory } from '../gen/texgen';
import type { PlayerController } from '../player/controller';
import type { Weapon } from './weapon';
import { gunMetalRecipe, gunWoodRecipe, gunGloveRecipe, gunSleeveRecipe, applyViewmodelSurface } from './materials';
import { buildAkm, BORE_Y, MUZZLE_Z } from './vm-akm';
import { buildHands } from './vm-hands';
import { bakeVertexAO } from './vm-ao';
import { vmLink } from './vm-link';

// Procedural AKM viewmodel. Geometry lives in vm-akm.ts / vm-hands.ts /
// vm-geometry.ts and merges into exactly four draw calls (metal, wood, glove,
// sleeve).
//
// POSE FRAME: the model is authored in sight-line space — the rear sight notch
// is the origin and y = 0 is the line of sight — so the ADS pose is literally
// (0, 0, -eyeRelief) and the front post lands dead centre of the rear notch on
// the screen centre with no fudge factors.
//
// ---------------------------------------------------------------------------
// THE VIEWMODEL OWNS ITS OWN PROJECTION AND ITS OWN DEPTH RANGE.
//
// Both of those used to be shared with the world camera, and both were doing
// visible damage:
//
//   * Projection. At the world's vfov 74 the near plane sits at 0.08, which is
//     a 16 cm ADS eye relief before the camera starts slicing the buttstock
//     open — four times a real cheek weld — and the sight picture that comes
//     out of that is a 10 px front post inside an unreadable notch. The wide
//     frustum also stretches the stock into a trapezoid, and a world FOV change
//     (ADS zoom) would rescale the weapon, which no shipped shooter does.
//     So the rig renders with its OWN perspective matrix: near 0.01, and a
//     fixed vfov that lerps 60 (hip) -> 45 (ADS) for the magnification step.
//     The swap is done per-frame around the rig's own draws (see `beginPass`),
//     which costs nothing and needs no second render pass — everything else in
//     the frame, post included, sees the untouched world projection.
//
//   * Depth. World foliage grows through the shooter's own weapon: grass right
//     at the camera is physically nearer than the handguard, so it composited
//     over the gun. The rig therefore draws inside a squeezed depth window,
//     gl.depthRange(0, VM_DEPTH_RANGE_MAX): its own depth lands in the first
//     2% of the buffer, so it wins the depth test against anything further
//     than ~8 cm from the lens and still self-occludes correctly, while the
//     world's depth stays intact behind it for the depth-reading post effects
//     (post/ao.ts). It used to clear the depth buffer instead, which blinded
//     those effects whenever a weapon was on screen.
//
//     OVERNIGHT (review wpn-6): the rig now draws FIRST, in the OPAQUE queue
//     (renderOrder -1e6). The depth band alone guarantees it wins against
//     anything beyond ~8 cm, so last-draw order bought nothing, while drawing
//     it last meant every world fragment under the gun and hands was fully
//     shaded and then overwritten. Drawn first, the band lets early-Z reject
//     them. Every flash layer depth-tests, so the brake and front sight still
//     cut real silhouettes into the flash.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// ADS IS A SIGHT PICTURE, AND THAT IS AN EYE-RELIEF PROBLEM, NOT A POSE PROBLEM.
//
// Cycle 2 seated the eye 0.12 m behind the rear notch. The AK's receiver runs
// 0.156 m BEHIND that notch, so at 0.12 m of relief the receiver passed clean
// through the camera: everything from z = 0.11 rearward sat inside 10 mm of the
// near plane and blew up to fill the frame. Measured, the weapon spanned 73% of
// frame width and its top edge started 41% down the screen, so the gun ate the
// lower 60% of an aiming view. No amount of re-posing fixes that; the eye has
// to move back.
//
// It is now 0.226 m, which is the number the ADS frame budget solves to. At vm
// vfov 45 one pixel is 7.67e-4 rad, so:
//
//   dust-cover top, 22 mm under the sight line at z = 0.006 -> 0.220 m away
//     -> 0.100 rad -> 130 px below centre -> y = 670 = 0.62 of frame height,
//   receiver half-width 18 mm at the frame edge -> the weapon converges from
//     ~35% of frame width at the bottom to a narrow strip at the sights,
//   and the whole rear sight cluster clears the receiver mass instead of
//     sitting on top of it.
//
// The vm ADS fov (45) is deliberately within a degree of the world camera's ADS
// fov (74 x 0.62 = 45.9 — see controller.ts), so in the aiming view the weapon
// and the world are at the SAME magnification and the sight covers the angular
// slice of target it physically should. The hip pair stays split (vm 60 vs
// world 74) for the usual reason: less perspective stretch on the near end of
// the gun.
// ---------------------------------------------------------------------------

const VM_FOV_HIP = 60;
const VM_FOV_ADS = 45;
const VM_NEAR = 0.01;
const VM_FAR = 24;
const VM_ADS_Z = -0.226;
/** World-camera fov multiplier while aiming; mirrors controller.ts. */
const WORLD_ADS_FOV_SCALE = 0.62;
/**
 * Upper bound of the window-depth band the rig draws into (see beginPass).
 * Shared with post/ao.ts, which treats anything at or below this depth as
 * the weapon and passes it through untouched.
 */
export const VM_DEPTH_RANGE_MAX = 0.02;
const RENDER_ORDER = -1e6;
const DEG = Math.PI / 180;

const ZERO = new THREE.Vector3(0, 0, 0);
const _q = new THREE.Quaternion();
const _mv = new THREE.Vector3();
const _sd = new THREE.Vector3();

export class Viewmodel implements System {
  readonly rig = new THREE.Group();      // attached to camera
  private weaponRoot = new THREE.Group();
  private muzzleAnchor = new THREE.Object3D();
  private hipPose = new THREE.Vector3(0.122, -0.096, -0.375);
  private adsPose = new THREE.Vector3(0, 0, VM_ADS_Z);
  // Roll increased to ~6.6 deg: the gun cants toward the camera so the mag
  // well, selector and ejection-port flank come into the hip frame instead of
  // presenting a flat top-down slab.
  private hipRot = new THREE.Vector3(0.018, 0.052, -0.115);
  private poseRot = new THREE.Vector3();
  private kick = 0;
  private reloadAnim = 0;
  private swayX = 0;
  private swayY = 0;
  private lastYaw = 0;
  private lastPitch = 0;
  private adsT = 0;
  private sprintT = 0;
  /** Review-harness aim override; null in normal play. */
  private adsOverride: boolean | null = null;

  private vmCam = new THREE.PerspectiveCamera(VM_FOV_HIP, 1, VM_NEAR, VM_FAR);
  private gl: WebGL2RenderingContext | WebGLRenderingContext | null = null;
  private savedProj = new THREE.Matrix4();
  private savedProjInv = new THREE.Matrix4();
  private swapped = false;
  /** World fov the review harness posed with, before any ADS narrowing. */
  private captureBaseFov = 0;
  /** Shared with all three rig materials — see VmSurfaceOpts.keyScale. */
  private keyScale: THREE.IUniform<number> = { value: 1 };
  /** Shared muzzle-flash light (view-space xyz, strength w) — see VmSurfaceOpts.flash. */
  private flash: THREE.IUniform<THREE.Vector4> = { value: new THREE.Vector4(0, 0, -0.5, 0) };
  /** Scene-sun visibility (body shadow) — see VmSurfaceOpts.sunVis. */
  private sunVis: THREE.IUniform<number> = { value: 1 };
  /** The scene's sun, found once on the first rig draw. */
  private sun: THREE.DirectionalLight | null = null;

  constructor(
    private camera: THREE.PerspectiveCamera,
    factory: TextureFactory,
    private player: PlayerController,
    private weapon: Weapon
  ) {
    // envMapIntensity stays under 1.5. A first-person weapon is seen almost
    // entirely at grazing incidence — down its own length — and at grazing
    // angles the specular term runs to f90 = 1 regardless of how dark the base
    // is, so a gun lit by a bright sky probe turns into white chrome. Roughness,
    // probe intensity and the roughness-aware horizon term are the brakes.
    const metal = factory.standard(gunMetalRecipe, { envMapIntensity: 0.62 });
    const wood = factory.standard(gunWoodRecipe, { envMapIntensity: 0.6 });
    const glove = factory.standard(gunGloveRecipe, { envMapIntensity: 0.4 });
    const sleeve = factory.standard(gunSleeveRecipe, { envMapIntensity: 0.3 });
    // Worn metal edges polish up; worn wood edges only dull the lacquer.
    // rigSpecular is cut hard across the board (metal 0.85 -> 0.22, wood
    // 0.30 -> 0.05, glove 0.12 -> 0.05). The rig's specular lobe was reaching
    // 170x on any bevel the edge-wear term polished, which is what drew a
    // constant-intensity white line down the whole length of barrel and
    // receiver — the stock 0.5 m from the muzzle as blown as the gas block.
    // Fired highlights belong to the muzzle light now.
    applyViewmodelSurface(metal, {
      key: 'metal',
      rimColor: 0x9ab6d4,
      rimStrength: 0.1,
      wearRough: 0.28,
      // Knee 0.22 -> 0.42, floor 0.46 -> 0.32: in ADS the dust cover is seen at
      // N.V ~0.1-0.2, which the old knee treated as fully lit, so the grazing
      // sky reflection rendered the receiver top as pale grey plastic (c1).
      grazeKnee: 0.42,
      // 0.32 -> 0.18 (review 1): the grazing sky reflection still read as
      // pale tan on the ADS dust cover.
      grazeFloor: 0.18,
      // 1 -> 0.62 with the dielectric re-author (wpn-1): the finish now keeps
      // its diffuse term, and at full rig strength the up-facing dust cover in
      // ADS rendered pale grey (c1 capture). The flash-ducked hip frame hid it.
      rigStrength: 0.62,
      rigSpecular: 0.22,
      keyScale: this.keyScale,
      flash: this.flash,
      sunVis: this.sunVis,
    });
    applyViewmodelSurface(wood, {
      key: 'wood',
      rimColor: 0xc0a888,
      rimStrength: 0.04,
      // Worn wood DULLS its lacquer; it does not polish up. The negative value
      // here was making rubbed edges glossier than the field.
      wearRough: 0.12,
      grazeKnee: 0.3,
      grazeFloor: 0.55,
      rigStrength: 0.58,
      rigSpecular: 0.05,
      keyScale: this.keyScale,
      flash: this.flash,
      sunVis: this.sunVis,
    });
    applyViewmodelSurface(glove, {
      key: 'glove',
      rimColor: 0x8fa6bf,
      rimStrength: 0.08,
      wearRough: 0.06,
      grazeKnee: 0.34,
      // 0.62 kept ~70% of the grazing env sheen and the glove rendered as one
      // uniform grey sheen (review wpn-1); 0.38 lets the knuckle panels and
      // the weave carry it instead.
      grazeFloor: 0.38,
      rigStrength: 0.62,
      // Dropped so the glove stops picking up the receiver's sheen and reads as
      // fabric next to it.
      rigSpecular: 0.05,
      keyScale: this.keyScale,
      flash: this.flash,
      sunVis: this.sunVis,
      sheen: 0.12,
      // Review 1: the camera-parented fill (1.5 x rig) and a 0.34 sky floor
      // filled every shade side, so the glove spanned 14 luma. Let it fall off.
      fillScale: 0.3,
      skyFloor: 0.12,
    });
    // Jacket sleeve: matte cloth, no rim, a cloth sheen instead.
    applyViewmodelSurface(sleeve, {
      key: 'sleeve',
      rimColor: 0x000000,
      rimStrength: 0,
      wearRough: 0,
      grazeKnee: 0.3,
      grazeFloor: 0.32,
      rigStrength: 0.5,
      rigSpecular: 0.02,
      keyScale: this.keyScale,
      flash: this.flash,
      sunVis: this.sunVis,
      sheen: 0.32,
      fillScale: 0.3,
      skyFloor: 0.12,
    });

    const parts = buildAkm();
    const hands = buildHands();
    // Cavity AO across the weapon AND the hands as one solid. This is the band
    // under the support hand's fingers, in the mag well, along the handguard
    // seam and under the front sight base — the thing that makes assembled
    // parts read as one welded object rather than as parts floating near each
    // other. Static merged geometry, so it is a one-off boot cost with no
    // runtime price at all.
    // The 3rd argument also bakes the camera-parented KEY's self-shadow
    // (vColor.a; rig space ~ view space in the hold poses), so the thumb
    // shadows the palm and the wood shadows the palm heel (review 1).
    bakeVertexAO([parts.metal, parts.wood, hands.glove, hands.sleeve], 0.5, new THREE.Vector3(-0.46, 0.7, 0.55));

    const g = this.weaponRoot;
    const meshes: THREE.Mesh[] = [];
    let order = RENDER_ORDER;
    for (const [geo, mat] of [
      [parts.metal, metal],
      [parts.wood, wood],
      [hands.glove, glove],
      [hands.sleeve, sleeve],
    ] as [THREE.BufferGeometry, THREE.MeshStandardMaterial][]) {
      // OPAQUE queue, first draws of the frame (renderOrder -1e6..): the
      // opaque sort is groupOrder -> renderOrder -> material -> z, so the four
      // rig draws are adjacent and beginPass/endPass bracket exactly them.
      mat.transparent = false;
      mat.depthWrite = true;
      mat.depthTest = true;
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.frustumCulled = false;
      mesh.renderOrder = order++;
      meshes.push(mesh);
      g.add(mesh);
    }

    // First rig draw of the frame opens the viewmodel pass, last one closes it.
    meshes[0].onBeforeRender = (renderer, scene) => this.beginPass(renderer, scene);
    meshes[meshes.length - 1].onAfterRender = () => this.endPass();

    this.muzzleAnchor.position.set(0, BORE_Y, MUZZLE_Z - 0.002);
    g.add(this.muzzleAnchor);

    this.rig.add(g);
    // Start settled in the pose the player is actually in (shot captures boot
    // straight into ADS and only run a few dozen frames).
    this.adsT = this.wantAds ? 1 : 0;
    g.position.copy(this.wantAds ? this.adsPose : this.hipPose);
    if (!this.wantAds) g.rotation.set(this.hipRot.x, this.hipRot.y, this.hipRot.z);
    this.syncCamera();
    camera.add(this.rig);
    this.hookReviewPoses();
  }

  /**
   * Review capture only. tools/capture.mjs boots the world ONCE and then
   * re-poses the camera in place for every later shot, so the ADS pose the
   * review is meant to judge was being rendered with whatever aim state the
   * FIRST shot happened to boot with. Wrapping the harness's own re-pose hook
   * keeps that honest — and bumps the epoch that expires held capture FX.
   */
  private hookReviewPoses(): void {
    const w = window as unknown as Record<string, unknown>;
    const prev = w.__APPLY_POSE__;
    if (typeof prev !== 'function') return;
    // The FIRST pose is applied by main.ts before this rig exists, so seed the
    // capture state from it too.
    this.adsOverride = this.player.ads;
    this.captureBaseFov = this.camera.fov;
    this.applyCaptureFov();
    w.__APPLY_POSE__ = (name: string): boolean => {
      const ok = (prev as (n: string) => boolean)(name);
      if (ok) {
        this.adsOverride = name === 'weapon-ads';
        this.adsT = this.adsOverride ? 1 : 0;
        // applyPose has just reset the world fov to the pose's own value.
        this.captureBaseFov = this.camera.fov;
        this.applyCaptureFov();
        vmLink.poseEpoch++;
      }
      return ok;
    };
  }

  /**
   * Review capture only, and it is a fidelity fix rather than a dressing-up.
   *
   * In play PlayerController narrows the world camera to 0.62x while aiming
   * (controller.ts), which is the entire optical payoff of pressing the button.
   * The shot harness runs a stub player object instead of the controller, so
   * nothing ever narrowed it and weapon-hip and weapon-ads came out of the
   * capture at an identical world fov of 74 — the farmhouse, the haystack and
   * the power pole landing on the same pixels in both, so the review saw ADS as
   * a slab of weapon sliding up over an unchanged world. This applies the same
   * scale the controller would have, only for capture poses.
   */
  private applyCaptureFov(): void {
    if (this.adsOverride === null || this.captureBaseFov <= 0) return;
    const want = this.captureBaseFov * (this.adsOverride ? WORLD_ADS_FOV_SCALE : 1);
    if (Math.abs(this.camera.fov - want) > 0.01) {
      this.camera.fov = want;
      this.camera.updateProjectionMatrix();
    }
  }

  private get wantAds(): boolean {
    return this.adsOverride ?? this.player.ads;
  }

  /** World-space muzzle position for FX. */
  muzzleWorld(out: THREE.Vector3): THREE.Vector3 {
    return this.muzzleAnchor.getWorldPosition(out);
  }

  /** World-space bore axis (downrange) — the flash is aimed along this. */
  muzzleDir(out: THREE.Vector3): THREE.Vector3 {
    this.muzzleAnchor.updateWorldMatrix(true, false);
    return out.set(0, 0, -1).applyQuaternion(this.muzzleAnchor.getWorldQuaternion(_q)).normalize();
  }

  triggerKick(): void {
    this.kick = 1;
  }

  triggerReload(): void {
    this.reloadAnim = 1;
  }

  /** Swap the world projection for the viewmodel's, and give the rig a clean
   *  depth buffer. Runs inside the render, immediately before the first rig
   *  draw. */
  private beginPass(renderer: THREE.WebGLRenderer, scene: THREE.Scene): void {
    if (this.swapped) return;
    // BODY SHADOW OF THE SUN (review wpnfix-0). The shooter's head and
    // shoulders sit on the view axis behind the lens; a sun there must not
    // reach the gun's lens-facing faces. View-space +z is behind the camera.
    if (!this.sun) {
      scene.traverse((o) => {
        if (!this.sun && (o as THREE.DirectionalLight).isDirectionalLight) this.sun = o as THREE.DirectionalLight;
      });
    }
    if (this.sun) {
      this.sun.updateMatrixWorld();
      this.sun.target.updateMatrixWorld();
      _sd.setFromMatrixPosition(this.sun.matrixWorld)
        .sub(_mv.setFromMatrixPosition(this.sun.target.matrixWorld))
        .normalize()
        .transformDirection(this.camera.matrixWorldInverse);
      const t = Math.min(1, Math.max(0, (_sd.z - 0.5) / (0.92 - 0.5)));
      this.sunVis.value = 1 - 0.85 * t * t * (3 - 2 * t);
    }
    // Flash-dependent rig terms are resolved at RENDER time (review wpn-m1):
    // CombatFX.update ages the flash after Viewmodel.update has run, so a
    // duck computed in update() never matched the flash actually on screen.
    // The uniform objects are shared, so this reaches all four materials
    // before any of them uploads.
    const fk = vmLink.flashKey;
    // ADS halves the camera-parented key: the up-facing dust cover takes it at
    // N.L ~0.74 in the sight picture and rendered as warm tan plastic (review 1).
    this.keyScale.value = (1 - fk * 0.65) * (1 - 0.5 * this.adsT);
    if (fk > 0.001) {
      this.muzzleAnchor.getWorldPosition(_mv).applyMatrix4(this.camera.matrixWorldInverse);
      this.flash.value.set(_mv.x, _mv.y, _mv.z, fk);
    } else {
      this.flash.value.w = 0;
    }
    this.savedProj.copy(this.camera.projectionMatrix);
    this.savedProjInv.copy(this.camera.projectionMatrixInverse);
    this.camera.projectionMatrix.copy(this.vmCam.projectionMatrix);
    this.camera.projectionMatrixInverse.copy(this.vmCam.projectionMatrixInverse);
    this.swapped = true;
    // DEPTH-RANGE SQUEEZE, not a depth clear. The rig used to clearDepth() the
    // whole framebuffer before drawing, which left the frame's depth texture
    // holding "far" for every world pixel, and the contact-occlusion post
    // effect (post/ao.ts) reads that texture, so a cleared buffer disabled
    // occlusion for the entire frame the moment a weapon was on screen.
    // Mapping the rig's own [0,1] depth into the window band [0, 0.02] wins
    // the depth test against anything further than ~8 cm from the lens (the
    // world near plane is 0.08 m) while the world's depth stays intact behind
    // it. Rig-vs-rig depth resolves inside the band at 24-bit precision.
    this.gl = renderer.getContext();
    this.gl.depthRange(0.0, VM_DEPTH_RANGE_MAX);
  }

  private endPass(): void {
    if (!this.swapped) return;
    this.camera.projectionMatrix.copy(this.savedProj);
    this.camera.projectionMatrixInverse.copy(this.savedProjInv);
    this.swapped = false;
    this.gl?.depthRange(0.0, 1.0);
  }

  update(dt: number): void {
    // Paranoia: if a rig mesh were ever skipped mid-frame the world would be
    // left rendering through the weapon's projection. Cheap to make impossible.
    this.endPass();
    this.applyCaptureFov();
    // (The flash duck of the key rig is applied at render time - beginPass.)

    const g = this.weaponRoot;
    const k1 = Math.min(1, dt * 12);
    const aim = this.wantAds;

    this.adsT += ((aim ? 1 : 0) - this.adsT) * k1;
    const ads = this.adsT;

    // Pose blend hip<->ADS (position and rotation together: the hip pose is
    // canted and yawed toward the crosshair, ADS is square to the sight line).
    g.position.lerp(aim ? this.adsPose : this.hipPose, k1);
    this.poseRot.lerp(aim ? ZERO : this.hipRot, k1);
    g.rotation.set(this.poseRot.x, this.poseRot.y, this.poseRot.z);

    // Look sway: lag behind camera rotation
    const dYaw = this.player.yaw - this.lastYaw;
    const dPitch = this.player.pitch - this.lastPitch;
    this.lastYaw = this.player.yaw;
    this.lastPitch = this.player.pitch;
    const swayScale = 1 - ads * 0.68;
    this.swayX = THREE.MathUtils.clamp(this.swayX + dYaw * 1.6, -0.03, 0.03) * (1 - Math.min(1, dt * 8));
    this.swayY = THREE.MathUtils.clamp(this.swayY + dPitch * 1.6, -0.03, 0.03) * (1 - Math.min(1, dt * 8));
    g.position.x += this.swayX * swayScale;
    g.position.y += this.swayY * swayScale;

    // Movement bob
    const speedRatio = Math.min(this.player.speed2D / 6.4, 1);
    const t = performance.now() / 1000;
    if (speedRatio > 0.05) {
      const bobAmp = (0.008 - ads * 0.006) * speedRatio;
      g.position.x += Math.cos(t * 7.5) * bobAmp;
      g.position.y += Math.abs(Math.sin(t * 7.5)) * bobAmp * 1.2;
      g.rotation.z += Math.sin(t * 7.5) * bobAmp * 1.6;
    }

    // Sprint: weapon drops and swings across, smoothed on its own blend
    this.sprintT += ((this.player.isSprinting ? 1 : 0) - this.sprintT) * Math.min(1, dt * 8);
    if (this.sprintT > 0.001) {
      const s = this.sprintT;
      g.position.y -= s * 0.055;
      g.position.z -= s * 0.02;
      g.rotation.x += s * 0.42;
      g.rotation.y += s * 0.36;
      g.rotation.z -= s * 0.18;
    }

    // Fire kick — mostly rotation in ADS so the sight picture jumps without
    // the weapon walking out of the frame. Driven by the WEAPON's own recoil
    // channel now (review wpn-13): RecoilState already computes a per-round,
    // pattern-shaped view kick (degrees) and punch envelope that nothing read.
    // The fixed spring stays as the fallback for the shot harness, which
    // builds this rig without a Weapon.
    this.kick = Math.max(0, this.kick - dt * 9);
    const w = this.weapon as Weapon | null;
    const punch = Math.max(this.kick * (w ? 0 : 1), w ? w.viewPunch01 : 0);
    const kickP = w ? w.viewKickPitch * DEG : this.kick * 0.055;
    const kickY = w ? w.viewKickYaw * DEG : 0;
    if (punch > 0 || kickP !== 0 || kickY !== 0) {
      g.position.z += punch * 0.035 * (1 - ads * 0.72);
      g.position.y += punch * 0.006;
      g.rotation.x += kickP + punch * 0.012;
      g.rotation.y += kickY * (1 - ads * 0.5); // +yaw = muzzle left, same sign as recoil.ts viewYaw
      g.rotation.z += punch * 0.02 * (1 - ads);
    }

    // Reload dip + tilt
    if (this.reloadAnim > 0) {
      this.reloadAnim = Math.max(0, this.reloadAnim - dt / 2.9);
      const phase = 1 - this.reloadAnim; // 0..1
      const dip = Math.sin(Math.min(phase * 1.6, 1) * Math.PI);
      g.position.y -= dip * 0.09;
      g.position.z -= dip * 0.05;
      g.rotation.z += dip * 0.5;
      g.rotation.x += dip * 0.25;
    }

    this.syncCamera();
    vmLink.active = true;
    vmLink.vmProj = this.vmCam.projectionMatrix;
    vmLink.vmProjInv = this.vmCam.projectionMatrixInverse;
    vmLink.vmDepthMax = VM_DEPTH_RANGE_MAX;
    this.muzzleDir(vmLink.dir);
    // Current-frame muzzle for the gun-attached flash layers (review wpn-8).
    this.muzzleAnchor.getWorldPosition(vmLink.muzzle);
    vmLink.muzzleSeq++;
  }

  /** Keeps the viewmodel projection matched to the world camera's aspect and to
   *  the current ADS blend, and publishes the flash-alignment factor. */
  private syncCamera(): void {
    const fov = VM_FOV_HIP + (VM_FOV_ADS - VM_FOV_HIP) * this.adsT;
    if (this.vmCam.fov !== fov || this.vmCam.aspect !== this.camera.aspect) {
      this.vmCam.fov = fov;
      this.vmCam.aspect = this.camera.aspect;
      this.vmCam.updateProjectionMatrix();
    }
    vmLink.flashScale =
      Math.tan(THREE.MathUtils.degToRad(this.camera.fov) * 0.5) /
      Math.tan(THREE.MathUtils.degToRad(fov) * 0.5);
  }
}
