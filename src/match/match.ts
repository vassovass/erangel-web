import * as THREE from 'three';
import { Bot } from '../ai/bot';
import { BotDirector } from '../ai/director';
import { ShotRegistry } from '../ai/shotregistry';
import { losClear } from '../ai/los';
import { ExternalCombatant, PLAYER_CID, type ZoneInfo } from '../ai/types';
import type { SkillTier } from '../ai/profiles';
import { hash2 } from '../gen/noise';
import { terrainSurfaceY, type Heightfield } from '../gen/terraingen';
import { headCentre } from '../gen/charactergen';
import type { PhysicsWorld } from '../player/physics';
import type { Ballistics } from '../weapons/ballistics';
import { ZONE_MULT, zoneForHit } from '../weapons/wpn-damage';
import type { PlayerController } from '../player/controller';
import type { Health } from '../player/health';
import type { AudioSystem } from '../gen/audiogen';
import { ZoneController } from './zonecontroller';
import { ZoneWall } from '../world/zone';
import { LootField, type LootItem } from './loot';

export type MatchState = 'playing' | 'won' | 'dead';

const BOT_COUNT = 15;
/** Player hitbox top above the eyes (crown of the head). */
const PLAYER_CROWN = 0.1;

// Mirrors core/engine.ts (not exported there): the render-time fraction of a
// fixed step is rebuilt here because main.ts passes match.update only `dt`.
const FIXED_DT = 1 / 60;
const MAX_STEPS = 5;

const _projScreen = new THREE.Matrix4();
const _frustum = new THREE.Frustum();
const _sphereProbe = new THREE.Sphere();
const _sunDir = new THREE.Vector3();
const _playerHead = new THREE.Vector3();

export interface KillEvent {
  text: string;
}

interface MatchStats {
  botShots: number;
  botHitsOnBots: number;
  botDamageToBots: number;
  botKillsOfBots: number;
  playerKills: number;
  botKillsOfPlayer: number;
  zoneKills: number;
}

export class Match {
  readonly bots: Bot[] = [];
  readonly zone: ZoneController;
  readonly wall: ZoneWall;
  readonly loot: LootField;
  readonly director: BotDirector;
  state: MatchState = 'playing';
  kills = 0;
  onKillFeed: ((e: KillEvent) => void) | null = null;
  onStateChange: ((s: MatchState) => void) | null = null;

  private playerCapsuleId: number;
  /** The scene's sun, looked up on the first update (undefined = not yet). */
  private sunLight: THREE.DirectionalLight | null | undefined = undefined;
  private playerCombatant: ExternalCombatant;
  private shots = new ShotRegistry();
  private zoneInfo: ZoneInfo;
  private zoneOverride: ZoneInfo | null = null;
  /** Drill-only LOD reference, so a drill 600 m from the camera still runs at full rate. */
  private focusOverride: THREE.Vector3 | null = null;
  private zoneTick = 0;
  private simPaused = false;
  private playerActive = true;
  private playerDeathReported = false;
  /** Engine accumulator mirror (fixed steps subtract, frames add). */
  private renderAcc = 0;
  private stepsThisFrame = 0;
  private stats: MatchStats = {
    botShots: 0,
    botHitsOnBots: 0,
    botDamageToBots: 0,
    botKillsOfBots: 0,
    playerKills: 0,
    botKillsOfPlayer: 0,
    zoneKills: 0,
  };

  /** So the player's own weapon can exclude it from its raycasts. */
  get playerCapsule(): number {
    return this.playerCapsuleId;
  }

  constructor(
    private scene: THREE.Scene,
    private hf: Heightfield,
    private physics: PhysicsWorld,
    private ballistics: Ballistics,
    private player: PlayerController,
    private playerHealth: Health,
    private camera: THREE.PerspectiveCamera,
    private audio: AudioSystem,
    lootSpots: THREE.Vector3[] = []
  ) {
    this.zone = new ZoneController();
    this.wall = new ZoneWall();
    scene.add(this.wall.mesh);
    this.loot = new LootField(hf, lootSpots);
    scene.add(this.loot.group);

    this.playerCapsuleId = physics.addCapsule(player.position, 0.38, player.eyeHeight + PLAYER_CROWN, 'player');
    this.playerCombatant = new ExternalCombatant(PLAYER_CID, this.playerCapsuleId, 'You', true);
    this.playerCombatant.sync(player.position, true, playerHealth.hp, 0);

    this.zoneInfo = {
      center: this.zone.center.clone(),
      radius: this.zone.radius,
      nextCenter: this.zone.targetCenter.clone(),
      nextRadius: this.zone.targetRadius,
      countdown: this.zone.countdown,
      shrinking: this.zone.isShrinking,
      dps: this.zone.dps,
    };

    this.director = new BotDirector(physics, hf, ballistics, this.loot, this.zoneInfo, {
      onShoot: (shooter, from) => {
        this.stats.botShots++;
        this.audio.playAt(
          'shot-far',
          from.x - this.camera.position.x,
          from.y - this.camera.position.y,
          from.z - this.camera.position.z,
          120
        );
        // Everyone in earshot gets a bearing. This is the only channel by
        // which one bot learns another exists without seeing it. Broadcast at
        // the shooter's FEET: `from` is the muzzle eye, and every other memory
        // position (lastSeenPos, attackerPos, a heard player) is a foot
        // position. Cover selection adds its own eye height on top, so an eye
        // here tested cover against a phantom head ~3 m up.
        this.director.broadcastShot(shooter.pos, shooter.cid);
      },
      onLoot: () => {},
    });
    this.director.addCombatant(this.playerCombatant);

    // Spawn bots spread across walkable land, away from the player.
    let placed = 0;
    let salt = 500;
    while (placed < BOT_COUNT && salt < 5000) {
      salt++;
      const x = (hash2(salt, 41) - 0.5) * 1050;
      const z = (hash2(salt, 97) - 0.5) * 1050;
      if (!hf.walkable(x, z)) continue;
      if (Math.hypot(x - player.position.x, z - player.position.z) < 130) continue;
      const bot = new Bot(placed, new THREE.Vector3(x, hf.height(x, z), z), physics);
      this.bots.push(bot);
      this.director.add(bot);
      scene.add(bot.rig.root);
      placed++;
    }

    this.installFireRegistry();
    this.installDamageRouter();
    this.installTestHooks();
  }

  // --- damage routing -------------------------------------------------------

  /**
   * Every muzzle in the match, logged as it fires.
   *
   * Ballistics reports WHAT was hit but not WHO fired, and ballistics.ts is not
   * this lane's file to edit. Wrapping `fire` on the instance is the seam that
   * needs no edits anywhere else: the player's weapon and every bot both go
   * through it, so kill credit works in all four directions (player kills bot,
   * bot kills bot, bot kills player, and the blue zone kills anyone).
   */
  private installFireRegistry(): void {
    const raw = this.ballistics.fire.bind(this.ballistics);
    this.ballistics.fire = (origin, dir, speed, damage, owner = -1) => {
      this.shots.register(owner, origin, dir);
      // The player's shots are as loud to perception as a bot's: without this
      // lastFiredT stayed at -99 and the "just fired" priority never applied.
      if (owner === this.playerCapsuleId) this.playerCombatant.noteFired(this.director.time);
      raw(origin, dir, speed, damage, owner);
    };
  }

  private nameForCapsule(capsuleId: number): string | null {
    if (capsuleId < 0) return null;
    if (capsuleId === this.playerCapsuleId) return 'You';
    return this.director.botByCapsule(capsuleId)?.name ?? null;
  }

  private installDamageRouter(): void {
    const prevTargetHit = this.ballistics.onTargetHit;
    this.ballistics.onTargetHit = (bh) => {
      // xint audit2: the wpn-damage bands are heights on a STANDING body. A
      // crouched target's aim point (chestOf, 0.67 m for the player) sits under
      // abdomenY, so every round scored 'leg'. Rescale the impact height by
      // standing eye / current eye before banding, and rewrite damage, zone
      // and multiplier together BEFORE the wrapped handler sees them so hit
      // feedback reads the same zone the damage used. Identity when standing.
      if (!bh.headshot && bh.hit.kind === 'capsule') {
        const t = bh.hit.tag;
        let stand = 0;
        let eye = 0;
        if (t === 'player') {
          stand = 1.68;
          eye = this.playerCombatant.eyeHeight;
        } else if (t.startsWith('bot:')) {
          const b = this.bots[parseInt(t.slice(4), 10)];
          if (b) {
            stand = b.standingEyeHeight;
            eye = b.eyeHeight;
          }
        }
        // Band from the struck capsule's own feet, not the terrain under the
        // hit: on a building floor the feet sit above hf.height and every
        // round scored a zone too high (int-01). Crouch still rescales.
        const p = bh.hit.point;
        const foot = this.physics.capsuleFootY(bh.hit.id) ?? this.hf.height(p.x, p.z);
        const crouchScale = stand > 0 && eye > 0 && eye < stand - 1e-3 ? stand / eye : 1;
        if (stand > 0 && eye > 0) {
          const zone = zoneForHit(false, (p.y - foot) * crouchScale);
          if (zone !== bh.zone && bh.zoneMult > 0) {
            const mult = ZONE_MULT[zone];
            bh.damage = (bh.damage / bh.zoneMult) * mult;
            bh.zone = zone;
            bh.zoneMult = mult;
          }
        }
      }
      prevTargetHit?.(bh);
      const headshot = bh.hit.tag.startsWith('head:');
      const tag = bh.hit.tag.replace('head:', '');
      const killerCapsule = this.shots.attribute(bh.hit.point, bh.direction, bh.hit.id);
      const killerBot = killerCapsule >= 0 ? this.director.botByCapsule(killerCapsule) : null;
      const byPlayer = killerCapsule === this.playerCapsuleId;
      const killerCid = byPlayer ? PLAYER_CID : killerBot ? killerBot.cid : -1;
      const killerPos = byPlayer ? this.player.position : killerBot ? killerBot.pos : null;

      if (tag === 'player') {
        this.playerHealth.damage(bh.damage, bh.direction.x, bh.direction.z);
        if (this.playerHealth.dead && !this.playerDeathReported) {
          this.playerDeathReported = true;
          if (killerBot) this.stats.botKillsOfPlayer++;
          this.onKillFeed?.({
            text: `${killerBot ? killerBot.name : 'Someone'} ${headshot ? 'headshot' : 'killed'} you`,
          });
        }
        return;
      }

      if (!tag.startsWith('bot:')) return;
      const id = parseInt(tag.slice(4), 10);
      const bot = this.bots[id];
      if (!bot || !bot.alive) return;
      if (killerBot) {
        this.stats.botHitsOnBots++;
        this.stats.botDamageToBots += bh.damage;
      }
      bot.damage(bh.damage, killerCid, killerPos);
      if (!bot.alive) this.registerKill(bot, headshot, byPlayer, killerBot);
    };
  }

  private registerKill(victim: Bot, headshot: boolean, byPlayer: boolean, killerBot: Bot | null): void {
    const verb = headshot ? 'headshot' : 'killed';
    if (byPlayer) {
      this.kills++;
      this.stats.playerKills++;
      this.onKillFeed?.({ text: `You ${verb} ${victim.name}` });
      this.audio.play('headshot', { volume: 0.6 });
    } else if (killerBot) {
      this.stats.botKillsOfBots++;
      this.onKillFeed?.({ text: `${killerBot.name} ${verb} ${victim.name}` });
    } else {
      this.onKillFeed?.({ text: `${victim.name} died` });
    }
    this.checkWin();
  }

  get aliveCount(): number {
    return this.director.aliveBots() + (this.playerHealth.dead ? 0 : 1);
  }

  private checkWin(): void {
    if (this.state !== 'playing') return;
    if (!this.playerHealth.dead && this.bots.every((b) => !b.alive)) {
      this.state = 'won';
      this.onStateChange?.('won');
    }
  }

  playerDied(): void {
    if (this.state !== 'playing') return;
    this.state = 'dead';
    this.playerCombatant.alive = false;
    this.onStateChange?.('dead');
  }

  /** Nearest loot within reach of the player. */
  lootInReach(): LootItem | null {
    return this.loot.nearest(this.player.position);
  }

  // --- tick -----------------------------------------------------------------

  private syncZoneInfo(): void {
    const src = this.zoneOverride;
    if (src) {
      this.zoneInfo.center.copy(src.center);
      this.zoneInfo.radius = src.radius;
      this.zoneInfo.nextCenter.copy(src.nextCenter);
      this.zoneInfo.nextRadius = src.nextRadius;
      this.zoneInfo.countdown = src.countdown;
      this.zoneInfo.shrinking = src.shrinking;
      this.zoneInfo.dps = src.dps;
      return;
    }
    this.zoneInfo.center.copy(this.zone.center);
    this.zoneInfo.radius = this.zone.radius;
    this.zoneInfo.nextCenter.copy(this.zone.targetCenter);
    this.zoneInfo.nextRadius = this.zone.targetRadius;
    this.zoneInfo.countdown = this.zone.countdown;
    this.zoneInfo.shrinking = this.zone.isShrinking;
    this.zoneInfo.dps = this.zone.dps;
  }

  fixedUpdate(dt: number): void {
    this.renderAcc -= dt;
    this.stepsThisFrame++;
    if (this.state !== 'playing' || this.simPaused) return;

    // Win detection must not depend on which code path killed the last bot.
    this.checkWin();

    this.zone.update(dt);
    this.wall.set(this.zone.center, this.zone.radius);
    this.syncZoneInfo();

    // Player capsule + combatant record. Eye height is the controller's
    // SIMULATION value (crouch blend included), not the camera: the camera is
    // interpolated between steps and carries bob and landing dip. The hitbox
    // follows the stance, so a crouched player no longer wears a 0.6 m phantom
    // capsule above the head.
    const alive = !this.playerHealth.dead && this.playerActive;
    const eye = THREE.MathUtils.clamp(this.player.eyeHeight, 0.9, 1.9);
    this.physics.updateCapsule(this.playerCapsuleId, this.player.position, alive, eye + PLAYER_CROWN);
    // Review-1 blocker: the player gets the drawn-head rule too. With the
    // legacy top sphere a crouched capsule (h 1.15) had a 6 cm hole between
    // the body band (ends at h - r = 0.77) and the sphere (starts at 0.83),
    // right where bots aimed. Head just below the eye, r 0.12; the band then
    // runs into the sphere and the neck sphere closes the rest.
    this.physics.setCapsuleHead(this.playerCapsuleId, _playerHead.set(0, eye - 0.03, 0), 0.12);
    this.playerCombatant.eyeHeight = eye;
    this.playerCombatant.sync(this.player.position, alive, this.playerHealth.hp, dt);

    this.director.fixedUpdate(dt, this.camera.position);
    this.shots.update(dt);

    // Zone damage at 0.5s granularity.
    this.zoneTick += dt;
    if (this.zoneTick >= 0.5) {
      this.zoneTick = 0;
      this.applyZoneDamage(0.5);
    }
  }

  private applyZoneDamage(seconds: number): void {
    const pd = this.zone.damageAt(this.player.position.x, this.player.position.z);
    if (pd > 0 && !this.playerHealth.dead && this.playerActive) {
      this.playerHealth.damage(pd * seconds, 0, 0);
    }
    for (const bot of this.bots) {
      if (!bot.alive || !bot.simEnabled) continue;
      const bd = this.zone.damageAt(bot.pos.x, bot.pos.z);
      if (bd > 0) {
        bot.damage(bd * seconds);
        if (!bot.alive) {
          this.stats.zoneKills++;
          this.onKillFeed?.({ text: `${bot.name} died to the blue zone` });
          this.checkWin();
        }
      }
    }
  }

  update(dt: number): void {
    this.wall.update(dt);
    this.loot.update(dt);
    // Engine alpha, rebuilt: the engine drops its accumulator when it hits
    // MAX_STEPS, so the mirror does too.
    this.renderAcc += dt;
    if (this.stepsThisFrame >= MAX_STEPS || this.renderAcc < 0) this.renderAcc = 0;
    if (this.renderAcc > FIXED_DT) this.renderAcc = FIXED_DT;
    this.stepsThisFrame = 0;
    const alpha = this.renderAcc / FIXED_DT;
    // Sun direction for the bots' shadow-in-view test (sim-c2 audit). The sun
    // is a DirectionalLight parented to the scene; found once, read per frame.
    if (this.sunLight === undefined) {
      this.sunLight =
        (this.scene.children.find((o) => (o as THREE.DirectionalLight).isDirectionalLight) as
          | THREE.DirectionalLight
          | undefined) ?? null;
    }
    if (this.sunLight) {
      Bot.sunDir = _sunDir.subVectors(this.sunLight.position, this.sunLight.target.position).normalize();
    }
    // Bot posing, once per rendered frame (it used to run per sim step).
    this.camera.updateMatrixWorld();
    _projScreen.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_projScreen);
    this.director.present(this.camera.position, _frustum, alpha);
  }

  // --- AI test harness ------------------------------------------------------
  //
  // These hooks drive tools/ai-test.mjs. They step the SAME director and the
  // SAME ballistics the live game runs — a drill is the real AI on a controlled
  // stage, not a parallel model of it. main.ts is not this lane's file to edit,
  // so they hang off their own global rather than extending __TEST__.

  /**
   * One fixed simulation step without the match-state machinery: the director
   * thinks, bullets fly, shots age out. Drills call this thousands of times in
   * a single blocking call, which is why a 90-second brawl takes a second.
   */
  private simStep(dt: number): void {
    if (!this.zoneOverride) {
      this.zone.update(dt);
      this.wall.set(this.zone.center, this.zone.radius);
    }
    this.syncZoneInfo();
    const alive = !this.playerHealth.dead && this.playerActive;
    this.physics.updateCapsule(this.playerCapsuleId, this.player.position, alive);
    this.playerCombatant.sync(this.player.position, alive, this.playerHealth.hp, dt);
    this.director.fixedUpdate(dt, this.focusOverride ?? this.camera.position);
    this.ballistics.fixedUpdate(dt);
    this.shots.update(dt);
    if (!this.zoneOverride) {
      this.zoneTick += dt;
      if (this.zoneTick >= 0.5) {
        this.zoneTick = 0;
        this.applyZoneDamage(0.5);
      }
    }
  }

  private walkableSpot(salt: number): THREE.Vector3 | null {
    for (let s = 0; s < 600; s++) {
      const x = (hash2(salt * 977 + s, 71) - 0.5) * 880;
      const z = (hash2(salt * 977 + s, 131) - 0.5) * 880;
      if (!this.hf.walkable(x, z)) continue;
      return new THREE.Vector3(x, this.hf.height(x, z), z);
    }
    return null;
  }

  /**
   * Two walkable points `dist` apart with clear line of sight between them.
   *
   * `needCoverNear` additionally requires something solid within 16 m of point
   * A. The cover drill needs that: "does a bot use cover" is only a question
   * where cover exists, and staging the experiment in the middle of an empty
   * field would measure the map, not the AI.
   */
  private openPair(
    dist: number,
    salt: number,
    needCoverNear = false
  ): { a: THREE.Vector3; b: THREE.Vector3 } | null {
    const eyeA = new THREE.Vector3();
    const eyeB = new THREE.Vector3();
    const probe = new THREE.Vector3();
    for (let s = 0; s < 900; s++) {
      const x = (hash2(salt * 613 + s, 17) - 0.5) * 860;
      const z = (hash2(salt * 613 + s, 53) - 0.5) * 860;
      if (!this.hf.walkable(x, z)) continue;
      for (let k = 0; k < 6; k++) {
        const ang = hash2(s, k * 31 + 7) * Math.PI * 2;
        const bx = x + Math.sin(ang) * dist;
        const bz = z + Math.cos(ang) * dist;
        if (!this.hf.walkable(bx, bz)) continue;
        eyeA.set(x, this.hf.height(x, z) + 1.6, z);
        eyeB.set(bx, this.hf.height(bx, bz) + 1.6, bz);
        if (!losClear(this.physics, eyeA, eyeB, -1, -1, 0.4)) continue;
        if (needCoverNear) {
          let solid = false;
          for (let d = 0; d < 10 && !solid; d++) {
            const a2 = (d / 10) * Math.PI * 2;
            probe.set(Math.sin(a2), 0, Math.cos(a2));
            const hit = this.physics.raycast(eyeA, probe, 16, -1);
            if (hit && hit.kind === 'box') solid = true;
          }
          if (!solid) continue;
        }
        return {
          a: new THREE.Vector3(x, this.hf.height(x, z), z),
          b: new THREE.Vector3(bx, this.hf.height(bx, bz), bz),
        };
      }
    }
    return null;
  }

  private setZoneOverride(center: THREE.Vector3, radius: number): void {
    // Every drill routes through here, so this is also where the LOD focus and
    // the posing switch get set: a drill runs at full think-rate and skips the
    // skinning solve.
    this.focusOverride = center.clone();
    Bot.posing = false;
    this.zoneOverride = {
      center: center.clone(),
      radius,
      nextCenter: center.clone(),
      nextRadius: radius,
      countdown: 999,
      shrinking: false,
      dps: 0,
    };
    this.syncZoneInfo();
  }

  private installTestHooks(): void {
    if (typeof window === 'undefined') return;
    const yawTo = (from: THREE.Vector3, to: THREE.Vector3): number =>
      Math.atan2(to.x - from.x, to.z - from.z);

    const hooks = {
      /** Whole-field snapshot: tiers, states, ammo, budgets. */
      info: () => ({
        time: this.director.time,
        rays: { spent: this.director.budget.spent, denied: this.director.budget.denied },
        stats: { ...this.stats },
        alive: this.aliveCount,
        bots: this.bots.map((b) => ({
          id: b.id,
          tier: b.tier,
          state: b.state,
          hp: Math.round(b.hp * 10) / 10,
          ammo: b.ammo,
          reserve: b.reserve,
          reloading: b.reloading,
          reloads: b.reloads,
          target: b.targetId,
          enabled: b.simEnabled,
          pos: [Math.round(b.pos.x), Math.round(b.pos.z)],
          // Rendered root minus sim foot position (presentation check).
          rootOff: [
            Math.round((b.rig.root.position.x - b.pos.x) * 1000) / 1000,
            Math.round((b.rig.root.position.y - b.pos.y) * 1000) / 1000,
            Math.round((b.rig.root.position.z - b.pos.z) * 1000) / 1000,
          ],
        })),
      }),

      /** Tier histogram for the distribution assertion. */
      tiers: () => {
        const counts: Record<string, number> = { recruit: 0, regular: 0, veteran: 0, elite: 0 };
        for (const b of this.bots) counts[b.tier]++;
        return counts;
      },

      /** Stop the live loop so a drill owns the simulation. */
      pause: (on: boolean) => {
        this.simPaused = on;
        return this.simPaused;
      },

      /** Take the player out of the world entirely (bots cannot see or hit it). */
      setPlayerActive: (on: boolean) => {
        this.playerActive = on;
        this.playerCombatant.alive = on && !this.playerHealth.dead;
        this.physics.updateCapsule(this.playerCapsuleId, this.player.position, this.playerCombatant.alive);
        return this.playerActive;
      },

      /** Advance the AI + ballistics by n fixed ticks. */
      step: (n: number) => {
        for (let i = 0; i < n; i++) this.simStep(1 / 60);
        return this.director.time;
      },

      enableAllBots: () => {
        for (const b of this.bots) b.setSimEnabled(true);
        this.zoneOverride = null;
        this.focusOverride = null;
        Bot.posing = true;
        this.syncZoneInfo();
        return this.bots.length;
      },

      /**
       * Drop `count` bots into a ring around one walkable point, healed and
       * loaded, with a private no-shrink circle around them so the drill
       * measures fighting rather than zone routing.
       */
      cluster: (count = 10, radius = 45, tiers: SkillTier[] | null = null) => {
        const spot = this.walkableSpot(3);
        if (!spot) return { ok: false, placed: 0 };
        let placed = 0;
        for (const b of this.bots) {
          if (placed >= count) {
            b.setSimEnabled(false);
            continue;
          }
          let put: THREE.Vector3 | null = null;
          for (let k = 0; k < 24; k++) {
            const a = ((placed / count) * Math.PI * 2) + k * 0.21;
            const r = radius * (0.55 + hash2(placed, k) * 0.45);
            const x = spot.x + Math.sin(a) * r;
            const z = spot.z + Math.cos(a) * r;
            if (!this.hf.walkable(x, z)) continue;
            put = new THREE.Vector3(x, this.hf.height(x, z), z);
            break;
          }
          if (!put) {
            b.setSimEnabled(false);
            continue;
          }
          if (tiers) b.setTier(tiers[placed % tiers.length]);
          b.setSimEnabled(true);
          b.resetTo(put, yawTo(put, spot));
          placed++;
        }
        this.setZoneOverride(spot, Math.max(90, radius * 2.4));
        this.stats.botHitsOnBots = 0;
        this.stats.botDamageToBots = 0;
        this.stats.botKillsOfBots = 0;
        this.stats.botShots = 0;
        return { ok: true, placed, center: [spot.x, spot.z] };
      },

      /**
       * Controlled 1v1. Two forced tiers, equal distance, mutual line of sight,
       * everyone else parked. Returns per-trial winners.
       */
      duel: (tierA: SkillTier, tierB: SkillTier, dist = 34, trials = 8, maxSeconds = 40) => {
        const a = this.bots[0];
        const b = this.bots[1];
        if (!a || !b) return { ok: false };
        for (const other of this.bots) other.setSimEnabled(other === a || other === b);
        a.setTier(tierA);
        b.setTier(tierB);
        const out = { ok: true, a: tierA, b: tierB, winsA: 0, winsB: 0, draws: 0, seconds: [] as number[], hp: [] as number[] };
        for (let i = 0; i < trials; i++) {
          const pair = this.openPair(dist, i + 1);
          if (!pair) {
            out.draws++;
            continue;
          }
          this.setZoneOverride(
            new THREE.Vector3((pair.a.x + pair.b.x) / 2, 0, (pair.a.z + pair.b.z) / 2),
            400
          );
          a.setSimEnabled(true);
          b.setSimEnabled(true);
          a.resetTo(pair.a, yawTo(pair.a, pair.b));
          b.resetTo(pair.b, yawTo(pair.b, pair.a));
          const t0 = this.director.time;
          let steps = 0;
          const limit = Math.round(maxSeconds * 60);
          while (steps < limit && a.alive && b.alive) {
            this.simStep(1 / 60);
            steps++;
          }
          out.seconds.push(Math.round((this.director.time - t0) * 10) / 10);
          if (a.alive && !b.alive) {
            out.winsA++;
            out.hp.push(Math.round(a.hp));
          } else if (b.alive && !a.alive) {
            out.winsB++;
            out.hp.push(-Math.round(b.hp));
          } else {
            out.draws++;
            out.hp.push(0);
          }
        }
        return out;
      },

      /**
       * Shot at from a known position: does the bot break line of sight to it?
       * Each trial runs twice from the SAME spot — once with incoming fire,
       * once without — so the control is the same bot on the same ground, and
       * "more often than chance" means something.
       */
      coverDrill: (tier: SkillTier = 'veteran', trials = 16, dist = 42, seconds = 7) => {
        const bot = this.bots[0];
        if (!bot) return { ok: false };
        for (const other of this.bots) other.setSimEnabled(other === bot);
        bot.setTier(tier);
        const ghost = new ExternalCombatant(9000, -1, 'Ghost', false);
        const eyeA = new THREE.Vector3();
        const eyeB = new THREE.Vector3();
        let brokeShot = 0;
        let brokeControl = 0;
        let used = 0;
        const stateHist: Record<string, number> = {};
        const limit = Math.round(seconds * 60);

        for (let i = 0; i < trials; i++) {
          const pair = this.openPair(dist, 500 + i, true);
          if (!pair) continue;
          used++;
          this.setZoneOverride(pair.a, 400);

          for (const shot of [true, false]) {
            // The control run has NO attacker at all — the bot is dropped on
            // the same ground with the same orientation and left to its own
            // devices. Whatever fraction of those runs happens to end with the
            // line broken IS chance, measured rather than assumed.
            this.director.removeCombatant(ghost);
            bot.setSimEnabled(true);
            bot.resetTo(pair.a, yawTo(pair.a, pair.b) + Math.PI * 0.55);
            if (shot) {
              ghost.sync(pair.b, true, 100, 0);
              ghost.alive = true;
              this.director.addCombatant(ghost);
              // One burst lands. The bot learns a direction, not a position it
              // could not have earned.
              bot.damage(22, ghost.cid, pair.b);
              bot.hearShot(pair.b, ghost.cid);
            }
            // Measure the FRACTION OF TIME the line is broken, not a single
            // snapshot at the end: a bot that dives behind a wall, waits, and
            // then leaves to look for the shooter has still taken cover, and
            // one lucky sample either way would call it wrong.
            let samples = 0;
            let hiddenSamples = 0;
            for (let s = 0; s < limit; s++) {
              this.simStep(1 / 60);
              if (shot && s % 90 === 0) {
                // The attacker keeps firing: audible whether or not it connects.
                bot.hearShot(pair.b, ghost.cid);
                eyeA.set(bot.pos.x, bot.pos.y + 1.6, bot.pos.z);
                eyeB.set(pair.b.x, pair.b.y + 1.6, pair.b.z);
                if (bot.alive && bot.hp > 45 && losClear(this.physics, eyeA, eyeB, bot.capsuleId, -1, 0.4)) {
                  bot.damage(9, ghost.cid, pair.b);
                }
              }
              // Sample from 1 s in (the first second is reaction time, not tactics).
              if (s >= 60 && s % 15 === 0) {
                samples++;
                if (shot) stateHist[bot.state] = (stateHist[bot.state] ?? 0) + 1;
                eyeA.set(bot.pos.x, bot.pos.y + 1.6, bot.pos.z);
                eyeB.set(pair.b.x, pair.b.y + 1.6, pair.b.z);
                if (!losClear(this.physics, eyeA, eyeB, bot.capsuleId, -1, 0.4)) hiddenSamples++;
              }
            }
            const frac = samples ? hiddenSamples / samples : 0;
            if (shot) brokeShot += frac;
            else brokeControl += frac;
          }
        }
        this.director.removeCombatant(ghost);
        return {
          ok: true,
          tier,
          trials: used,
          underFireBroken: Math.round(brokeShot * 100) / 100,
          controlBroken: Math.round(brokeControl * 100) / 100,
          underFireRate: used ? brokeShot / used : 0,
          controlRate: used ? brokeControl / used : 0,
          stateHist,
        };
      },

      /**
       * Put one bot in a sustained firefight against a phantom and watch the
       * magazine: it must run down and come back up.
       */
      reloadDrill: (tier: SkillTier = 'regular', seconds = 26, dist = 30) => {
        const bot = this.bots[0];
        if (!bot) return { ok: false };
        for (const other of this.bots) other.setSimEnabled(other === bot);
        bot.setTier(tier);
        const pair = this.openPair(dist, 77);
        if (!pair) return { ok: false };
        this.setZoneOverride(pair.a, 400);
        const ghost = new ExternalCombatant(9001, -1, 'Ghost', false);
        this.director.addCombatant(ghost);
        ghost.sync(pair.b, true, 100, 0);
        bot.setSimEnabled(true);
        bot.resetTo(pair.a, yawTo(pair.a, pair.b));

        let minAmmo = bot.ammo;
        let reloads = 0;
        let prev = bot.ammo;
        let sawReloadingFlag = false;
        const trace: number[] = [];
        const states: string[] = [];
        const eyeA = new THREE.Vector3();
        const eyeB = new THREE.Vector3();
        const limit = Math.round(seconds * 60);
        for (let s = 0; s < limit; s++) {
          ghost.sync(pair.b, true, 100, 1 / 60);
          this.simStep(1 / 60);
          const now = bot.ammo;
          if (bot.reloading) sawReloadingFlag = true;
          if (now > prev) reloads++;
          minAmmo = Math.min(minAmmo, now);
          prev = now;
          if (s % 30 === 0) {
            trace.push(now);
            eyeA.set(bot.pos.x, bot.pos.y + 1.6, bot.pos.z);
            eyeB.set(pair.b.x, pair.b.y + 1.31, pair.b.z);
            const sees = losClear(this.physics, eyeA, eyeB, bot.capsuleId, -1, 0.5);
            states.push(
              `${bot.state}${sees ? '+' : '-'}${Math.round(
                Math.hypot(bot.pos.x - pair.b.x, bot.pos.z - pair.b.z)
              )}`
            );
          }
        }
        this.director.removeCombatant(ghost);
        return {
          ok: true,
          tier,
          minAmmo,
          endAmmo: bot.ammo,
          reserve: bot.reserve,
          reloads,
          sawReloadingFlag,
          trace,
          states,
        };
      },

      /**
       * Wall-clock cost of one simulation tick with every bot alive and
       * thinking: director + perception rays + cover queries + ballistics.
       * This is the number that decides whether fifteen bots are affordable on
       * an HD 620, and it is measured rather than asserted.
       */
      perf: (n = 900) => {
        for (const b of this.bots) b.setSimEnabled(true);
        const alive = this.director.aliveBots();
        // Measure the way the game actually runs: LOD keyed off the camera,
        // bots scattered across the island. Then measure the pathological case
        // — every survivor inside the near band at once — so the ceiling is a
        // number and not a hope.
        this.focusOverride = null;
        Bot.posing = false;
        let t0 = performance.now();
        for (let i = 0; i < n; i++) this.simStep(1 / 60);
        const spread = (performance.now() - t0) / n;
        const centre = new THREE.Vector3();
        let live = 0;
        for (const b of this.bots) {
          if (!b.alive) continue;
          centre.add(b.pos);
          live++;
        }
        if (live > 0) centre.divideScalar(live);
        this.focusOverride = centre;
        t0 = performance.now();
        for (let i = 0; i < n; i++) this.simStep(1 / 60);
        const worst = (performance.now() - t0) / n;
        this.focusOverride = null;
        Bot.posing = true;
        return {
          msPerTick: Math.round(spread * 1000) / 1000,
          msPerTickAllNear: Math.round(worst * 1000) / 1000,
          aliveBots: alive,
          ticks: n,
        };
      },

      /**
       * Unit cost of the three primitives the AI is built out of. Every tuning
       * decision about ray budgets and think rates should be made against
       * these numbers rather than against a guess about which is expensive.
       */
      costProbe: (n = 300) => {
        const p = this.player.position;
        const dir = new THREE.Vector3(1, 0, 0.3).normalize();
        const from = new THREE.Vector3(p.x, p.y + 1.6, p.z);
        const delta = new THREE.Vector3(0.05, 0, 0.03);
        let acc = 0;
        let t0 = performance.now();
        for (let i = 0; i < n * 10; i++) acc += this.hf.height(p.x + i * 0.37, p.z + i * 0.11);
        const heightUs = ((performance.now() - t0) / (n * 10)) * 1000;
        t0 = performance.now();
        for (let i = 0; i < n; i++) this.physics.raycast(from, dir, 60, -1);
        const ray60Us = ((performance.now() - t0) / n) * 1000;
        t0 = performance.now();
        for (let i = 0; i < n; i++) this.physics.raycast(from, dir, 200, -1);
        const ray200Us = ((performance.now() - t0) / n) * 1000;
        t0 = performance.now();
        const tmp = p.clone();
        for (let i = 0; i < n; i++) this.physics.moveCapsule(tmp, delta, 0, 1 / 60, 0.36);
        const moveUs = ((performance.now() - t0) / n) * 1000;
        return {
          heightUs: Math.round(heightUs * 100) / 100,
          ray60Us: Math.round(ray60Us * 100) / 100,
          ray200Us: Math.round(ray200Us * 100) / 100,
          moveCapsuleUs: Math.round(moveUs * 100) / 100,
          acc,
        };
      },

      /**
       * Per-render-frame presentation cost with `near` bots walking 15-36 m in
       * front of the camera: heightfield samples and ms spent in
       * BotDirector.present, plus how far each visible grounded rig root sits
       * from the rendered ground plane (terrainSurfaceY) at its position.
       */
      presentProbe: (n = 180, near = 12) => {
        const cam = this.camera.position;
        const fwd = new THREE.Vector3();
        this.camera.getWorldDirection(fwd);
        fwd.y = 0;
        fwd.normalize();
        let staged = 0;
        for (let k = 0; k < this.bots.length * 3 && staged < near; k++) {
          const b = this.bots[staged];
          if (!b) break;
          const ang = ((k % near) / near - 0.5) * 0.8;
          const dist = 15 + (k % 4) * 7;
          const dx = fwd.x * Math.cos(ang) - fwd.z * Math.sin(ang);
          const dz = fwd.x * Math.sin(ang) + fwd.z * Math.cos(ang);
          const x = cam.x + dx * dist;
          const z = cam.z + dz * dist;
          if (!this.hf.walkable(x, z)) continue;
          b.setSimEnabled(true);
          b.resetTo(new THREE.Vector3(x, this.hf.height(x, z), z), Math.atan2(dx, dz) + 1.2, b.hp > 0 ? b.hp : 100);
          staged++;
        }
        const hf = this.hf as unknown as { height: (x: number, z: number) => number };
        const raw = hf.height;
        let calls = 0;
        let counting = false;
        hf.height = function (this: unknown, x: number, z: number) {
          if (counting) calls++;
          return raw.call(this, x, z);
        };
        let ms = 0;
        // Plane check (sim-c2 audit): every visible live bot whose SIM body is
        // within 5 cm of the analytic ground, whatever its onTerrain flag says
        // (the flag gates the snap, so filtering on it hid exactly the
        // hovering bots), on every frame, at render alpha 1 AND 0.5.
        let checked = 0;
        let over1cm = 0;
        let worstDy = 0;
        let moving = 0;
        try {
          for (let i = 0; i < n; i++) {
            this.simStep(1 / 60);
            this.camera.updateMatrixWorld();
            _projScreen.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
            _frustum.setFromProjectionMatrix(_projScreen);
            const k = i % 2 === 1 ? 0.5 : 1;
            counting = true;
            const t0 = performance.now();
            this.director.present(cam, _frustum, k);
            ms += performance.now() - t0;
            counting = false;
            for (let j = 0; j < staged; j++) {
              const b = this.bots[j];
              if (b.state === 'dead') continue;
              if (b.pos.y - raw.call(this.hf, b.pos.x, b.pos.z) > 0.05) continue;
              const r = b.rig.root.position;
              _sphereProbe.center.set(r.x, r.y + 0.9, r.z);
              _sphereProbe.radius = 1.4;
              if (!_frustum.intersectsSphere(_sphereProbe)) continue;
              checked++;
              const dy = Math.abs(r.y - terrainSurfaceY(this.hf, r.x, r.z));
              if (dy > 0.01) over1cm++;
              if (dy > worstDy) worstDy = dy;
            }
          }
        } finally {
          delete (hf as { height?: unknown }).height;
        }
        for (let i = 0; i < staged; i++) {
          const b = this.bots[i];
          if (b.state !== 'dead' && b.speed01 > 0) moving++;
        }
        return {
          staged,
          moving,
          samplesPerFrame: Math.round((calls / n) * 100) / 100,
          msPerFrame: Math.round((ms / n) * 1000) / 1000,
          checked,
          over1cmShare: checked ? Math.round((over1cm / checked) * 10000) / 10000 : 0,
          worstPlaneDy: Math.round(worstDy * 10000) / 10000,
        };
      },

      /**
       * Headshot volume vs the RENDERED head (xint, char-m1). Stages `near`
       * standing bots 12-30 m ahead, poses them, then casts three rays from
       * the camera at each visible bot: at its drawn head centre, 9 cm above it
       * (crown/helmet) and 17 cm below it (neck/collar). The head sphere must
       * take the first two and the body the third; the legacy sphere (foot +
       * 1.56 for every seed) scored the neck as a headshot and the crown of a
       * tall seed as a miss. `crouch` stages crouched bots instead.
       */
      /**
       * xint c2 (review-1 blocker): where do bot rounds land on the PLAYER
       * capsule? Rebuilds the player's hit volume exactly as fixedUpdate does
       * for a standing (eye 1.68) and a crouched (eye 1.05) stance, parked
       * 60 m up so terrain and boxes cannot interfere, then fires rays from
       * 20 m at 0/15/30/45 degrees above, 8 azimuths, at chestOf with a
       * deterministic +/-8 cm cone (firecontrol-style). Counts head / body /
       * clean pass-through. The next fixedUpdate restores the real capsule.
       */
      playerHitProbe: () => {
        const base = this.player.position.clone().add(new THREE.Vector3(0, 60, 0));
        const out: Record<string, { head: number; body: number; miss: number; n: number }> = {};
        const dir = new THREE.Vector3();
        const o = new THREE.Vector3();
        const tgt = new THREE.Vector3();
        let seed = 12345;
        const rnd = (): number => {
          seed = (seed * 1664525 + 1013904223) >>> 0;
          return seed / 4294967296 - 0.5;
        };
        for (const [name, eye] of [['standing', 1.68], ['crouched', 1.05]] as const) {
          this.physics.updateCapsule(this.playerCapsuleId, base, true, eye + PLAYER_CROWN);
          this.physics.setCapsuleHead(this.playerCapsuleId, _playerHead.set(0, eye - 0.03, 0), 0.12);
          const row = { head: 0, body: 0, miss: 0, n: 0 };
          const chestY = base.y + Math.max(0.3, eye - 0.38);
          for (const elevDeg of [0, 15, 30, 45]) {
            const el = (elevDeg * Math.PI) / 180;
            for (let az = 0; az < 8; az++) {
              const a = (az / 8) * Math.PI * 2;
              for (let k = 0; k < 16; k++) {
                tgt.set(base.x + rnd() * 0.16, chestY + rnd() * 0.16, base.z + rnd() * 0.16);
                o.set(
                  base.x + Math.cos(a) * Math.cos(el) * 20,
                  chestY + Math.sin(el) * 20,
                  base.z + Math.sin(a) * Math.cos(el) * 20
                );
                dir.subVectors(tgt, o);
                const d = dir.length();
                dir.multiplyScalar(1 / d);
                const hit = this.physics.raycast(o, dir, d + 3);
                row.n++;
                if (hit && hit.tag === 'head:player') row.head++;
                else if (hit && hit.tag === 'player') row.body++;
                else row.miss++;
              }
            }
          }
          out[name] = row;
        }
        return out;
      },
      headProbe: (near = 8, crouch = false) => {
        const cam = this.camera.position;
        const fwd = new THREE.Vector3();
        this.camera.getWorldDirection(fwd);
        fwd.y = 0;
        fwd.normalize();
        const staged: Bot[] = [];
        for (let k = 0; k < this.bots.length * 3 && staged.length < near; k++) {
          const b = this.bots[staged.length];
          if (!b) break;
          const ang = ((k % near) / near - 0.5) * 0.7;
          const dist = 12 + (k % 4) * 6;
          const dx = fwd.x * Math.cos(ang) - fwd.z * Math.sin(ang);
          const dz = fwd.x * Math.sin(ang) + fwd.z * Math.cos(ang);
          const x = cam.x + dx * dist;
          const z = cam.z + dz * dist;
          if (!this.hf.walkable(x, z)) continue;
          b.setSimEnabled(true);
          b.resetTo(new THREE.Vector3(x, this.hf.height(x, z), z), Math.atan2(-dx, -dz), 100);
          b.setSimEnabled(false);
          staged.push(b);
        }
        for (const b of staged) b.forceCrouchForProbe(crouch ? 1 : 0);
        this.camera.updateMatrixWorld();
        _projScreen.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
        _frustum.setFromProjectionMatrix(_projScreen);
        this.director.present(cam, _frustum, 1);
        const head = new THREE.Vector3();
        const dir = new THREE.Vector3();
        const cast = (target: THREE.Vector3): string => {
          dir.subVectors(target, cam);
          const d = dir.length();
          dir.multiplyScalar(1 / d);
          const hit = this.physics.raycast(cam, dir, d + 2, this.playerCapsuleId);
          return hit ? hit.tag : 'miss';
        };
        let checked = 0;
        let headOk = 0;
        let crownOk = 0;
        let neckOk = 0;
        let jawClear = 0;
        const side = new THREE.Vector3();
        const rows: Array<{ id: string; scale: number; headY: number; centre: string; crown: string; neck: string; jaw: string }> = [];
        const skipped: string[] = [];
        for (const b of staged) {
          const r = b.rig.root;
          _sphereProbe.center.set(r.position.x, r.position.y + 0.9, r.position.z);
          _sphereProbe.radius = 1.4;
          if (!_frustum.intersectsSphere(_sphereProbe)) {
            skipped.push(`bot:${b.cid - 1} culled`);
            continue;
          }
          r.updateMatrixWorld(true);
          r.localToWorld(headCentre(b.rig, head));
          const tag = `bot:${b.cid - 1}`;
          const c = cast(head);
          const cr = cast(head.clone().add(new THREE.Vector3(0, 0.09 * b.rig.mesh.scale.y, 0)));
          const nk = cast(head.clone().add(new THREE.Vector3(0, -0.17 * b.rig.mesh.scale.y, 0)));
          // Only count bots the camera actually sees at all three points.
          const mine = (t: string): boolean => t === tag || t === `head:${tag}`;
          if (!mine(c) || !mine(cr) || !mine(nk)) {
            skipped.push(`${tag} occluded: ${c} / ${cr} / ${nk} cam ${cam.x.toFixed(1)},${cam.y.toFixed(1)},${cam.z.toFixed(1)} head ${head.x.toFixed(1)},${head.y.toFixed(2)},${head.z.toFixed(1)} feet ${b.pos.y.toFixed(2)}`);
            continue;
          }
          checked++;
          if (c === `head:${tag}`) headOk++;
          if (cr === `head:${tag}`) crownOk++;
          if (nk === tag) neckOk++;
          // Review-1: rays 0.25 m beside the jaw are air, not chest.
          side.subVectors(head, cam).setY(0).normalize();
          side.set(-side.z, 0, side.x).multiplyScalar(0.25 * b.rig.mesh.scale.y);
          const jy = -0.06 * b.rig.mesh.scale.y;
          const jl = cast(head.clone().add(side).setY(head.y + jy));
          const jr = cast(head.clone().sub(side).setY(head.y + jy));
          if (!mine(jl) && !mine(jr)) jawClear++;
          rows.push({ id: tag, scale: +b.rig.mesh.scale.y.toFixed(3), headY: +(head.y - b.pos.y).toFixed(3), centre: c, crown: cr, neck: nk, jaw: jl + ' / ' + jr });
        }
        for (const b of staged) b.setSimEnabled(true);
        return { staged: staged.length, checked, headOk, crownOk, neckOk, jawClear, rows, skipped };
      },

      /**
       * One bot fires through the REAL onShoot event path and a second bot 20 m
       * away hears it. Returns where the listener stored the sound relative to
       * the shooter's feet: it must be the feet, like every other memory.
       */
      heardProbe: () => {
        const a = this.bots[0];
        const b = this.bots[1];
        const cam = this.camera.position;
        let ax = cam.x + 10;
        let az = cam.z;
        for (let k = 0; k < 40 && !(this.hf.walkable(ax, az) && this.hf.walkable(ax + 20, az)); k++) {
          ax += 7;
          az += 5;
        }
        a.setSimEnabled(true);
        b.setSimEnabled(true);
        a.resetTo(new THREE.Vector3(ax, this.hf.height(ax, az), az), 0);
        b.resetTo(new THREE.Vector3(ax + 20, this.hf.height(ax + 20, az), az), 0);
        const eye = new THREE.Vector3(a.pos.x, a.pos.y + a.eyeHeight, a.pos.z);
        this.director.context.events.onShoot(a, eye, new THREE.Vector3(1, 0, 0), 0);
        const m = b.perception.memory.get(a.cid);
        return {
          heard: !!m,
          heardY: m ? Math.round(m.heardPos.y * 1000) / 1000 : null,
          shooterFeetY: Math.round(a.pos.y * 1000) / 1000,
          shooterEyeY: Math.round(eye.y * 1000) / 1000,
        };
      },

      /** Reset the drill scaffolding and hand the match back to the game loop. */
      finish: () => {
        for (const b of this.bots) b.setSimEnabled(true);
        this.zoneOverride = null;
        this.focusOverride = null;
        Bot.posing = true;
        this.playerActive = true;
        this.simPaused = false;
        this.syncZoneInfo();
        return true;
      },
    };

    (window as unknown as Record<string, unknown>).__AI_TEST__ = hooks;
  }
}
