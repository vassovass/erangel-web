import * as THREE from 'three';
import type { Heightfield } from '../gen/terraingen';

// Lightweight deterministic physics: analytic heightfield ground + static AABB
// colliders (buildings/props) + dynamic capsule targets (bots/player). Chosen
// over Rapier deliberately: kinematic FPS movement and raycast ballistics need
// exactness and low CPU, not rigid-body simulation (ruling logged 2026-08-04).

export interface GroundSample {
  height: number;
  slope: number;
}

export interface RayHit {
  point: THREE.Vector3;
  normal: THREE.Vector3;
  distance: number;
  kind: 'terrain' | 'box' | 'capsule';
  /** Registered id of the box/capsule hit, -1 for terrain. */
  id: number;
  /** User tag carried by the collider (e.g. 'building', 'bot:3', 'head:3'). */
  tag: string;
}

export interface BoxCollider {
  id: number;
  min: THREE.Vector3;
  max: THREE.Vector3;
  tag: string;
}

export interface CapsuleTarget {
  id: number;
  /** Foot position (bottom of capsule). */
  pos: THREE.Vector3;
  radius: number;
  height: number;
  tag: string;
  /** Head sphere for headshot detection. */
  headRadius: number;
  /**
   * Head sphere centre relative to `pos` (world axes), or null for the legacy
   * sphere at the capsule top. Bots set it from the RENDERED, per-bot-scaled
   * head (charactergen headCentre), so a round that hits the drawn head scores
   * a headshot and one through the neck/collar does not (xint, char-m1).
   */
  headOff: THREE.Vector3 | null;
  enabled: boolean;
}

/** Broadphase cell edge, metres (XZ). ~3,300 static boxes over a 1.2 km island. */
const CELL = 16;
/** Capsule sphere stack, metres above the feet (foot, mid, head). */
const SPHERE_OFFSETS = [0.35, 0.95, 1.55];
/** Scratch broadphase result for moveCapsule (never held across calls). */
const _near: number[] = [];

/**
 * Uniform XZ grid over the static boxes. Built lazily on the first query after
 * the last addBox, so the lanes that register colliders (vegetation, buildings)
 * need no changes. Each cell lists insertion indices in ascending order.
 */
interface BoxGrid {
  x0: number;
  z0: number;
  nx: number;
  nz: number;
  cells: (number[] | undefined)[];
}

export class PhysicsWorld {
  private boxes: BoxCollider[] = [];
  private capsules = new Map<number, CapsuleTarget>();
  private nextId = 1;
  private grid: BoxGrid | null = null;
  /** Per-box visit stamp, so a box spanning several cells is tested once per query. */
  private stamp = new Uint32Array(0);
  private query = 0;
  /** Distance of the last rayBoxes hit. */
  private boxT = 0;

  constructor(readonly hf: Heightfield) {}

  addBox(min: THREE.Vector3, max: THREE.Vector3, tag = 'box'): number {
    const id = this.nextId++;
    this.boxes.push({ id, min: min.clone(), max: max.clone(), tag });
    this.grid = null;
    return id;
  }

  private buildGrid(): BoxGrid {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const b of this.boxes) {
      if (b.min.x < x0) x0 = b.min.x;
      if (b.min.z < z0) z0 = b.min.z;
      if (b.max.x > x1) x1 = b.max.x;
      if (b.max.z > z1) z1 = b.max.z;
    }
    if (!(x1 >= x0)) { x0 = 0; z0 = 0; x1 = 1; z1 = 1; }
    const nx = Math.max(1, Math.ceil((x1 - x0) / CELL) + 1);
    const nz = Math.max(1, Math.ceil((z1 - z0) / CELL) + 1);
    const cells: (number[] | undefined)[] = new Array(nx * nz);
    for (let i = 0; i < this.boxes.length; i++) {
      const b = this.boxes[i];
      const ix0 = Math.floor((b.min.x - x0) / CELL), ix1 = Math.floor((b.max.x - x0) / CELL);
      const iz0 = Math.floor((b.min.z - z0) / CELL), iz1 = Math.floor((b.max.z - z0) / CELL);
      for (let iz = iz0; iz <= iz1; iz++) {
        for (let ix = ix0; ix <= ix1; ix++) {
          const k = ix + iz * nx;
          let cell = cells[k];
          if (!cell) cells[k] = cell = [];
          cell.push(i);
        }
      }
    }
    if (this.stamp.length < this.boxes.length) this.stamp = new Uint32Array(this.boxes.length);
    this.grid = { x0, z0, nx, nz, cells };
    return this.grid;
  }

  private nextQuery(): number {
    this.query = (this.query + 1) >>> 0;
    if (this.query === 0) {
      this.stamp.fill(0);
      this.query = 1;
    }
    return this.query;
  }

  /**
   * Indices of every box whose XZ cells overlap [x0,x1]x[z0,z1], in ascending
   * insertion order, written into `out`.
   */
  private boxesNear(x0: number, z0: number, x1: number, z1: number, out: number[]): number[] {
    out.length = 0;
    const g = this.grid ?? this.buildGrid();
    const ix0 = Math.max(0, Math.floor((x0 - g.x0) / CELL));
    const iz0 = Math.max(0, Math.floor((z0 - g.z0) / CELL));
    const ix1 = Math.min(g.nx - 1, Math.floor((x1 - g.x0) / CELL));
    const iz1 = Math.min(g.nz - 1, Math.floor((z1 - g.z0) / CELL));
    if (ix0 > ix1 || iz0 > iz1) return out;
    const q = this.nextQuery();
    let filled = 0;
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const cell = g.cells[ix + iz * g.nx];
        if (!cell) continue;
        filled++;
        for (let k = 0; k < cell.length; k++) {
          const i = cell[k];
          if (this.stamp[i] === q) continue;
          this.stamp[i] = q;
          out.push(i);
        }
      }
    }
    // Several cells interleave their lists; restore insertion order so every
    // order-dependent consumer behaves exactly as the old linear walk did.
    if (filled > 1) out.sort((a, b) => a - b);
    return out;
  }

  addCapsule(pos: THREE.Vector3, radius: number, height: number, tag: string, headRadius = 0.16): number {
    const id = this.nextId++;
    this.capsules.set(id, { id, pos: pos.clone(), radius, height, tag, headRadius, headOff: null, enabled: true });
    return id;
  }

  /**
   * Move the head sphere to `off` (relative to the capsule's foot position,
   * world axes; copied) with radius `radius`. null restores the legacy sphere
   * at the capsule top.
   */
  setCapsuleHead(id: number, off: THREE.Vector3 | null, radius?: number): void {
    const c = this.capsules.get(id);
    if (!c) return;
    if (off) {
      if (c.headOff) c.headOff.copy(off);
      else c.headOff = off.clone();
    } else c.headOff = null;
    if (radius !== undefined) c.headRadius = radius;
  }

  /** Foot height of a capsule, or null if it does not exist. Damage zones are
   *  banded from here, not from the terrain under the hit: a body standing on a
   *  building floor has its feet above hf.height (integration review int-01). */
  capsuleFootY(id: number): number | null {
    return this.capsules.get(id)?.pos.y ?? null;
  }

  /** `height` (optional) follows the stance: a crouched body is a shorter target. */
  updateCapsule(id: number, pos: THREE.Vector3, enabled = true, height?: number): void {
    const c = this.capsules.get(id);
    if (c) {
      c.pos.copy(pos);
      c.enabled = enabled;
      if (height !== undefined) c.height = Math.max(c.radius * 2, height);
    }
  }

  removeCapsule(id: number): void {
    this.capsules.delete(id);
  }

  /** First collider carrying a tag — test hook for the solidity probe. */
  firstBox(tag: string): BoxCollider | undefined {
    return this.boxes.find((b) => b.tag === tag);
  }

  /** Every collider carrying a tag (read-only; the vegetation mask's input). */
  boxesWithTag(tag: string): readonly BoxCollider[] {
    return this.boxes.filter((b) => b.tag === tag);
  }

  ground(x: number, z: number): GroundSample {
    return { height: this.hf.height(x, z), slope: this.hf.slope(x, z) };
  }

  /**
   * Kinematic capsule move with wall slide against AABBs, step limit against
   * terrain, and ground snap. Returns new position and grounded flag.
   * pos is the FOOT position; vertical motion handled via vy.
   */
  moveCapsule(
    pos: THREE.Vector3,
    delta: THREE.Vector3,
    vy: number,
    dt: number,
    radius: number,
    maxStep = 0.55
  ): { pos: THREE.Vector3; vy: number; grounded: boolean; blocked: boolean; onTerrain: boolean } {
    const out = pos.clone();
    let blocked = false;
    // One broadphase gather covers both axes and the roof pass: everything the
    // capsule could touch anywhere along this step.
    const reach = radius + 0.05;
    const near = this.boxesNear(
      pos.x + Math.min(0, delta.x) - reach,
      pos.z + Math.min(0, delta.z) - reach,
      pos.x + Math.max(0, delta.x) + reach,
      pos.z + Math.max(0, delta.z) + reach,
      _near
    );

    // Horizontal, axis-separated for cheap sliding (x then z).
    for (let a = 0; a < 2; a++) {
      const d = a === 0 ? delta.x : delta.z;
      if (d === 0) continue;
      const tx = a === 0 ? out.x + d : out.x;
      const tz = a === 0 ? out.z : out.z + d;
      // Terrain step limit: refuse ascents steeper than maxStep per move.
      const hHere = this.hf.height(out.x, out.z);
      const hThere = this.hf.height(tx, tz);
      if (hThere - Math.max(out.y, hHere) > maxStep) {
        blocked = true;
        continue;
      }
      // AABB test at foot + mid + head heights.
      if (this.capsuleVsBoxes(near, tx, out.y, tz, radius)) {
        blocked = true;
        continue;
      }
      out.x = tx;
      out.z = tz;
    }

    // Vertical.
    let grounded = false;
    // True only when the capsule ends the move resting on the analytic
    // heightfield itself (out.y === hf.height), never on a box top. The bot
    // presentation keys its rendered-ground snap on this, for free.
    let onTerrain = false;
    let newVy = vy - 22 * dt; // gravity, slightly heavy for FPS snap
    out.y += newVy * dt;
    const groundH = this.hf.height(out.x, out.z);
    if (out.y <= groundH) {
      out.y = groundH;
      newVy = 0;
      grounded = true;
    }
    // Within 3 cm of the curve counts as on the terrain. moveCapsule has no
    // ground stick, so a bot walking DOWNHILL micro-falls a few mm above the
    // curve on ~16% of ticks; keying on the exact clamp flickered the rendered
    // ground snap on and off at tick rate (sim-c2 audit). groundH is already
    // computed, so this costs nothing. A box top below still overrides it.
    onTerrain = out.y - groundH < 0.03;
    // Box roofs/floors: stand on boxes whose top is under our feet.
    for (let k = 0; k < near.length; k++) {
      const b = this.boxes[near[k]];
      if (
        out.x + radius > b.min.x && out.x - radius < b.max.x &&
        out.z + radius > b.min.z && out.z - radius < b.max.z
      ) {
        const top = b.max.y;
        if (vy <= 0 && out.y <= top && pos.y >= top - 0.3) {
          out.y = top;
          newVy = 0;
          grounded = true;
          onTerrain = false;
        }
      }
    }

    return { pos: out, vy: newVy, grounded, blocked, onTerrain };
  }

  private capsuleVsBoxes(near: number[], fx: number, fy: number, fz: number, radius: number): boolean {
    const r2 = radius * radius;
    for (let k = 0; k < near.length; k++) {
      const b = this.boxes[near[k]];
      // A box whose top is at or below the feet is the floor being stood on,
      // not a wall: its lowest test sphere (foot+0.35, r~0.37) overlapped it
      // and blocked both horizontal axes on every box top.
      if (b.max.y <= fy + 0.02) continue;
      const cx = Math.max(b.min.x, Math.min(fx, b.max.x));
      const cz = Math.max(b.min.z, Math.min(fz, b.max.z));
      const dx = fx - cx, dz = fz - cz;
      const dxz = dx * dx + dz * dz;
      if (dxz >= r2) continue;
      // Cheap: treat capsule as a vertical stack of 3 spheres.
      for (let s = 0; s < SPHERE_OFFSETS.length; s++) {
        const cy = fy + SPHERE_OFFSETS[s];
        const dy = cy - Math.max(b.min.y, Math.min(cy, b.max.y));
        if (dxz + dy * dy < r2) return true;
      }
    }
    return false;
  }

  /**
   * Nearest box along the ray within `limit`, walking the grid cell by cell
   * in XZ. Returns the box index or -1; the distance is left in `this.boxT`.
   */
  private rayBoxes(o: THREE.Vector3, d: THREE.Vector3, limit: number): number {
    const g = this.grid ?? this.buildGrid();
    const gx1 = g.x0 + g.nx * CELL;
    const gz1 = g.z0 + g.nz * CELL;
    // Clip the ray's XZ projection to the grid rectangle.
    let t0 = 0;
    let t1 = limit;
    if (d.x !== 0) {
      let a = (g.x0 - o.x) / d.x, b = (gx1 - o.x) / d.x;
      if (a > b) { const s = a; a = b; b = s; }
      if (a > t0) t0 = a;
      if (b < t1) t1 = b;
    } else if (o.x < g.x0 || o.x >= gx1) return -1;
    if (d.z !== 0) {
      let a = (g.z0 - o.z) / d.z, b = (gz1 - o.z) / d.z;
      if (a > b) { const s = a; a = b; b = s; }
      if (a > t0) t0 = a;
      if (b < t1) t1 = b;
    } else if (o.z < g.z0 || o.z >= gz1) return -1;
    if (t0 > t1) return -1;

    const px = o.x + d.x * t0;
    const pz = o.z + d.z * t0;
    let ix = Math.min(g.nx - 1, Math.max(0, Math.floor((px - g.x0) / CELL)));
    let iz = Math.min(g.nz - 1, Math.max(0, Math.floor((pz - g.z0) / CELL)));
    const stepX = d.x > 0 ? 1 : d.x < 0 ? -1 : 0;
    const stepZ = d.z > 0 ? 1 : d.z < 0 ? -1 : 0;
    let tMaxX = stepX > 0 ? (g.x0 + (ix + 1) * CELL - o.x) / d.x : stepX < 0 ? (g.x0 + ix * CELL - o.x) / d.x : Infinity;
    let tMaxZ = stepZ > 0 ? (g.z0 + (iz + 1) * CELL - o.z) / d.z : stepZ < 0 ? (g.z0 + iz * CELL - o.z) / d.z : Infinity;
    const tDX = stepX !== 0 ? CELL / Math.abs(d.x) : Infinity;
    const tDZ = stepZ !== 0 ? CELL / Math.abs(d.z) : Infinity;

    const q = this.nextQuery();
    let best = -1;
    let bestT = limit;
    for (;;) {
      const cell = g.cells[ix + iz * g.nx];
      if (cell) {
        for (let k = 0; k < cell.length; k++) {
          const i = cell[k];
          if (this.stamp[i] === q) continue;
          this.stamp[i] = q;
          const b = this.boxes[i];
          const t = rayVsAabb(o, d, b.min, b.max, bestT);
          // Equal distance: the later-inserted box wins, as in the old walk.
          if (t !== null && (best < 0 || t < bestT || i > best)) {
            bestT = t;
            best = i;
          }
        }
      }
      const exit = Math.min(tMaxX, tMaxZ);
      // Anything in a later cell is at least `exit` away.
      if (best >= 0 && bestT <= exit) break;
      if (exit > t1) break;
      if (tMaxX < tMaxZ) {
        ix += stepX;
        tMaxX += tDX;
        if (ix < 0 || ix >= g.nx) break;
      } else {
        iz += stepZ;
        tMaxZ += tDZ;
        if (iz < 0 || iz >= g.nz) break;
      }
    }
    this.boxT = bestT;
    return best;
  }

  /** Nearest hit along a ray against terrain, boxes and capsule targets. */
  raycast(origin: THREE.Vector3, dir: THREE.Vector3, maxDist: number, skipCapsuleId = -1): RayHit | null {
    // Scalars until the very end: one result object per call, none per test.
    const terr = this.raycastTerrain(origin, dir, maxDist);
    let bestT = terr ? terr.distance : maxDist;

    const bi = this.boxes.length > 0 ? this.rayBoxes(origin, dir, bestT) : -1;
    if (bi >= 0) bestT = this.boxT;

    let cap: CapsuleTarget | null = null;
    let head = false;
    for (const c of this.capsules.values()) {
      if (!c.enabled || c.id === skipCapsuleId) continue;
      // Head sphere first (higher priority at equal distance).
      const ho = c.headOff;
      const hx = ho ? c.pos.x + ho.x : c.pos.x;
      const hy = ho ? c.pos.y + ho.y : c.pos.y + c.height - c.headRadius;
      const hz = ho ? c.pos.z + ho.z : c.pos.z;
      const th = rayVsSphere(origin, dir, hx, hy, hz, c.headRadius, bestT);
      if (th !== null) {
        bestT = th;
        cap = c;
        head = true;
        continue;
      }
      // The body cylinder's hit band ends where the head sphere takes over.
      // Legacy: h - r, the bottom of the old top sphere. With a drawn-head
      // sphere the band runs up to half a radius into it, so the neck and
      // shoulders (1.36-1.56 m, which the old 0.16 m sphere happened to
      // cover) are never a gap a round passes through (xint headProbe).
      // Review-1: the band stops at the shoulder line, two head radii under
      // the drawn head centre (1.44 m standing at scale 1, the deltoid tops),
      // since a full 0.36 m cylinder up to the jaw scored air beside the neck
      // as chest. Head-relative, not 0.86 h: a crouched capsule (h 1.47) put
      // 0.86 h at a crouched bot's jaw (c2 combat-test jaw probe). The neck
      // itself is one thin sphere under the head, tagged body.
      // top = max(h - r, head - 2 hr). Crouched bot at scale s: h = 1.47 s,
      // r 0.36, hr 0.12 s, drawn head 1.32-1.45 m, so the band tops out at
      // 1.00-1.21 m against a jaw (head - 0.06 s) of 1.26-1.39 m: >= 0.17 m clear.
      const top = ho ? Math.max(c.height - c.radius, ho.y - c.headRadius * 2) : c.height - c.radius;
      const tb = rayVsVerticalCapsule(origin, dir, c.pos, c.radius, top, bestT);
      if (tb !== null) {
        bestT = tb;
        cap = c;
        head = false;
      }
      if (ho) {
        const nr = c.headRadius * 0.71; // ~0.085 m at scale 1 (head 0.12)
        const tn = rayVsSphere(origin, dir, hx, hy - c.headRadius - 0.035, hz, nr, bestT);
        if (tn !== null) {
          bestT = tn;
          cap = c;
          head = false;
        }
      }
    }

    if (cap) {
      const point = origin.clone().addScaledVector(dir, bestT);
      const ho = cap.headOff;
      const normal = head
        ? ho
          ? new THREE.Vector3(point.x - cap.pos.x - ho.x, point.y - cap.pos.y - ho.y, point.z - cap.pos.z - ho.z).normalize()
          : new THREE.Vector3(point.x - cap.pos.x, point.y - (cap.pos.y + cap.height - cap.headRadius), point.z - cap.pos.z).normalize()
        : new THREE.Vector3(point.x - cap.pos.x, 0, point.z - cap.pos.z).normalize();
      return { point, normal, distance: bestT, kind: 'capsule', id: cap.id, tag: head ? `head:${cap.tag}` : cap.tag };
    }
    if (bi >= 0) {
      const b = this.boxes[bi];
      const point = origin.clone().addScaledVector(dir, bestT);
      return { point, normal: aabbNormal(point, b), distance: bestT, kind: 'box', id: b.id, tag: b.tag };
    }
    return terr;
  }

  private raycastTerrain(origin: THREE.Vector3, dir: THREE.Vector3, maxDist: number): RayHit | null {
    // March then bisect. Step adapts: fine near, coarse far.
    let prevT = 0;
    let prevAbove = origin.y - this.hf.height(origin.x, origin.z) > 0;
    if (!prevAbove) {
      return { point: origin.clone(), normal: new THREE.Vector3(0, 1, 0), distance: 0, kind: 'terrain', id: -1, tag: 'terrain' };
    }
    // March, and always finish with a sample AT maxDist: the old loop stopped
    // at the last whole step, leaving up to 1.2 m (4 m past 60 m) of every ray
    // unchecked, so a bullet's next tick began underground.
    if (!(maxDist > 0)) return null;
    let last = false;
    for (let t = Math.min(1.2, maxDist); ; t = Math.min(maxDist, t + (t < 60 ? 1.2 : 4))) {
      if (t >= maxDist) last = true;
      const x = origin.x + dir.x * t;
      const y = origin.y + dir.y * t;
      const z = origin.z + dir.z * t;
      const above = y - this.hf.height(x, z) > 0;
      if (!above) {
        // Bisect between prevT and t.
        let lo = prevT, hi = t;
        for (let i = 0; i < 8; i++) {
          const mid = (lo + hi) / 2;
          const my = origin.y + dir.y * mid;
          if (my - this.hf.height(origin.x + dir.x * mid, origin.z + dir.z * mid) > 0) lo = mid;
          else hi = mid;
        }
        const hitT = (lo + hi) / 2;
        const px = origin.x + dir.x * hitT;
        const pz = origin.z + dir.z * hitT;
        const n = this.hf.normal(px, pz);
        return {
          point: new THREE.Vector3(px, this.hf.height(px, pz), pz),
          normal: new THREE.Vector3(n[0], n[1], n[2]),
          distance: hitT,
          kind: 'terrain',
          id: -1,
          tag: 'terrain',
        };
      }
      prevT = t;
      prevAbove = above;
      if (last) break;
    }
    return null;
  }
}

function rayVsAabb(o: THREE.Vector3, d: THREE.Vector3, min: THREE.Vector3, max: THREE.Vector3, maxDist: number): number | null {
  let tmin = 0;
  let tmax = maxDist;
  // Unrolled per axis: no per-call key array, no keyed loads.
  let inv = 1 / d.x;
  let t0 = (min.x - o.x) * inv;
  let t1 = (max.x - o.x) * inv;
  if (inv < 0) { const tmp = t0; t0 = t1; t1 = tmp; }
  tmin = Math.max(tmin, t0);
  tmax = Math.min(tmax, t1);
  if (tmin > tmax) return null;
  inv = 1 / d.y;
  t0 = (min.y - o.y) * inv;
  t1 = (max.y - o.y) * inv;
  if (inv < 0) { const tmp = t0; t0 = t1; t1 = tmp; }
  tmin = Math.max(tmin, t0);
  tmax = Math.min(tmax, t1);
  if (tmin > tmax) return null;
  inv = 1 / d.z;
  t0 = (min.z - o.z) * inv;
  t1 = (max.z - o.z) * inv;
  if (inv < 0) { const tmp = t0; t0 = t1; t1 = tmp; }
  tmin = Math.max(tmin, t0);
  tmax = Math.min(tmax, t1);
  if (tmin > tmax) return null;
  return tmin > 0.001 ? tmin : null;
}

function aabbNormal(p: THREE.Vector3, b: BoxCollider): THREE.Vector3 {
  const eps = 0.02;
  if (Math.abs(p.x - b.min.x) < eps) return new THREE.Vector3(-1, 0, 0);
  if (Math.abs(p.x - b.max.x) < eps) return new THREE.Vector3(1, 0, 0);
  if (Math.abs(p.y - b.min.y) < eps) return new THREE.Vector3(0, -1, 0);
  if (Math.abs(p.y - b.max.y) < eps) return new THREE.Vector3(0, 1, 0);
  if (Math.abs(p.z - b.min.z) < eps) return new THREE.Vector3(0, 0, -1);
  return new THREE.Vector3(0, 0, 1);
}

function rayVsSphere(o: THREE.Vector3, d: THREE.Vector3, cx: number, cy: number, cz: number, r: number, maxDist: number): number | null {
  const ox = o.x - cx, oy = o.y - cy, oz = o.z - cz;
  const b = ox * d.x + oy * d.y + oz * d.z;
  const cc = ox * ox + oy * oy + oz * oz - r * r;
  const disc = b * b - cc;
  if (disc < 0) return null;
  const t = -b - Math.sqrt(disc);
  return t > 0.001 && t < maxDist ? t : null;
}

function rayVsVerticalCapsule(o: THREE.Vector3, d: THREE.Vector3, foot: THREE.Vector3, r: number, top: number, maxDist: number): number | null {
  // Infinite cylinder test clamped to [foot, foot + top]; the head sphere is
  // tested separately by the caller, plus a bottom sphere.
  const ox = o.x - foot.x, oz = o.z - foot.z;
  const a = d.x * d.x + d.z * d.z;
  if (a > 1e-8) {
    const b = ox * d.x + oz * d.z;
    const c = ox * ox + oz * oz - r * r;
    const disc = b * b - a * c;
    if (disc >= 0) {
      const t = (-b - Math.sqrt(disc)) / a;
      if (t > 0.001 && t < maxDist) {
        const y = o.y + d.y * t;
        if (y >= foot.y && y <= foot.y + top) return t;
      }
    }
  }
  // Review-1: a steep ray enters through an end disc, not the side, and the
  // old test only had a bottom sphere after the side: centre-mass shots from
  // 15+ degrees above passed straight through. Closed cylinder: both discs
  // (the bottom sphere sat wholly inside the band, so the bottom disc
  // replaces it). Scalar, no allocation. The nearest valid crossing is the
  // entry: a disc crossing that is an exit always has an earlier entry.
  let best = -1;
  if (d.y !== 0) {
    const r2 = r * r;
    let t = (foot.y + top - o.y) / d.y;
    if (t > 0.001 && t < maxDist) {
      const px = ox + d.x * t, pz = oz + d.z * t;
      if (px * px + pz * pz <= r2) best = t;
    }
    t = (foot.y - o.y) / d.y;
    if (t > 0.001 && t < maxDist && (best < 0 || t < best)) {
      const px = ox + d.x * t, pz = oz + d.z * t;
      if (px * px + pz * pz <= r2) best = t;
    }
  }
  return best > 0 ? best : null;
}
