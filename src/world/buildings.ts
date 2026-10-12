import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import {
  generateBuilding, emptyBag, PIECE_CATS,
  type BuildingKind, type GeoBag, type PieceCat,
} from '../gen/buildinggen';
import {
  emptyProps, fenceLine, yardWall, powerPole, stringWires, villageWell,
  haystack, crate, barrel, woodPile, type PoleTop, type PropSink,
} from '../gen/bld-props';
import { hash2, smoothstep } from '../gen/noise';
import { terrainSurfaceY, type Heightfield } from '../gen/terraingen';
import type { TextureFactory } from '../gen/texgen';
import type { PhysicsWorld } from '../player/physics';
import { plasterRecipe, roofMetalRecipe, woodPlankRecipe, brickRecipe, strawRecipe } from '../materials/buildings';
import { buildContactDecals, installSunShadowFit, type ShadowCaster } from './bld-shadow';
import { skyFillLift, sunDirectionFor, useSkyEnv } from './sky';
import { parseBootParams } from '../core/settings';

// Village + farm placement. Every building and prop merges into one mesh per
// material category — 8 merged meshes plus one LineSegments for the power
// lines, whatever the settlement count. 90-degree rotations only for
// buildings, so their colliders stay AABBs; props are placed once in world
// space and register their rotated bounds.

interface Placement {
  kind: BuildingKind;
  x: number;
  z: number;
  /** Quarter-turns (0-3). */
  rot: number;
  seed: number;
  /**
   * How the plot may move when its seat fails the floor-intrusion gate:
   * 'turn' tries the other quarter-turns (free-standing farm and yard
   * buildings), 'lane' slides along the lane (village houses, whose doors face
   * the road). Absent: the plot stays where it is.
   */
  alt?: 'turn' | 'lane';
}

/**
 * Walking surface of one placed building's ground floor: the world XZ bounds
 * of its core mass and the floor-top height. The floor collider sits up to
 * ~1.25 m above the analytic terrain on the downhill side, so anything that
 * stands a body or an eye inside a footprint must use standY(), never
 * hf.height().
 */
export interface FloorSlab {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  top: number;
}

/**
 * Standing height at (x, z): the terrain, or the ground floor of the building
 * whose core contains the point, whichever is higher.
 */
export function standY(hf: Heightfield, slabs: readonly FloorSlab[], x: number, z: number): number {
  let y = hf.height(x, z);
  for (const s of slabs) {
    if (x >= s.minX && x <= s.maxX && z >= s.minZ && z <= s.maxZ && s.top > y) y = s.top;
  }
  return y;
}

/** Slabs of the most recent buildSettlements() call (one per boot). */
let activeSlabs: readonly FloorSlab[] = [];

/**
 * standY() against the live settlement, for callers that hold only the
 * Heightfield (AI cover scoring, spawn and drill resets). Returns hf.height
 * until buildSettlements() has run.
 */
export function floorStandY(hf: Heightfield, x: number, z: number): number {
  return standY(hf, activeSlabs, x, z);
}

export interface BuiltWorld {
  group: THREE.Group;
  lootSpots: THREE.Vector3[];
  /**
   * Ground footprint of every building and prop (the same list the contact
   * decals are built from). Vegetation plants nothing inside them: a grass
   * card standing in a barn wall reads as a translucent wall, and the
   * 4.7 m/texel vegetation mask cannot resolve a wall line.
   */
  footprints: ShadowCaster[];
  /** Ground-floor slab of every placed building (see standY). */
  floorSlabs: FloorSlab[];
}

// The coastal road polyline, mirrored from terraingen's ROAD_PATHS[0]. Keeping
// a copy here is deliberate: the settlement layer needs the centreline to lay
// out lanes, verges, poles and fences, and terraingen only exposes a distance
// field.
const COAST: [number, number][] = [
  [-560, 180], [-380, 150], [-180, 120], [0, 90], [180, 110], [380, 170], [560, 230],
];

function roadZ(x: number): number {
  for (let i = 0; i < COAST.length - 1; i++) {
    const [ax, az] = COAST[i];
    const [bx, bz] = COAST[i + 1];
    if (x >= ax && x <= bx) return az + ((bz - az) * (x - ax)) / (bx - ax);
  }
  return x < COAST[0][0] ? COAST[0][1] : COAST[COAST.length - 1][1];
}

function roadGrad(x: number): number {
  for (let i = 0; i < COAST.length - 1; i++) {
    const [ax, az] = COAST[i];
    const [bx, bz] = COAST[i + 1];
    if (x >= ax && x <= bx) return (bz - az) / (bx - ax);
  }
  return 0;
}

// ------------------------------------------------------------- tinting -----

/**
 * Per-building albedo multiplier. Plaster carries the widest spread (Erangel's
 * houses run cream through ochre with the odd pale green), roofs a narrower
 * red-brown-to-slate band. Returned colours average around 1.0 so they modulate
 * the baked texture instead of replacing it.
 */
function paletteTint(seed: number, k: number, cool: number, spread: number, valLo: number, valHi: number): THREE.Color {
  const a = hash2(seed, k);
  const b = hash2(seed, k + 1);
  const c = hash2(seed, k + 2);
  const hue = a > 1 - cool ? 0.40 + b * 0.18 : 0.025 + a * spread;
  const sat = 0.045 + c * 0.17;
  const col = new THREE.Color().setHSL(hue, sat, 0.5);
  const mean = (col.r + col.g + col.b) / 3 || 1;
  col.multiplyScalar((valLo + b * (valHi - valLo)) / mean);
  return col;
}

/**
 * Render colour: five discrete limewash swatches, not a continuous low-sat HSL.
 * The old tint (sat 0.05-0.22) multiplied into a near-grey albedo washed back
 * to the same off-white in sun, so every house read stamped. Vertex colours act
 * in LINEAR space, so the deviations are stated a little wider than the display
 * colour they produce. A small value jitter keeps two houses of one swatch apart.
 */
function plasterSwatch(seed: number): THREE.Color {
  const a = hash2(seed, 41);
  const v = 0.93 + hash2(seed, 42) * 0.11;
  let c: [number, number, number];
  if (a < 0.30) c = [1.00, 0.98, 0.93];        // whitewash
  else if (a < 0.48) c = [1.12, 0.90, 0.54];   // ochre
  else if (a < 0.65) c = [0.84, 0.98, 0.80];   // pale green
  else if (a < 0.82) c = [0.82, 0.91, 1.04];   // blue-grey
  else c = [1.08, 0.84, 0.76];                 // faded rose
  return new THREE.Color(c[0] * v, c[1] * v, c[2] * v);
}

/**
 * Roof sheet: 40% galvanised / asbestos grey (the oxide-red albedo neutralised;
 * linear-space factors, so they are wide), 15% deep oxide, the rest the faded red.
 */
function roofSwatch(seed: number): THREE.Color {
  const a = hash2(seed, 64);
  if (a < 0.40) {
    const v = 0.90 + hash2(seed, 65) * 0.22;
    return new THREE.Color(0.66 * v, 1.95 * v, 3.30 * v);
  }
  if (a < 0.55) return new THREE.Color(0.80, 0.75, 0.70);
  return paletteTint(seed, 61, 0.18, 0.10, 0.82, 1.10);
}

/** Painted window-trim tint (vertex colour over the plank albedo). */
function trimSwatch(seed: number): THREE.Color {
  const a = hash2(seed, 71);
  const v = 0.90 + hash2(seed, 72) * 0.18;
  if (a < 0.55) return new THREE.Color(2.55 * v, 2.62 * v, 2.70 * v);   // whitewash
  if (a < 0.78) return new THREE.Color(1.25 * v, 2.05 * v, 1.55 * v);   // green
  return new THREE.Color(1.30 * v, 1.80 * v, 2.55 * v);                 // blue
}

/**
 * Writes the vertex colour attribute in the building's LOCAL frame: the per-
 * building tint and the soot/AO band that gathers under the roof overhang. The
 * ground-contact bands are added later, in world space, by groundBands().
 *
 * Gable triangles sit wholly above the eave line, so the eave term used to
 * paint every gable 60% darker although nothing overhangs it (only a short
 * rake, already covered by the barge board). They get a light uniform shade.
 */
function tintLocal(
  geo: THREE.BufferGeometry, col: THREE.Color, eaveY: number, shade: number, trimCol?: THREE.Color
): void {
  // Painted window joinery: the per-building paint replaces the timber tint.
  if (trimCol && geo.userData.trim === true) col = trimCol;
  const pos = geo.getAttribute('position') as THREE.BufferAttribute;
  const n = pos.count;
  const arr = new Float32Array(n * 3);
  // Gable-end wall runs (and string courses) sit under no eave either; they take
  // the gable's tone so the wall and the triangle above it meet with no seam.
  const gable = geo.userData.gable === true || geo.userData.noEave === true;
  // Pilasters and string courses read a shade lighter than the render panels
  // they frame (fresher limewash on the dressings), as in the reference street.
  const lift = geo.userData.pilaster === true ? 1.09 : 1.0;
  for (let i = 0; i < n; i++) {
    let f = lift;
    if (shade > 0) {
      // Tight band under the overhang. Walls are tessellated every ~30 cm
      // (buildinggen.box), so the smoothstep is actually sampled.
      f *= gable ? 1 - shade * 0.12 : 1 - shade * 0.60 * smoothstep(eaveY - 1.15, eaveY - 0.04, pos.getY(i));
    }
    arr[i * 3] = col.r * f;
    arr[i * 3 + 1] = col.g * f;
    arr[i * 3 + 2] = col.b * f;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
}

/**
 * Contact darkening and the damp course, measured from the RENDERED GROUND
 * under each vertex rather than from the floor. Seated on one level, a wall on
 * a slope had its 1 m contact band buried on the uphill side and met the grass
 * with no darkening at all. Runs after the piece is in world space.
 */
function groundBands(geo: THREE.BufferGeometry, hf: Heightfield, seatY: number, shade: number): void {
  if (shade <= 0) return;
  const pos = geo.getAttribute('position') as THREE.BufferAttribute;
  const colA = geo.getAttribute('color') as THREE.BufferAttribute;
  const n = pos.count;
  for (let i = 0; i < n; i++) {
    const y = pos.getY(i);
    // Seats sit within the 1.25 m corner gate of the ground, so nothing 2.6 m
    // above the seat can be inside a 1.05 m contact band.
    if (y - seatY > 2.6) continue;
    const yg = y - terrainSurfaceY(hf, pos.getX(i), pos.getZ(i));
    if (yg > 1.1) continue;
    // Contact band: the bottom 40 cm carries most of it, trailing off by 1.1 m.
    const contact = shade * 0.45 * (1 - smoothstep(0.0, 1.05, yg));
    // Damp course: dirt, not neutral shade, so it warms and desaturates.
    const damp = shade * 0.30 * (1 - smoothstep(-0.1, 0.75, yg));
    colA.setXYZ(
      i,
      colA.getX(i) * (1 - contact) + damp * 0.055,
      colA.getY(i) * (1 - contact) + damp * 0.042,
      colA.getZ(i) * (1 - contact) + damp * 0.020
    );
  }
}

/** CPU value noise for the baked render-loss cluster field (seeded, no Math.random). */
function lossVN(qx: number, qy: number): number {
  const ix = Math.floor(qx);
  const iy = Math.floor(qy);
  let fx = qx - ix;
  let fy = qy - iy;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy, 577);
  const b = hash2(ix + 1, iy, 577);
  const c = hash2(ix, iy + 1, 577);
  const d = hash2(ix + 1, iy + 1, 577);
  return (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
}

/**
 * Per-vertex render LOSS field for addShadeFill, baked at build time
 * (aWear.x = cluster gate, aWear.y = offset added to the ORM-blue loss field).
 * The cluster noise used to run per fragment (3 value-noise calls, ~14 hashes,
 * ~200+ ALU on every plaster pixel); plaster wall runs now carry a vertex
 * column every ~0.6 m and a row every ~0.3 m, so the 2 m cluster field is
 * resolved by the vertex grid at zero per-pixel cost.
 *
 * WEAR (pushes loss where PUBG's walls lose render): the bottom ~1 m above the
 * rendered ground (splash and rising damp), under the eave, and the last
 * ~0.5 m of every wall run (corners and the jambs of openings). The free noise
 * term is weighted down so loss in the middle of an open wall is rare.
 * Pieces without the wall-run tessellation (gables, pilasters, copings) get no
 * loss: a 3-vertex triangle would smear the gate into one broad blob.
 * World space, after the transform.
 */
function wearAttr(geo: THREE.BufferGeometry, hf: Heightfield | null, seatY: number, eaveW: number): void {
  const pos = geo.getAttribute('position') as THREE.BufferAttribute;
  const nor = geo.getAttribute('normal') as THREE.BufferAttribute | undefined;
  const n = pos.count;
  const arr = new Float32Array(n * 2);
  const wall = hf !== null && geo.userData.wallSeg === true && !!nor;
  if (!wall) {
    for (let i = 0; i < n; i++) { arr[i * 2] = 0; arr[i * 2 + 1] = -1; }
    geo.setAttribute('aWear', new THREE.BufferAttribute(arr, 2));
    return;
  }
  geo.computeBoundingBox();
  const bb = geo.boundingBox!;
  const runX = bb.max.x - bb.min.x >= bb.max.z - bb.min.z;   // run axis in world
  const r0 = runX ? bb.min.x : bb.min.z;
  const r1 = runX ? bb.max.x : bb.max.z;
  for (let i = 0; i < n; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    let w = 0;
    if (y - seatY < 1.6) {
      const yg = y - terrainSurfaceY(hf!, x, z);
      w = 1 - smoothstep(0.55, 1.15, yg);
    }
    if (y <= eaveW + 0.05) w = Math.max(w, 0.7 * smoothstep(eaveW - 0.75, eaveW - 0.15, y));
    const r = runX ? x : z;
    const dEnd = Math.min(r - r0, r1 - r);
    w = Math.max(w, 0.85 * (1 - smoothstep(0.12, 0.62, dEnd)));
    // Same world-space cluster coordinates the shader used.
    const xMajor = Math.abs(nor!.getX(i)) > Math.abs(nor!.getZ(i));
    const hW = xMajor ? z : x;
    const dW = xMajor ? x : z;
    const gn = lossVN(hW * 0.45 + dW * 0.37, y * 0.70 + dW * 0.21);
    arr[i * 2] = smoothstep(0.50, 0.68, gn * 0.80 + w * 0.32);
    arr[i * 2 + 1] = (gn - 0.60) * 1.1 + w * 0.22;
  }
  geo.setAttribute('aWear', new THREE.BufferAttribute(arr, 2));
}

/**
 * Props live in world space, so their contact AO is measured off their own
 * base, and their tint is hashed from where they stand — otherwise a hundred
 * merged fence posts share one colour and the run reads stamped.
 */
function tintProp(geo: THREE.BufferGeometry, hf: Heightfield): void {
  // Anything that authored its own vertex colour (the creosoted power pole)
  // keeps it: hashing a tint off world position would undo the point.
  if (geo.getAttribute('color')) return;
  const pos = geo.getAttribute('position') as THREE.BufferAttribute;
  const n = pos.count;
  let minY = Infinity;
  let maxY = -Infinity;
  let sx = 0;
  let sz = 0;
  for (let i = 0; i < n; i++) {
    const y = pos.getY(i);
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    sx += pos.getX(i);
    sz += pos.getZ(i);
  }
  // Hashed on a COARSE cell (~1.4 m), not on the piece's own centroid: at the
  // old 7x quantisation the two rails and the post of one fence bay each landed
  // in a different bucket, so a single run stepped through a 22% value range and
  // adjacent members disagreed about what timber they were. One bay now shares
  // one tone, and the spread across the run is halved.
  const hx = Math.round(sx / n / 1.4);
  const hz = Math.round(sz / n / 1.4);
  const v = 0.92 + hash2(hx, hz, 91) * 0.10;
  const warm = 0.98 + hash2(hx, hz, 137) * 0.04;
  const col = new THREE.Color(v * warm, v, v * (1.98 - warm));
  const arr = new Float32Array(n * 3);
  // Contact AO measured from the RENDERED GROUND under the piece, over a span
  // proportional to the piece's height. Measured from the piece's own minY it
  // darkened every small ELEVATED member as if it touched the ground (barrel
  // hoops and lids, crate top rails, fence rails, post caps), and spent the
  // ramp underground on every buried one (fence posts, the haystack foot).
  const ground = terrainSurfaceY(hf, sx / n, sz / n);
  const span = Math.max(0.3, (maxY - minY) * 0.30);
  for (let i = 0; i < n; i++) {
    const t = (pos.getY(i) - ground) / span;
    const f = 1 - 0.46 * (1 - smoothstep(0, 1, t));
    arr[i * 3] = col.r * f;
    arr[i * 3 + 1] = col.g * f;
    arr[i * 3 + 2] = col.b * f;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
}

function rotate90(v: THREE.Vector3, quarter: number): THREE.Vector3 {
  const q = ((quarter % 4) + 4) % 4;
  let { x, z } = v;
  // Same sense as three's rotateY(+90): (x, z) -> (z, -x). The old (-z, x)
  // turned the other way, which point-mirrored every collider and loot spot on
  // the odd-quarter buildings relative to the geometry drawn with rotateY.
  for (let i = 0; i < q; i++) {
    const nx = z;
    z = -x;
    x = nx;
  }
  return new THREE.Vector3(x, v.y, z);
}

// ------------------------------------------------------------ placement ----

/** House lane x positions, chosen so the shot poses stand in the gaps. */
const NORTH_X = [-56, -24, 12, 46, 80, 114, 148];
const SOUTH_X = [-40, -14, 22, 56, 90, 124, 158];
const LANE = 19;

function villagePlacements(): Placement[] {
  const out: Placement[] = [];
  let salt = 400;
  // North lane: doors face +Z, toward the road.
  for (let i = 0; i < NORTH_X.length; i++) {
    salt += 3;
    const x = NORTH_X[i];
    const z = roadZ(x) - LANE - hash2(salt, 1) * 3.5;
    const kind: BuildingKind = hash2(salt, 4) > 0.7 ? 'house2' : 'house';
    out.push({ kind, x, z, rot: 0, seed: salt * 101, alt: 'lane' });
    if (i % 2 === 0) {
      out.push({
        kind: 'shed',
        x: x + 6.5 + hash2(salt, 6) * 3,
        z: z - 8.5 - hash2(salt, 7) * 3,
        rot: Math.floor(hash2(salt, 8) * 4),
        seed: salt * 313,
        alt: 'turn',
      });
    }
  }
  // South lane: doors face -Z, toward the road. Yards face the north lane.
  for (let i = 0; i < SOUTH_X.length; i++) {
    salt += 3;
    const x = SOUTH_X[i];
    const z = roadZ(x) + LANE + hash2(salt, 1) * 3.5;
    const kind: BuildingKind = hash2(salt, 4) > 0.74 ? 'house2' : 'house';
    out.push({ kind, x, z, rot: 2, seed: salt * 101, alt: 'lane' });
    if (i % 3 === 1) {
      out.push({
        kind: 'shed',
        x: x - 7 - hash2(salt, 6) * 3,
        z: z + 8 + hash2(salt, 7) * 3,
        rot: Math.floor(hash2(salt, 8) * 4),
        seed: salt * 313,
        alt: 'turn',
      });
    }
  }
  // Village centre: the barn that anchors the south side of the street.
  out.push({ kind: 'barn', x: 40, z: roadZ(40) + 27, rot: 2, seed: 7717 });
  out.push({ kind: 'shed', x: 27, z: roadZ(27) + 24, rot: 1, seed: 8123 });
  return out;
}

const FARM_ANCHORS: [number, number][] = [
  [-70, -120], [-150, -290], [300, -20], [440, -130], [-320, 40],
];

function farmPlacements(): Placement[] {
  const out: Placement[] = [];
  let salt = 900;
  for (const [ax, az] of FARM_ANCHORS) {
    salt += 7;
    out.push({ kind: 'barn', x: ax, z: az, rot: Math.floor(hash2(salt, 1) * 4), seed: salt * 71, alt: 'turn' });
    out.push({
      kind: hash2(salt, 2) > 0.5 ? 'house' : 'shed',
      x: ax + 15 + hash2(salt, 3) * 8,
      z: az + (hash2(salt, 4) - 0.5) * 22,
      rot: Math.floor(hash2(salt, 5) * 4),
      seed: salt * 37,
      alt: 'turn',
    });
    out.push({
      kind: 'shed',
      x: ax - 12 - hash2(salt, 6) * 6,
      z: az + 10 + hash2(salt, 7) * 8,
      rot: Math.floor(hash2(salt, 8) * 4),
      seed: salt * 53,
      alt: 'turn',
    });
  }
  return out;
}

/**
 * Fence run following the road at a constant perpendicular offset, broken
 * wherever `skip` (x-intervals, x0 < x1) says another structure owns the line:
 * the yard walls straddle the roadside fence line, and a fence running through
 * the middle of a walled yard is the loudest kind of generator tell.
 */
function roadSideFence(
  sink: PropSink, hf: Heightfield, x0: number, x1: number, side: number, off: number, seed: number,
  skip: [number, number][] = []
): void {
  let parts: [number, number][] = [[x0, x1]];
  for (const [s0, s1] of skip) {
    const next: [number, number][] = [];
    for (const [a, b] of parts) {
      if (s1 <= a || s0 >= b) { next.push([a, b]); continue; }
      if (s0 > a) next.push([a, s0]);
      if (s1 < b) next.push([s1, b]);
    }
    parts = next;
  }
  let k = 0;
  for (const [a, b] of parts) {
    if (b - a < 1.5) continue;
    const steps = Math.max(1, Math.round((b - a) / 18));
    for (let i = 0; i < steps; i++) {
      const ax = a + ((b - a) * i) / steps;
      const bx = a + ((b - a) * (i + 1)) / steps;
      fenceLine(sink, hf, ax, roadZ(ax) + side * off, bx, roadZ(bx) + side * off, seed + k * 13);
      k++;
    }
  }
}

/**
 * Ground positions of the review-capture eyepoints. Loose clutter is kept out
 * of a short radius around each: a barrel two metres off the lens reads as a
 * bug, not as set dressing. Buildings and fences are unaffected — they are
 * placed deliberately and are what the poses are pointed at.
 */
const EYEPOINTS: [number, number][] = [
  // Only CAMERA positions belong here: an entry deletes every prop within
  // 5-6.5 m of it in every mode. house-close's (30,76) is deliberately absent
  // (nothing sits within 5 m of it, and listing it would delete the haystack
  // at (30,70) for every player); a pose's look-AT point never belongs here.
  [-20, 82], [40, 60], [18, 78], [72, 98], [-50, -100], [-90, 108],
  [0, 95], [10, 95], [30, 120], [120, 200], [160, 300],
];

function clearOfEye(x: number, z: number, r = 5): boolean {
  for (const [cx, cz] of EYEPOINTS) {
    if ((x - cx) * (x - cx) + (z - cz) * (z - cz) < r * r) return false;
  }
  return true;
}

/**
 * False when (x, z) lies inside a building footprint grown by `r`. The yard
 * clutter is keyed to the NOMINAL lane positions, and a plot the floor
 * intrusion gate slid along its lane can land on a crate or a haystack.
 */
function clearOfBld(foot: readonly ShadowCaster[], x: number, z: number, r: number): boolean {
  for (const f of foot) {
    if (Math.abs(x - f.x) < f.hx + r && Math.abs(z - f.z) < f.hz + r) return false;
  }
  return true;
}

function buildProps(hf: Heightfield, bldFoot: readonly ShadowCaster[]): PropSink {
  const p = emptyProps();
  const putCrate = (x: number, z: number, s: number, stack = false) => {
    if (clearOfEye(x, z) && clearOfBld(bldFoot, x, z, 0.4)) crate(p, hf, x, z, s, stack);
  };
  const putBarrel = (x: number, z: number, s: number) => {
    if (clearOfEye(x, z) && clearOfBld(bldFoot, x, z, 0.3)) barrel(p, hf, x, z, s);
  };
  const putStack = (x: number, z: number, s: number) => {
    if (clearOfEye(x, z, 6.5) && clearOfBld(bldFoot, x, z, 0.9)) haystack(p, hf, x, z, s);
  };
  const putLogs = (x: number, z: number, s: number) => {
    if (clearOfEye(x, z) && clearOfBld(bldFoot, x, z, 0.6)) woodPile(p, hf, x, z, s);
  };

  // --- Power line down the coastal road -----------------------------------
  let prev: PoleTop | null = null;
  for (let x = -260; x <= 400; x += 40) {
    const g = roadGrad(x);
    const norm = Math.hypot(1, g);
    // Perpendicular pointing to the north (smaller z) side of the carriageway.
    const ox = (g / norm) * 8.6;
    const oz = (-1 / norm) * 8.6;
    const px = x + ox;
    const pz = roadZ(x) + oz;
    if (!hf.walkable(px, pz) || hf.slope(px, pz) > 0.28) { prev = null; continue; }
    // Crossarm sits across the road.
    const top = powerPole(p, hf, px, pz, g / norm, -1 / norm, 5000 + Math.round(x));
    if (prev) stringWires(p, prev, top);
    prev = top;
  }

  // --- Yard walls: a few street-facing plots on each lane ------------------
  // Laid out FIRST so the roadside fences can stop at them. Each yard runs
  // from a street-side run (fixed, 6.7 m off the road centre) back toward its
  // house, with a gate in BOTH long runs: one to the street, one to the house
  // door. The house-side run is pulled back to clear the house front by 1.5 m;
  // at the south x = 90 plot it used to stand 0.6 m in front of the door.
  const yardSkip: Record<number, [number, number][]> = { [-1]: [], [1]: [] };
  const YARDS: [number, number][] = [[46, -1], [114, -1], [-40, 1], [22, 1], [90, 1]];
  for (const [yx, side] of YARDS) {
    const rz = roadZ(yx);
    const halfW = 5.6;
    const zRoad = rz + side * 6.7;
    let zHouse = rz + side * 15.1;
    for (const f of bldFoot) {
      if (Math.abs(f.x - yx) > f.hx + halfW + 0.5) continue;
      const near = f.z - side * f.hz;              // face toward the road
      if (side * (near - zRoad) <= 0) continue;    // across the road: not ours
      const lim = near - side * 1.5;
      if (side * (zHouse - lim) > 0) zHouse = lim;
    }
    const depth = side * (zHouse - zRoad);
    if (depth < 3.0) continue;
    yardWall(p, hf, yx, (zRoad + zHouse) / 2, halfW, depth / 2, (side < 0 ? 4000 : 4100) + yx, [0, 1]);
    // The roadside fence line sits 10.5 m off the centre: skip it across the
    // yard's whole width when the yard actually spans that line.
    if (depth > 10.5 - 6.7 - 0.2) yardSkip[side].push([yx - halfW - 0.25, yx + halfW + 0.25]);
  }

  // --- Roadside fencing ----------------------------------------------------
  roadSideFence(p, hf, -130, 34, 1, 10.5, 2100, yardSkip[1]);
  roadSideFence(p, hf, 62, 156, -1, 10.5, 2300, yardSkip[-1]);
  roadSideFence(p, hf, 172, 250, 1, 11.0, 2500, yardSkip[1]);

  // --- Village back-yard enclosures (the "village-yard" foreground) --------
  fenceLine(p, hf, 0, 67, 48, 67, 3101);
  fenceLine(p, hf, 48, 67, 48, 74, 3117);
  fenceLine(p, hf, -30, 64, 0, 67, 3131);
  fenceLine(p, hf, 66, 62, 104, 62, 3149);

  // --- The well: village centre, on the north verge ------------------------
  villageWell(p, hf, 30, roadZ(30) - 10.5, 6001);

  // --- Near-field yard dressing keyed to the building poses ----------------
  putStack(2.5, 78.2, 6100);
  putLogs(14.0, 84.4, 6110);
  putCrate(6.0, 81.6, 6120, true);
  putBarrel(7.4, 82.4, 6130);
  putBarrel(8.1, 81.5, 6131);

  putStack(30, 70, 6200);
  putStack(16.5, 64.5, 6210);
  putStack(-12, 71, 6220);
  putLogs(36, 71, 6230);
  putCrate(22, 71.5, 6240, false);
  putCrate(23.4, 72.6, 6241, true);
  putBarrel(44, 69.5, 6250);
  putBarrel(44.7, 70.3, 6251);

  // --- Systematic yard clutter through both lanes --------------------------
  for (let i = 0; i < NORTH_X.length; i++) {
    const x = NORTH_X[i];
    const rz = roadZ(x);
    const s = 6300 + i * 17;
    if (hash2(s, 1) > 0.35) putCrate(x - 4.4, rz - 13.0, s, hash2(s, 2) > 0.55);
    if (hash2(s, 3) > 0.45) putBarrel(x + 3.9, rz - 12.6, s + 1);
    if (hash2(s, 4) > 0.6) putStack(x + 9.5, rz - 25, s + 2);
    if (hash2(s, 5) > 0.55) putLogs(x - 5.5, rz - 24, s + 3);
  }
  for (let i = 0; i < SOUTH_X.length; i++) {
    const x = SOUTH_X[i];
    const rz = roadZ(x);
    const s = 6400 + i * 17;
    if (hash2(s, 1) > 0.3) putCrate(x + 4.2, rz + 13.0, s, hash2(s, 2) > 0.5);
    if (hash2(s, 3) > 0.4) putBarrel(x - 3.6, rz + 12.8, s + 1);
    if (hash2(s, 4) > 0.55) putStack(x - 9.5, rz + 25, s + 2);
  }

  // --- Farm compounds: fenced enclosures, stacks and clutter ---------------
  for (let f = 0; f < FARM_ANCHORS.length; f++) {
    const [ax, az] = FARM_ANCHORS[f];
    if (!hf.walkable(ax, az)) continue;
    const s = 7000 + f * 31;
    const hw = 26 + hash2(s, 1) * 8;
    const hd = 20 + hash2(s, 2) * 8;
    // Perimeter fence with a gap on the south run for the track in.
    fenceLine(p, hf, ax - hw, az - hd, ax + hw, az - hd, s + 3);
    fenceLine(p, hf, ax - hw, az + hd, ax - 6, az + hd, s + 5);
    fenceLine(p, hf, ax + 8, az + hd, ax + hw, az + hd, s + 7);
    fenceLine(p, hf, ax - hw, az - hd, ax - hw, az + hd, s + 9);
    fenceLine(p, hf, ax + hw, az - hd, ax + hw, az + hd, s + 11);
    putStack(ax - 14, az - 9, s + 13);
    putStack(ax - 15.6, az - 12.4, s + 15);
    putStack(ax + 6, az + 13, s + 17);
    putLogs(ax + 12, az - 12, s + 19);
    putCrate(ax + 4.5, az + 6, s + 21, true);
    putCrate(ax + 5.8, az + 7.4, s + 23, false);
    putBarrel(ax - 5, az + 7, s + 25);
    putBarrel(ax - 5.8, az + 7.9, s + 27);
    if (f === 0) villageWell(p, hf, ax + 9, az + 9, s + 29);
  }

  return p;
}

// -------------------------------------------------------------- assembly ----

export function buildSettlements(
  hf: Heightfield,
  factory: TextureFactory,
  physics: PhysicsWorld
): BuiltWorld {
  const placements = [...villagePlacements(), ...farmPlacements()];
  const world: GeoBag = emptyBag();
  const lootSpots: THREE.Vector3[] = [];
  const casters: ShadowCaster[] = [];

  const floorSlabs: FloorSlab[] = [];

  // Floor-intrusion gate. The floor top is seated on the ground at the door
  // (see seatOf), so when the door faces downhill the uphill corners rise above
  // the floor, and the terrain is not carved under footprints: it renders
  // through the slab and fills the back rooms (1.16 m at one south-lane house,
  // bed and partition buried). A seat whose rendered terrain rises more than
  // INTRUDE_MAX above the floor top is turned ('turn' plots) or slid along its
  // lane ('lane' plots): the first candidate under the gate wins, else the
  // least-intruding one, and a plot that cannot get under INTRUDE_KEEP is
  // dropped. Lifting the floor instead would bring back the door lip that
  // moveCapsule cannot climb, and widen the floor-above-terrain gap the AI
  // already has to correct for with standY().
  const INTRUDE_MAX = 0.35;
  const INTRUDE_KEEP = 0.7;
  type Pieces = ReturnType<typeof generateBuilding>;
  interface Seat {
    p: Placement;
    fc: THREE.Vector3[];
    cLo: number;
    y: number;
    intrude: number;
    minX: number; maxX: number; minZ: number; maxZ: number;
  }
  const seatOf = (p: Placement, pieces: Pieces): Seat | null => {
    // Skip slopes, wet ground and anything that would sit in the carriageway.
    if (!hf.walkable(p.x, p.z) || hf.slope(p.x, p.z) > 0.12) return null;
    if (hf.roadDistance(p.x, p.z) < 11) return null;
    // Corner spread over the CORE mass only. Taking the union of every
    // collider let a 2 m lean-to or an external stair reach further onto the
    // slope than the building did, so the corner-spread gate below started
    // rejecting houses that seat perfectly, which emptied two hero poses the
    // moment those secondary volumes were added.
    const hx = pieces.coreHalf.x, hz = pieces.coreHalf.z;
    const fc = [
      rotate90(new THREE.Vector3(-hx, 0, -hz), p.rot),
      rotate90(new THREE.Vector3(hx, 0, -hz), p.rot),
      rotate90(new THREE.Vector3(-hx, 0, hz), p.rot),
      rotate90(new THREE.Vector3(hx, 0, hz), p.rot),
    ];
    let cLo = Infinity, cHi = -Infinity;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const c of fc) {
      const gh = hf.height(p.x + c.x, p.z + c.z);
      cLo = Math.min(cLo, gh);
      cHi = Math.max(cHi, gh);
      minX = Math.min(minX, p.x + c.x); maxX = Math.max(maxX, p.x + c.x);
      minZ = Math.min(minZ, p.z + c.z); maxZ = Math.max(maxZ, p.z + c.z);
    }
    // Wide footprints get a tighter slope gate: the skirt can bury 2.6 m, but a
    // building tilted into a bank stops reading as a building.
    if (cHi - cLo > 1.25) return null;
    // Seat the FLOOR TOP on the ground AT THE DOOR, clamped to the corner range.
    // Seated on the lowest corner, the uphill terrain rose through the ground
    // floor, the furniture and the loot, and an uphill-facing doorway filled with
    // terrain until the head collider blocked entry. Seated on the highest
    // corner, the downhill threshold hung up to 1.25 m above grade. Seating the
    // slab BOTTOM at the door left a 0.16 m box lip: physics.moveCapsule has no
    // box step-up, so 27-54% of player door entries (and most bot approaches)
    // were refused for a tick. With the top at the door the lip is ~0.02 m,
    // inside capsuleVsBoxes' floor tolerance. The 2.6 m skirt buries the rest.
    // A downhill-facing door leaves the uphill side above the floor instead;
    // the intrusion gate above deals with that.
    const dw = rotate90(new THREE.Vector3(pieces.doorAt.x, 0, pieces.doorAt.z), p.rot);
    const gDoor = hf.height(p.x + dw.x, p.z + dw.z);
    const y = Math.min(cHi, Math.max(cLo - pieces.floorTop, gDoor - pieces.floorTop)) + 0.02;
    // Rendered terrain over a 3x3 grid of the core (corners, edge midpoints,
    // centre), against the floor top.
    let ground = -Infinity;
    for (let i = 0; i <= 2; i++) {
      for (let j = 0; j <= 2; j++) {
        const gx = minX + ((maxX - minX) * i) / 2;
        const gz = minZ + ((maxZ - minZ) * j) / 2;
        ground = Math.max(ground, terrainSurfaceY(hf, gx, gz));
      }
    }
    return { p, fc, cLo, y, intrude: ground - (y + pieces.floorTop), minX, maxX, minZ, maxZ };
  };

  // Every plot is generated and seated up front, so a moved candidate can be
  // tested against its neighbours' footprints (resolved or not yet resolved).
  const allPieces = placements.map((p) => generateBuilding(p.kind, p.seed));
  const foot: (Seat | null)[] = placements.map((p, i) => seatOf(p, allPieces[i]));
  const overlaps = (s: Seat, self: number): boolean => {
    for (let k = 0; k < foot.length; k++) {
      const f = foot[k];
      if (k === self || !f) continue;
      if (s.minX < f.maxX + 1 && s.maxX > f.minX - 1 && s.minZ < f.maxZ + 1 && s.maxZ > f.minZ - 1) return true;
    }
    return false;
  };

  for (let pi = 0; pi < placements.length; pi++) {
    const pieces = allPieces[pi];
    const disposePieces = () => { for (const cat of PIECE_CATS) for (const g of pieces[cat]) g.dispose(); };
    let seat = foot[pi];
    if (!seat) { disposePieces(); continue; }
    if (seat.intrude > INTRUDE_MAX) {
      const p0 = placements[pi];
      const alts: Placement[] = [];
      if (p0.alt === 'turn') {
        for (let k = 1; k < 4; k++) alts.push({ ...p0, rot: (p0.rot + k) % 4 });
      } else if (p0.alt === 'lane') {
        for (const dx of [2, -2, 4, -4, 6, -6]) {
          alts.push({ ...p0, x: p0.x + dx, z: p0.z + roadZ(p0.x + dx) - roadZ(p0.x) });
        }
      }
      for (const alt of alts) {
        const s = seatOf(alt, pieces);
        if (!s || overlaps(s, pi)) continue;
        if (s.intrude < seat.intrude) seat = s;
        if (s.intrude <= INTRUDE_MAX) break;
      }
    }
    if (seat.intrude > INTRUDE_KEEP) { foot[pi] = null; disposePieces(); continue; }
    foot[pi] = seat;
    const p = seat.p;
    const { fc, cLo, y } = seat;
    const rotY = (p.rot * Math.PI) / 2;
    let fMaxY = -Infinity;
    for (const col of pieces.colliders) fMaxY = Math.max(fMaxY, col.max.y);
    if (!isFinite(fMaxY)) { disposePieces(); continue; }

    // Ground-shadow caster: world footprint AABB plus the roof height above it.
    {
      let wMinX = Infinity, wMaxX = -Infinity, wMinZ = Infinity, wMaxZ = -Infinity;
      for (const c of fc) {
        wMinX = Math.min(wMinX, c.x); wMaxX = Math.max(wMaxX, c.x);
        wMinZ = Math.min(wMinZ, c.z); wMaxZ = Math.max(wMaxZ, c.z);
      }
      casters.push({
        x: p.x + (wMinX + wMaxX) / 2,
        z: p.z + (wMinZ + wMaxZ) / 2,
        hx: (wMaxX - wMinX) / 2,
        hz: (wMaxZ - wMinZ) / 2,
        h: Math.max(1.5, fMaxY + 0.6),
        k: 0.70,
      });
    }

    const wallCol = plasterSwatch(p.seed);
    const roofCol = roofSwatch(p.seed);
    const woodCol = paletteTint(p.seed, 81, 0.05, 0.06, 0.82, 0.98);
    const brickCol = paletteTint(p.seed, 91, 0.0, 0.05, 0.74, 0.94);
    const neutral = new THREE.Color(1, 1, 1);
    // Window paint, multiplied into the weathered plank albedo (linear ~0.08):
    // mostly a worn whitewash, some the green and blue of the reference street.
    const trimCol = trimSwatch(p.seed);
    const catCol: Record<PieceCat, THREE.Color> = {
      plaster: wallCol,
      roof: roofCol,
      wood: woodCol,
      brick: brickCol,
      straw: woodCol,
      glass: neutral,
      intWall: neutral,
      intWood: neutral,
    };
    const catShade: Record<PieceCat, number> = {
      // Glazing takes a shade band too: it grimes at the cill and darkens under
      // the eave, which is what stops a run of panes reading as one repeated
      // decal, and it is the per-instance dirt mask the sheen term multiplies by.
      plaster: 1, roof: 0, wood: 0.7, brick: 0.8, straw: 0.4,
      glass: 0.5, intWall: 0, intWood: 0,
    };

    // Transform everything first, so footing groups can be measured in world
    // space before the ground bands are written.
    const placed: { cat: PieceCat; g: THREE.BufferGeometry }[] = [];
    const footMin = new Map<number, number>();     // group -> lowest vertex y
    const footGnd = new Map<number, number>();     // group -> lowest ground under it
    for (const cat of PIECE_CATS) {
      for (const g of pieces[cat]) {
        const c = g.clone();
        tintLocal(c, catCol[cat], pieces.eaveY, catShade[cat], trimCol);
        c.rotateY(rotY);
        c.translate(p.x, y, p.z);
        placed.push({ cat, g: c });
        const fid = g.userData.footing as number | undefined;
        if (fid !== undefined) {
          c.computeBoundingBox();
          const bb = c.boundingBox!;
          let gl = Infinity;
          for (const [qx, qz] of [
            [bb.min.x, bb.min.z], [bb.max.x, bb.min.z], [bb.min.x, bb.max.z], [bb.max.x, bb.max.z],
            [(bb.min.x + bb.max.x) / 2, (bb.min.z + bb.max.z) / 2],
          ]) gl = Math.min(gl, terrainSurfaceY(hf, qx, qz));
          footMin.set(fid, Math.min(footMin.get(fid) ?? Infinity, bb.min.y));
          footGnd.set(fid, Math.min(footGnd.get(fid) ?? Infinity, gl));
        }
      }
      for (const g of pieces[cat]) g.dispose();
    }
    // Drop (never lift) each group so its base sits 3 cm into the lowest ground
    // under it. On the uphill side the piece is already buried and stays put.
    const footDrop = new Map<number, number>();
    for (const [fid, mn] of footMin) {
      const d = mn - ((footGnd.get(fid) ?? mn) - 0.03);
      if (d > 0) footDrop.set(fid, d);
    }
    for (const { cat, g: c } of placed) {
      const fid = c.userData.footing as number | undefined;
      const d = fid !== undefined ? footDrop.get(fid) : undefined;
      if (d) c.translate(0, -d, 0);
      groundBands(c, hf, y, catShade[cat]);
      if (cat === 'plaster') wearAttr(c, hf, y, y + pieces.eaveY);
      world[cat].push(c);
    }

    // Ground floor + plinth, registered AFTER the walls (firstBox('building')
    // must stay a wall for the solidity probe). Inside, the player stands on the
    // floor instead of sinking to the terrain on the downhill side, and nothing
    // walks under the floor behind the visual-only brick skirt.
    pieces.colliders.push({
      min: new THREE.Vector3(-pieces.coreHalf.x, cLo - 0.1 - y, -pieces.coreHalf.z),
      max: new THREE.Vector3(pieces.coreHalf.x, pieces.floorTop, pieces.coreHalf.z),
    });

    for (const col of pieces.colliders) {
      // Rotate the 4 footprint corners, take min/max (safe for quarter turns).
      const corners = [
        new THREE.Vector3(col.min.x, col.min.y, col.min.z),
        new THREE.Vector3(col.max.x, col.min.y, col.min.z),
        new THREE.Vector3(col.min.x, col.min.y, col.max.z),
        new THREE.Vector3(col.max.x, col.min.y, col.max.z),
      ].map((v) => rotate90(v, p.rot));
      const min = new THREE.Vector3(Infinity, col.min.y, Infinity);
      const max = new THREE.Vector3(-Infinity, col.max.y, -Infinity);
      for (const v of corners) {
        min.x = Math.min(min.x, v.x);
        min.z = Math.min(min.z, v.z);
        max.x = Math.max(max.x, v.x);
        max.z = Math.max(max.z, v.z);
      }
      // A footing group's collider follows its geometry down the slope.
      const drop = col.footing !== undefined ? footDrop.get(col.footing) ?? 0 : 0;
      min.add(new THREE.Vector3(p.x, y - drop, p.z));
      max.add(new THREE.Vector3(p.x, y - drop, p.z));
      physics.addBox(min, max, 'building');
    }
    floorSlabs.push({ minX: seat.minX, maxX: seat.maxX, minZ: seat.minZ, maxZ: seat.maxZ, top: y + pieces.floorTop });
    for (const spot of pieces.lootSpots) {
      const w = rotate90(spot, p.rot).add(new THREE.Vector3(p.x, y, p.z));
      // Where the terrain still rises through the floor (uphill back rooms),
      // lift the spot onto it rather than leaving it buried.
      w.y = Math.max(w.y, hf.height(w.x, w.z) + 0.15, terrainSurfaceY(hf, w.x, w.z) + 0.15);
      lootSpots.push(w);
    }
  }

  // Props, already in world space, fold into the same merged batches. They see
  // the building footprints so the yard walls can keep clear of the houses.
  const props = buildProps(hf, casters);
  for (const cat of PIECE_CATS) {
    for (const g of props[cat]) {
      tintProp(g, hf);
      world[cat].push(g);
    }
  }
  for (const c of props.colliders) physics.addBox(c.min, c.max, 'building');
  for (const s of props.shadows) casters.push(s);

  const group = new THREE.Group();
  const addMerged = (geos: THREE.BufferGeometry[], mat: THREE.Material, shadow: boolean) => {
    if (geos.length === 0) return;
    // Mixed indexed (Box/Cylinder/lathe) and non-indexed (Extrude) sources:
    // unify by giving the few non-indexed pieces a sequential index, NOT by
    // de-indexing everything. toNonIndexed() cost the boxes their vertex reuse
    // (a 14-segment wall box went from 128 verts to 348), i.e. about twice the
    // vertex work in both the main and the shadow pass, and ~2x the heap.
    // The plaster wear attribute must exist on every source or the merge fails
    // (prop copings carry none): fill those with a no-loss field.
    const needWear = geos.some((g) => g.getAttribute('aWear'));
    for (const g of geos) {
      if (needWear && !g.getAttribute('aWear')) wearAttr(g, null, 0, 0);
      if (g.index) continue;
      const n = (g.getAttribute('position') as THREE.BufferAttribute).count;
      const idx = new Uint32Array(n);
      for (let i = 0; i < n; i++) idx[i] = i;
      g.setIndex(new THREE.BufferAttribute(idx, 1));
    }
    const merged = mergeGeometries(geos, false);
    for (const g of geos) g.dispose();
    if (!merged) return;
    const mesh = new THREE.Mesh(merged, mat);
    mesh.castShadow = shadow;
    mesh.receiveShadow = true;
    group.add(mesh);
  };

  // Read the boot params ONCE. Calling parseBootParams() inside a compile hook
  // re-applied the quality preset as a side effect on every program compile.
  const tod = parseBootParams().timeOfDay;
  const sunL = sunDirectionFor(tod);
  const fillLift = skyFillLift(tod);
  // envMapIntensity x1.35 across the kit (grounding pass): the sky probe is
  // the directional half of the shade-side fill, see addShadeFill.
  const plasterMat = factory.standard(plasterRecipe, { envMapIntensity: 0.97, vertexColors: true });
  const roofMat = factory.standard(roofMetalRecipe, { envMapIntensity: 1.42, vertexColors: true });
  const woodMat = factory.standard(woodPlankRecipe, { envMapIntensity: 0.84, vertexColors: true });
  const brickMat = factory.standard(brickRecipe, { envMapIntensity: 0.78, vertexColors: true });
  const strawMat = factory.standard(strawRecipe, { envMapIntensity: 0.97, vertexColors: true });
  // Plaster bakes its render-LOSS field into ORM blue (see plasterRecipe), so it
  // is a plain dielectric: no metalness map, metalness 0.
  plasterMat.metalnessMap = null;
  plasterMat.metalness = 0;
  for (const m of [plasterMat, roofMat, woodMat, brickMat, strawMat]) {
    // Metal keeps a little more of its sheen at range than the dielectrics; it
    // is the one surface in the kit whose whole identity is the highlight.
    addShadeFill(m, sunL, m === roofMat ? 0.62 : 0.74, fillLift, m === plasterMat, m === roofMat);
    // Without this the authored envMapIntensity above is inert: three overwrites
    // it with scene.environmentIntensity for any standard material that has no
    // envMap of its own, so the roof's sheen dial and the glass's sky gradient
    // were both silently pinned at the scene default (see sky.ts skyEnv).
    useSkyEnv(m);
  }

  // Interior shells. UNLIT on purpose: a BackSide plaster shell lit by a 6.0
  // directional key measures the same value as the exterior wall, which is why
  // every aperture read as a rectangle painted on a flat. A basic material
  // cannot brighten, so the opening is always the darkest thing on the facade.
  //
  // The VALUE matters as much as the ordering. The composer runs ACES and then
  // BrightnessContrast at +0.05, i.e. (c - 0.5) * 1.05 + 0.5 on the display
  // value, which clips anything under ~0.024 display to pure black. Scene-linear
  // 0.017 lands at ~0.008 display and was therefore crushed to #000 — which is
  // why every shed doorway and half the barn windows read as cut-out voids with
  // no floor and no falloff rather than as dark rooms. 0.052 clears the clip and
  // measures around 30-40/255 against plaster running 90-200.
  const intWallMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(0.052, 0.047, 0.040),
    side: THREE.BackSide,
    fog: true,
  });
  // Lighter again: this carries boarded-up panes, reveal liners and interior
  // massing, which have to be legible as objects, not just as void.
  const intWoodMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(0.098, 0.084, 0.066),
    fog: true,
  });
  // Glazing: a low-roughness dielectric pane. three's PBR already gives the
  // Schlick fresnel ramp at F0 = 0.04, so what this needs is an env map to ramp
  // TO (useSkyEnv) and enough roughness that the ramp is a gradient rather than
  // a mirror — 0.05 made every pane in the village a hard sky-coloured chip.
  const glassMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0.034, 0.046, 0.058),
    roughness: 0.11,
    metalness: 0.0,
    // Cranked, because a pane's whole read is the sky it reflects. At 0.58
    // opacity the near-black interior shell behind the glass dominated the
    // blend and every window came out as a flat #000 rectangle with a painted
    // white cross. The pane's own specular carries it and the interior shows
    // through as the darker bottom of the gradient.
    //
    // FrontSide: the panes are closed 26 mm boxes, so the near face is a front
    // face. transparent + DoubleSide made three draw the whole island-wide glass
    // batch TWICE per frame (back then front), flagging needsUpdate before each
    // pass: two program-parameter rebuilds and a full uniform re-upload every
    // frame, and every pane blended twice (0.96 coverage, sheen doubled), which
    // is half of why the panes read as painted rectangles. Single blend now,
    // so the opacity is re-tuned up from the 0.80 that was being applied twice.
    envMapIntensity: 2.4,
    transparent: true,
    opacity: 0.86,
    depthWrite: false,
    vertexColors: true,
    side: THREE.FrontSide,
  });
  useSkyEnv(glassMat);
  addGlassSheen(glassMat);

  const mats: Record<PieceCat, THREE.Material> = {
    plaster: plasterMat, roof: roofMat, wood: woodMat, brick: brickMat,
    straw: strawMat, glass: glassMat, intWall: intWallMat, intWood: intWoodMat,
  };
  // Interior shells and glazing never cast: they live inside a volume the
  // exterior already shadows, and shadow-casting glass would go opaque.
  const casts: Record<PieceCat, boolean> = {
    plaster: true, roof: true, wood: true, brick: true,
    straw: true, glass: false, intWall: false, intWood: false,
  };
  for (const cat of PIECE_CATS) addMerged(world[cat], mats[cat], casts[cat]);

  if (props.wires.length > 0) {
    const wireGeo = new THREE.BufferGeometry();
    wireGeo.setAttribute('position', new THREE.Float32BufferAttribute(props.wires, 3));
    // A 1 px hard-black line stays 1 px wide from 20 m to 400 m, so the distant
    // village used to be overlaid with high-contrast scribble. Fogged and lifted
    // to a mid grey-blue, a far span washes into the haze like everything else,
    // and a near one still reads as a wire against the sky.
    const wires = new THREE.LineSegments(
      wireGeo,
      new THREE.LineBasicMaterial({
        color: new THREE.Color(0.115, 0.125, 0.145),
        transparent: true,
        opacity: 0.62,
        fog: true,
        depthWrite: false,
      })
    );
    wires.frustumCulled = false;
    wires.renderOrder = 3;
    group.add(wires);
  }

  // Ground contact skirts. One merged mesh, one draw call.
  if (!new URLSearchParams(location.search).has('nodecal')) {
    const decals = buildContactDecals(casters, hf);
    if (decals) group.add(decals);
  }
  installSunShadowFit(group);

  activeSlabs = floorSlabs;
  return { group, lootSpots, footprints: casters, floorSlabs };
}

/**
 * Three corrections to the standard shading path, all in one compile hook so the
 * five building materials share a single program.
 *
 * 1. SKY IRRADIANCE, not a grey constant. The previous hemisphere weight was
 *    `fn.y * 0.5 + 0.5`, which is exactly 0.5 for EVERY vertical wall, so the
 *    fill collapsed to mix(gnd, sky, 0.5) = (0.183, 0.183, 0.178): a dead
 *    neutral. Measured consequence on the two-storey house in village-street —
 *    lit plaster 192/255, shaded plaster on the SAME building (64,60,51), i.e.
 *    warm-biased when a white wall in shade under a blue sky has to be blue.
 *    A vertical surface sees a bit over half the sky hemisphere and the sky is
 *    far brighter than dry grass, so the weight is radiance-weighted rather than
 *    geometric: 62% sky at fn.y = 0, ramping to 100% on a horizontal top face.
 *
 * 2. AERIAL PERSPECTIVE. Buildings were on the stock FogExp2 path while the
 *    terrain and the vegetation each add a distance in-scatter on top of it, so
 *    a treeline at 220 m sat fully hazed at (143,141,140) while house walls at
 *    the same depth still carried (165,142,126) and their roofs stayed a
 *    saturated red — chroma spread INCREASING with distance, which reads as a
 *    decal layer floating in front of the island. Same fogColor, same quadratic
 *    extinction form, so land, trees and village now converge on one value.
 *
 * 3. SPECULAR ALIASING. Baked normals mip toward flat while roughness mips
 *    independently, so sub-pixel geometry (fence rails, eave trim, well courses,
 *    crate battens) fringes with single-pixel white specular dots. Widening
 *    roughness toward a floor with distance is the cheap stand-in for Toksvig.
 */
/**
 * Schlick rim on the glazing. three's PBR already gives a dielectric fresnel,
 * but at F0 = 0.04 against a PMREM the head-on reflection of a bright sky is
 * ~4% of a dim environment — well under the level that survives the grade — so
 * every pane in the village came out as a flat near-black rectangle with a
 * hand-painted white muntin cross over it. This adds an explicit horizon-sky
 * term that ramps hard toward grazing incidence, multiplied down by the pane's
 * own vertex-colour dirt mask so the cill end stays grimy.
 */
function addGlassSheen(mat: THREE.MeshStandardMaterial): void {
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vPaneN;\nvarying vec3 vPaneW;')
      .replace(
        '#include <beginnormal_vertex>',
        '#include <beginnormal_vertex>\nvPaneN = normalize(mat3(modelMatrix) * objectNormal);'
      )
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nvPaneW = (modelMatrix * vec4(transformed, 1.0)).xyz;'
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nvarying vec3 vPaneN;\nvarying vec3 vPaneW;'
      )
      .replace(
        '#include <opaque_fragment>',
        `#include <opaque_fragment>
        {
          // Reflected-direction sky ramp, not a constant floor: a constant
          // uPaneSky*(0.24 + ...) lifted every pane to the same flat navy (43,55,72)
          // with no gradient. Head-on panes now go dark; each pane carries a
          // ground/horizon/zenith split that moves with the view.
          vec3 pv = normalize(cameraPosition - vPaneW);
          vec3 pn = normalize(vPaneN);
          pn = dot(pn, pv) < 0.0 ? -pn : pn;
          float ndv = clamp(dot(pn, pv), 0.0, 1.0);
          float fres = pow(1.0 - ndv, 4.0);
          vec3 rv = reflect(-pv, pn);
          vec3 skyR = mix(vec3(0.42, 0.43, 0.44), vec3(0.18, 0.24, 0.34), clamp(rv.y * 1.6, 0.0, 1.0));
          vec3 refl = mix(vec3(0.10, 0.09, 0.07), skyR, smoothstep(-0.04, 0.04, rv.y));
          float dirt = clamp(vColor.g, 0.35, 1.0);
          gl_FragColor.rgb += refl * (0.06 + 1.1 * fres) * dirt;
          gl_FragColor.a = clamp(gl_FragColor.a + fres * 0.18, 0.0, 1.0);
        }`
      );
  };
  mat.customProgramCacheKey = () => 'bld-glasssheen-2';
}

function addShadeFill(
  mat: THREE.MeshStandardMaterial, sunL: THREE.Vector3, roughFar: number, lift: number, plasterLoss = false,
  roofGalv = false
): void {
  mat.onBeforeCompile = (shader) => {
    if (plasterLoss) shader.defines = { ...(shader.defines ?? {}), BLD_PLASTER_LOSS: '' };
    if (roofGalv) shader.defines = { ...(shader.defines ?? {}), BLD_ROOF_GALV: '' };
    // Grounding pass (2026-09-06), x2.2 on both stops. Measured on the
    // house-close capture: a plaster wall in shade sat at 0.31 of the lit
    // wall in display bytes and a barrel's shade side at 0.37 of its lit
    // side, against a reference that measures a clear-sky shadow at ~0.60.
    // An in-page sweep put fill x2.3 at 0.46 on the barrel with the lit
    // faces moving under 2%; the rest of the gap is the env raise below.
    // Scaled with the skylight so a ?tod= change moves this lane with the
    // terrain's skyAmbientFor instead of leaving an afternoon fill on a dawn
    // field; identity at the 16:30 review time the numbers were measured at.
    //
    // Review c1 measured shaded plaster at (86,99,105): a cyan cast, against
    // PUBG's neutral-warm shade (R >= B). The sky half was a saturated blue
    // although the PMREM env already supplies the sky's chroma, and the ground
    // half was shadowed dirt where a wall in fact sees the SUNLIT field. Sky is
    // desaturated, the ground term is warm field bounce, and a vertical wall now
    // takes half of each.
    shader.uniforms.uFillSky = { value: new THREE.Color(0.63, 0.67, 0.76).multiplyScalar(lift) };
    shader.uniforms.uFillGnd = { value: new THREE.Color(0.47, 0.40, 0.28).multiplyScalar(lift) };
    shader.uniforms.uSunL = { value: sunL.clone() };
    // Extinction coefficient for the extra in-scatter, quadratic like the
    // terrain's: 1 - exp(-(d*k)^2). At k = 0.0031 a 250 m wall sits ~46% blended
    // before the stock fog adds its own ~16%, and a 450 m one is gone.
    shader.uniforms.uAerial = { value: 0.0031 };
    shader.uniforms.uRoughFar = { value: roughFar };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vFillN;\nvarying vec3 vFillW;\n#ifdef BLD_PLASTER_LOSS\nattribute vec2 aWear;\nvarying vec2 vWear;\n#endif')
      .replace(
        '#include <beginnormal_vertex>',
        '#include <beginnormal_vertex>\nvFillN = normalize(mat3(modelMatrix) * objectNormal);'
      )
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nvFillW = (modelMatrix * vec4(transformed, 1.0)).xyz;\n#ifdef BLD_PLASTER_LOSS\nvWear = aWear;\n#endif'
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vFillN;
        varying vec3 vFillW;
        uniform vec3 uFillSky;
        uniform vec3 uFillGnd;
        uniform vec3 uSunL;
        uniform float uAerial;
        uniform float uRoughFar;
        #ifdef BLD_PLASTER_LOSS
        varying vec2 vWear;
        float bldH(vec2 q) {
          q = fract(q * vec2(0.1031, 0.1030));
          q += dot(q, q.yx + 33.33);
          return fract((q.x + q.y) * q.x);
        }
        float bldVN(vec2 q) {
          vec2 i = floor(q);
          vec2 f = fract(q);
          f = f * f * (3.0 - 2.0 * f);
          return mix(mix(bldH(i), bldH(i + vec2(1.0, 0.0)), f.x),
                     mix(bldH(i + vec2(0.0, 1.0)), bldH(i + vec2(1.0, 1.0)), f.x), f.y);
        }
        #endif`
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        #if defined(BLD_PLASTER_LOSS) && defined(USE_ROUGHNESSMAP)
        float bldLossC = 0.0;
        #endif
        {
          float dCam = length(vFillW - cameraPosition);
          roughnessFactor = mix(roughnessFactor, max(roughnessFactor, uRoughFar),
                                clamp((dCam - 16.0) / 85.0, 0.0, 1.0));
          #if defined(BLD_ROOF_GALV) && defined(USE_COLOR) && defined(USE_ROUGHNESSMAP)
          {
            // Galvanised sheets are the oxide-red recipe under a wide neutralising
            // tint (0.66, 1.95, 3.30): applied to the RUST as well it turned rust
            // olive and deep rust teal (green 'moss' on 40% of roofs). On those
            // roofs the rust (metal < 0.46 in ORM blue) keeps its own albedo and
            // takes only the tint's value.
            float galv = step(2.0 * vColor.r, vColor.b);
            float rustA = clamp((0.46 - texelRoughness.b) / 0.28, 0.0, 1.0) * galv;
            vec3 rawA = diffuseColor.rgb / max(vColor.rgb, vec3(1e-3));
            diffuseColor.rgb = mix(diffuseColor.rgb, rawA * (vColor.r * 1.38), rustA);
          }
          #endif
          #if defined(BLD_PLASTER_LOSS) && defined(USE_ROUGHNESSMAP)
          {
            // Render loss. The world-scale cluster gate and the loss offset are
            // BAKED per vertex (wearAttr: aWear.x gate, aWear.y offset); ORM blue
            // carries the tiling loss field (already fetched as texelRoughness:
            // no extra sampler). Nothing below runs outside a cluster.
            float gate = vWear.x;
            if (gate > 0.002) {
              vec3 nA = abs(normalize(vFillN));
              float hW = nA.x > nA.z ? vFillW.z : vFillW.x;   // along the wall
              float dW = nA.x > nA.z ? vFillW.x : vFillW.z;   // wall plane
              float m = texelRoughness.b + vWear.y;
              float lossC = smoothstep(0.42, 0.64, m);
              bldLossC = lossC * gate;
              float lossD = smoothstep(0.64, 0.86, m) * gate;
              float lip = smoothstep(0.24, 0.42, m) * (1.0 - lossC) * gate;
              float vb = 1.0;
              #ifdef USE_COLOR
              vb = dot(vColor.rgb, vec3(0.3333));
              #endif
              // Scratch coat: grey-buff lime render at ~0.58 of the LOCAL finish
              // value, not the chocolate that read as spots printed on the wall
              // (an absolute grey-buff came out lighter than the dirty finish).
              float fLum = dot(diffuseColor.rgb, vec3(0.3333));
              diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1.11, 1.0, 0.81) * fLum * 0.58, bldLossC);
              if (lossD > 0.001) {
                // Brick behind, coursed in WORLD space: 0.225 x 0.065 m, half-bond.
                vec2 bq = vec2(hW / 0.225, vFillW.y / 0.065);
                bq.x += mod(floor(bq.y), 2.0) * 0.5;
                vec2 bf = fract(bq);
                float bBody = smoothstep(0.0, 0.06, bf.x) * smoothstep(1.0, 0.94, bf.x)
                            * smoothstep(0.0, 0.16, bf.y) * smoothstep(1.0, 0.84, bf.y);
                bBody = mix(bBody, 0.78, clamp((dCam - 18.0) / 30.0, 0.0, 1.0));
                float bId = bldH(floor(bq) + dW * 3.1);
                vec3 brickL = mix(vec3(0.089, 0.030, 0.018), vec3(0.147, 0.069, 0.042), bId);
                brickL = mix(vec3(0.181, 0.162, 0.141), brickL, bBody);
                diffuseColor.rgb = mix(diffuseColor.rgb, brickL * vb, lossD);
              }
              diffuseColor.rgb *= 1.0 - lip * 0.22;
              roughnessFactor = min(1.0, roughnessFactor + bldLossC * 0.06);
            }
            // Rain streaks: 6-8 cm runs ~1 m long, only in some 45 cm bays, and
            // only within 85 m (the bay hash runs first; the noise only in a bay).
            if (dCam < 85.0) {
              vec3 nB = abs(normalize(vFillN));
              float hS = nB.x > nB.z ? vFillW.z : vFillW.x;
              float dS = nB.x > nB.z ? vFillW.x : vFillW.z;
              float colId = floor(hS / 0.45);
              float colOn = step(0.64, bldH(vec2(colId, floor(dS * 2.0) + 0.5)));
              if (colOn > 0.5) {
                float stN = bldVN(vec2(hS * 14.0, vFillW.y * 0.9 + colId * 3.1));
                float streak = smoothstep(0.55, 0.85, stN) * (1.0 - clamp((dCam - 45.0) / 40.0, 0.0, 1.0));
                diffuseColor.rgb *= 1.0 - streak * 0.18;
                roughnessFactor -= streak * 0.06;
              }
            }
          }
          #endif
        }`
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        #if defined(BLD_PLASTER_LOSS) && defined(USE_ROUGHNESSMAP)
        {
          // The lost render sits ~3.5 mm BEHIND the finish: bump the shading normal
          // off the loss mask (three's perturbNormalArb, height = -3.5 mm * loss;
          // 6 mm lit every lower rim sky-blue and the patches read as pale chips),
          // so the top edge of each patch turns down and self-shadows. Derivatives
          // stay in uniform control flow (bldLossC is 0 outside a cluster).
          vec2 dHl = vec2(dFdx(bldLossC), dFdy(bldLossC)) * -0.0035;
          vec3 sXl = dFdx(-vViewPosition);
          vec3 sYl = dFdy(-vViewPosition);
          vec3 R1l = cross(sYl, normal);
          vec3 R2l = cross(normal, sXl);
          float fDl = dot(sXl, R1l) * faceDirection;
          vec3 gVl = sign(fDl) * (dHl.x * R1l + dHl.y * R2l);
          normal = normalize(abs(fDl) * normal - gVl);
        }
        #endif`
      )
      .replace(
        '#include <opaque_fragment>',
        `#include <opaque_fragment>
        {
          vec3 fn = normalize(vFillN);
          float up = 0.5 + 0.5 * fn.y;
          float away = 1.0 - clamp(dot(fn, uSunL), 0.0, 1.0);
          vec3 fill = mix(uFillGnd, uFillSky, up) * (0.38 + 0.62 * away);
          // The floor term matters more than the albedo term: scaling purely by
          // diffuseColor leaves dark materials (weathered plank, rusted drum)
          // below the level where anything survives the grade, which is why a
          // log pile and a barrel measured 2/255 while the plaster beside them
          // read fine. Part albedo-proportional, part flat, so a shaded surface
          // keeps its material identity and still exists.
          //
          // The flat floor is scaled by the vertex-colour band (eave soot,
          // contact, damp) and both halves by the ORM ambient occlusion. Unbanded,
          // the floor was ~45% of the fill in shade, diluting the eave band to
          // 0.58 of the open wall and keeping the baked AO out of the shade side
          // entirely: shaded walls read as one flat cyan-grey wash.
          float fillBand = 1.0;
          #ifdef USE_COLOR
          fillBand = clamp(dot(vColor.rgb, vec3(0.3333)), 0.3, 1.1);
          #endif
          float fillAO = 1.0;
          #ifdef USE_AOMAP
          fillAO = ambientOcclusion;
          #endif
          // The floor now follows the albedo's HUE (lifted to a minimum value),
          // not a flat grey: a flat floor let the fill's colour win on every
          // dark surface, so shaded wood went navy and the shed (40,41,47).
          // c2 pass 1 measured shaded plaster at 0.44 of lit with B/R 0.71
          // (warmer than the lit face): floor x0.65 -> x0.82, ground term cooled.
          float dLum = max(dot(diffuseColor.rgb, vec3(0.3333)), 1e-3);
          vec3 floorC = diffuseColor.rgb * max(1.0, 0.10 / dLum);
          gl_FragColor.rgb += (diffuseColor.rgb * 0.58 + floorC * 0.82 * fillBand) * fill * fillAO;
        }`
      )
      .replace(
        '#include <fog_fragment>',
        `#include <fog_fragment>
        #ifdef USE_FOG
        {
          float dAp = length(vFillW - cameraPosition) * uAerial;
          float ap = 1.0 - exp(-dAp * dAp);
          gl_FragColor.rgb = mix(gl_FragColor.rgb, fogColor, clamp(ap, 0.0, 0.88));
        }
        #endif`
      );
  };
  mat.customProgramCacheKey = () =>
    (plasterLoss ? 'bld-shadefill-7-loss' : roofGalv ? 'bld-shadefill-7-galv' : 'bld-shadefill-7');
}
