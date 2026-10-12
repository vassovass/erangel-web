import * as THREE from 'three';
import { chestOf, eyeOf, type AiContext, type Combatant } from './types';
import type { BotProfile } from './profiles';
import { losClear, terrainBlocks } from './los';

// What a bot knows, and how stale it is.
//
// The rule that makes bot-vs-bot fights fair — and makes losing to one feel
// fair — is that there is exactly ONE perception path. A bot learns about the
// player the same way it learns about another bot: view cone, range, a real
// line-of-sight ray, hearing, and being shot. Nothing here reads a position it
// has not earned.

export interface TargetMemory {
  cid: number;
  /** Refreshed by rays; goes stale (false) if nothing confirms it. */
  visible: boolean;
  /** Sim time of the last confirmed sighting. */
  lastSeenT: number;
  lastSeenPos: THREE.Vector3;
  lastSeenVel: THREE.Vector3;
  /** Sim time this perception last spent a ray on this target. */
  checkedT: number;
  /** Sim time continuous sight began — drives reaction and aim settling. */
  contactT: number;
  /** Sim time a check last came back NOT seen (terrain or ray blocked). */
  blockedT: number;
  /** 0..1. Reaches 1 after `reactionS` of sight; the trigger unlocks at 1. */
  awareness: number;
  /** Decaying total of damage received from this target. */
  damage: number;
  damageT: number;
  /** Last audible cue and where it seemed to come from. */
  heardT: number;
  heardPos: THREE.Vector3;
}

const PERCEPTION_DT = [0.25, 0.4, 0.7];

/**
 * How long an unconfirmed sighting stays "visible". Never shorter than one
 * perception period plus a margin: at LOD2 the 0.7 s tick outran a fixed 0.5 s
 * window, so every tick cleared the flag, the ray set it again and contactT was
 * re-stamped, and aim never settled for a bot far from the camera.
 */
function staleAfter(lod: number): number {
  return Math.max(0.5, PERCEPTION_DT[Math.min(lod, PERCEPTION_DT.length - 1)] + 0.1);
}

/** Ground profiles (terrainBlocks) one perception tick may spend. */
const MAX_PROFILES = 4;

/**
 * Where the bot believes the threat is. A target known only by ear has no
 * sighting (lastSeenPos is still the origin from newMemory), so the freshest
 * cue wins: the heard bearing when it is newer than the last sighting.
 */
export function threatPos(mem: TargetMemory): THREE.Vector3 {
  return mem.heardT > mem.lastSeenT ? mem.heardPos : mem.lastSeenPos;
}

function newMemory(cid: number): TargetMemory {
  return {
    cid,
    visible: false,
    lastSeenT: -999,
    lastSeenPos: new THREE.Vector3(),
    lastSeenVel: new THREE.Vector3(),
    checkedT: -999,
    contactT: -999,
    blockedT: -999,
    awareness: 0,
    damage: 0,
    damageT: -999,
    heardT: -999,
    heardPos: new THREE.Vector3(),
  };
}

const _self = new THREE.Vector3();
const _tgt = new THREE.Vector3();
const _tgtHead = new THREE.Vector3();

interface Candidate {
  c: Combatant;
  mem: TargetMemory;
  dist: number;
  priority: number;
}

export class Perception {
  readonly memory = new Map<number, TargetMemory>();
  private clock: number;
  private candidates: Candidate[] = [];
  /** Reused candidate records: perception runs for every bot several times a second. */
  private pool: Candidate[] = [];
  /** Diagnostics. */
  raysThisTick = 0;

  constructor(stagger: number) {
    // Stagger the 4Hz perception tick across bots so fifteen of them never
    // land their rays on the same frame.
    this.clock = stagger * PERCEPTION_DT[0];
  }

  get(cid: number): TargetMemory | undefined {
    return this.memory.get(cid);
  }

  ensure(cid: number): TargetMemory {
    let m = this.memory.get(cid);
    if (!m) {
      m = newMemory(cid);
      this.memory.set(cid, m);
    }
    return m;
  }

  /** A shot, footstep or explosion heard from roughly `pos`. */
  noteNoise(cid: number, pos: THREE.Vector3, t: number, profile: BotProfile, selfPos: THREE.Vector3): void {
    const d = Math.hypot(pos.x - selfPos.x, pos.z - selfPos.z);
    if (d > profile.hearingRange) return;
    const m = this.ensure(cid);
    // Localisation error: a recruit hears "over there", an elite hears the
    // hedgerow. Error grows with distance and shrinks with skill.
    const err = (d / 90) * (1.6 - profile.suppressionResist);
    m.heardT = t;
    m.heardPos.set(pos.x + err * Math.sin(d * 1.7), pos.y, pos.z + err * Math.cos(d * 2.3));
    if (t - m.lastSeenT > 2) m.awareness = Math.max(m.awareness, 0.25);
  }

  /** Took a round from `cid`, which was standing at `attackerPos`. */
  noteDamage(cid: number, amount: number, attackerPos: THREE.Vector3 | null, t: number): void {
    const m = this.ensure(cid);
    m.damage += amount;
    m.damageT = t;
    if (attackerPos) {
      m.heardT = t;
      m.heardPos.copy(attackerPos);
      if (t - m.lastSeenT > 1.5) {
        m.lastSeenPos.copy(attackerPos);
        m.lastSeenVel.set(0, 0, 0);
      }
    }
    // Being hit snaps attention onto the shooter but does NOT hand over aim:
    // awareness still has to climb the rest of the way before the trigger works.
    m.awareness = Math.max(m.awareness, 0.4);
  }

  /**
   * Advance memory, and spend up to a couple of rays on the targets most worth
   * confirming. `lodLevel` slows the tick for bots far from the camera.
   */
  update(
    self: Combatant,
    yaw: number,
    profile: BotProfile,
    ctx: AiContext,
    dt: number,
    engagedCid: number,
    lodLevel: number
  ): void {
    const t = ctx.time;

    // Continuous decay, every tick, so reaction and memory are smooth.
    // The staleness reset lives here, not in the candidate loop: a target that
    // walked out of viewRange, died or was parked never reaches that loop, and
    // used to stay "visible" (aim on its TRUE position) indefinitely.
    const stale = staleAfter(lodLevel);
    for (const m of this.memory.values()) {
      if (m.visible && t - m.checkedT > stale) m.visible = false;
      if (m.visible) {
        m.awareness = Math.min(1, m.awareness + dt / Math.max(0.05, profile.reactionS));
      } else {
        // Pre-aim: skill buys a slow bleed, so a veteran that loses a target
        // for a second re-acquires almost instantly while a recruit starts over.
        m.awareness = Math.max(0, m.awareness - dt / Math.max(0.4, profile.memoryS * 0.5));
      }
      m.damage *= Math.exp(-dt / 6);
    }

    this.clock -= dt;
    if (this.clock > 0) return;
    this.clock = PERCEPTION_DT[Math.min(lodLevel, PERCEPTION_DT.length - 1)];
    this.raysThisTick = 0;

    eyeOf(self, _self);
    const fwdX = Math.sin(yaw);
    const fwdZ = Math.cos(yaw);
    const cosFov = Math.cos(THREE.MathUtils.degToRad(profile.fovDeg * 0.5));

    this.candidates.length = 0;
    for (const c of ctx.combatants) {
      if (c.cid === self.cid || !c.alive || !c.simEnabled) continue;
      const dx = c.pos.x - self.pos.x;
      const dz = c.pos.z - self.pos.z;
      const dist = Math.hypot(dx, dz);
      if (dist > profile.viewRange) continue;

      const mem = this.ensure(c.cid);
      // Anything not re-confirmed within one perception window is no longer
      // "visible"; memory takes over from here.
      if (t - mem.checkedT > stale) mem.visible = false;

      const inv = dist > 0.001 ? 1 / dist : 0;
      const dot = (dx * fwdX + dz * fwdZ) * inv;
      const recentContact = t - mem.lastSeenT < profile.memoryS;
      const recentNoise = t - mem.heardT < 5;
      const recentHurt = t - mem.damageT < 6;
      // Peripheral allowance: a threat you are already fighting stays trackable
      // a little wider than a stranger, and anything inside 14 m is heard as
      // much as seen. Outside that, what is behind you is genuinely unseen —
      // no ray is spent, so a bot cannot "notice" a flank it never looked at.
      const cone = c.cid === engagedCid ? Math.cos(THREE.MathUtils.degToRad(profile.fovDeg * 0.5 + 22)) : cosFov;
      const inCone = dot > cone || dist < 14;
      if (!inCone) continue;

      let priority = 260 - dist * 0.4;
      if (c.cid === engagedCid) priority += 900;
      if (recentContact) priority += 420;
      if (recentHurt) priority += 300;
      if (recentNoise) priority += 160;
      priority += Math.max(0, dot) * 120; // nearer the crosshair, checked first
      // Somebody who just fired is louder than somebody sneaking.
      if (t - c.lastFiredT < 1.2) priority += 140;
      let cand = this.pool[this.candidates.length];
      if (!cand) {
        cand = { c, mem, dist, priority };
        this.pool.push(cand);
      } else {
        cand.c = c;
        cand.mem = mem;
        cand.dist = dist;
        cand.priority = priority;
      }
      this.candidates.push(cand);
    }

    if (this.candidates.length === 0) return;
    this.candidates.sort((a, b) => b.priority - a.priority);

    const maxChecks = engagedCid >= 0 ? 3 : 2;
    const period = PERCEPTION_DT[Math.min(lodLevel, PERCEPTION_DT.length - 1)];
    let checks = 0;
    let profiles = 0;
    for (const cand of this.candidates) {
      if (checks >= maxChecks) break;
      // Terrain-blocked candidates never count toward maxChecks, so without a
      // cap a crowded cone paid a full ground profile for every one of them.
      // Candidates are priority-sorted: the ones that matter go first.
      if (profiles >= MAX_PROFILES) break;
      profiles++;
      chestOf(cand.c, _tgt);
      // Ground profile first — it is an order of magnitude cheaper than a full
      // raycast and it settles a large fraction of long sight lines without
      // touching the ray budget at all.
      let seen = false;
      let rayed = false;
      if (!terrainBlocks(ctx.hf, _self, _tgt)) {
        if (!ctx.budget.take(1)) break;
        checks++;
        this.raysThisTick++;
        rayed = true;
        seen = losClear(ctx.world, _self, _tgt, self.capsuleId, cand.c.capsuleId, 0.5);
      }
      if (!seen) {
        // Second point at the target's head (xint audit2): a crouched chest
        // sits at 0.67 m with the eye at 1.05 m, so a body behind 0.67-1.0 m
        // cover sees and shoots over it while the chest ray says blocked. One
        // extra ray, only for blocked candidates, inside budget and maxChecks.
        eyeOf(cand.c, _tgtHead);
        _tgtHead.y -= 0.05;
        if (!terrainBlocks(ctx.hf, _self, _tgtHead) && checks < maxChecks) {
          if (!ctx.budget.take(1)) {
            // Chest unprobed: a missed window, memory untouched. Chest blocked
            // by a real ray: that negative stands.
            if (rayed) {
              cand.mem.checkedT = t;
              cand.mem.visible = false;
              cand.mem.blockedT = t;
            }
            break;
          }
          checks++;
          this.raysThisTick++;
          seen = losClear(ctx.world, _self, _tgtHead, self.capsuleId, cand.c.capsuleId, 0.5);
        }
      }
      cand.mem.checkedT = t;
      if (seen) {
        // A gap of one missed window (ray budget denied, maxChecks/profile cap)
        // is still continuous sight; a real negative check (blockedT after the
        // last sighting) or a gap longer than one missed window restarts
        // reaction and settling (simchar-2). Real 2-period gaps at LOD0/1/2 are
        // 0.533/0.867/1.467 s, under 2 * period + 0.15.
        if (
          !cand.mem.visible &&
          (cand.mem.blockedT > cand.mem.lastSeenT || t - cand.mem.lastSeenT > 2 * period + 0.15)
        )
          cand.mem.contactT = t;
        cand.mem.visible = true;
        cand.mem.lastSeenT = t;
        cand.mem.lastSeenPos.copy(cand.c.pos);
        cand.mem.lastSeenVel.copy(cand.c.vel);
      } else {
        cand.mem.visible = false;
        cand.mem.blockedT = t;
      }
    }
  }
}
