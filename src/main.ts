import * as THREE from 'three';
import { Engine } from './core/engine';
import { createRenderer } from './core/renderer';
import { Input } from './core/input';
import { parseBootParams, quality } from './core/settings';
import { TextureFactory } from './gen/texgen';
import { Heightfield, terrainSurfaceY } from './gen/terraingen';
import { vmLink } from './weapons/vm-link';
import { Terrain } from './world/terrain';
import { createAtmosphere, createFog } from './world/sky';
import { createWater } from './world/water';
import { FlyCamera } from './debug/flycam';
import { findPose, applyPose, signalReadyAfter } from './debug/shots';
import { BenchFly } from './debug/bench';
import { WORLD_SEED } from './gen/noise';
import { PhysicsWorld } from './player/physics';
import { PlayerController } from './player/controller';
import { Health } from './player/health';
import { Footsteps } from './player/footsteps';
import { Ballistics } from './weapons/ballistics';
import { Weapon } from './weapons/weapon';
import { CombatFX } from './weapons/fx';
import { Viewmodel } from './weapons/viewmodel';
import { AudioSystem } from './gen/audiogen';
import { Hud } from './ui/hud';
import { Match } from './match/match';
import { buildSettlements } from './world/buildings';
import { Vegetation } from './world/vegetation';
import { PostPipeline } from './post/pipeline';
import { AdaptiveResolution } from './core/adaptive';
import { Minimap } from './ui/minimap';

const loadbar = document.getElementById('loadbar')!;
const loadstep = document.getElementById('loadstep')!;
const loading = document.getElementById('loading')!;

function progress(pct: number, label: string): Promise<void> {
  (loadbar as HTMLElement).style.width = `${pct}%`;
  loadstep.textContent = label;
  return new Promise((r) => requestAnimationFrame(() => r()));
}

async function boot(): Promise<void> {
  const params = parseBootParams();
  const container = document.getElementById('app')!;
  const urlqEarly = new URLSearchParams(location.search);

  await progress(5, 'renderer');
  const renderer = createRenderer(container);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(74, window.innerWidth / window.innerHeight, 0.08, quality.drawDistance);
  scene.add(camera); // viewmodel rig renders as a camera child
  const engine = new Engine(renderer, scene, camera);

  await progress(15, 'baking materials');
  const factory = new TextureFactory(renderer);

  await progress(30, 'generating terrain');
  const hf = new Heightfield(params.seedOverride ?? WORLD_SEED);
  const terrain = new Terrain(hf, factory);
  await terrain.build((done, total) => progress(30 + (done / total) * 40, `terrain ${done}/${total}`));
  scene.add(terrain.group);

  await progress(75, 'atmosphere');
  const atmo = createAtmosphere(params.timeOfDay);
  scene.add(atmo.sky, atmo.sun, atmo.sun.target, atmo.hemi);
  scene.fog = createFog();
  atmo.bakeEnvironment(renderer, scene);

  await progress(85, 'sea');
  scene.add(createWater());

  await progress(88, 'settlements');
  const physics = new PhysicsWorld(hf);
  const built = buildSettlements(hf, factory, physics);
  scene.add(built.group);

  // Ablation switches for the perf pass: ?off=veg,trees,shadow,post,terrain.
  // Guessing at a bottleneck on an unfamiliar GPU wastes more time than
  // measuring it, so every major consumer can be removed independently and
  // benched (tools/profile.mjs drives this).
  const off = new Set((urlqEarly.get('off') ?? '').split(',').filter(Boolean));
  if (off.has('shadow')) renderer.shadowMap.enabled = false;

  await progress(92, 'vegetation');
  if (!off.has('veg')) {
    const vegetation = new Vegetation(hf, camera, physics, (params.seedOverride ?? WORLD_SEED) + 5000, built.footprints);
    scene.add(vegetation.group);
    engine.add(vegetation);
  }

  // Post pipeline (SMAA/bloom/grade). ?nopost=1 for raw A/B comparison.
  let post: PostPipeline | null = null;
  if (!urlqEarly.has('nopost') && !(urlqEarly.get('off') ?? '').includes('post')) {
    post = new PostPipeline(renderer, scene, camera);
    post.setSize(window.innerWidth, window.innerHeight);
    engine.pipeline = post;
    // Capture-harness hook: A/B a post effect in-page without a reboot.
    window.__PIPE__ = post;
  }
  // Dynamic resolution holds the frame-rate floor by trading pixels, which on
  // this GPU is the only lever that does not delete content. Review captures
  // and benches pin it via ?scale= / ?adaptive=0 so their frames stay
  // comparable between cycles.
  if (params.mode === 'game') engine.add(new AdaptiveResolution(renderer, post, 30));

  // Shadow map cadence (quality.shadowEvery > 1, the play presets). The map
  // stops rendering on its own and world/bld-shadow.ts (fitSunShadowPre, on
  // scene.onBeforeRender, which runs before three's shadow pass) decides per
  // frame: every Nth frame, plus any frame the live map's box no longer covers
  // the view. Deterministic in the frame sequence, so captures stay
  // reproducible. Measured GPU: see the perf-render lines in PROGRESS.md.
  if (quality.shadowEvery > 1) renderer.shadowMap.autoUpdate = false;

  // Sun light follows the camera (bld-shadow.ts re-places it for the shadow
  // fit on the frames the map renders).
  engine.onBeforeRender(() => {
    const p = camera.position;
    atmo.sun.target.position.set(p.x, 0, p.z);
    atmo.sun.position.copy(atmo.sunDir).multiplyScalar(500).add(atmo.sun.target.position);
    // Ground chunk LOD (play presets only; a no-op on ultra).
    terrain.updateLod(camera.position);
  });
  // Sky cache band refresh (play presets only; a no-op on ultra). It renders
  // into its own target, so it runs at the head of the frame's render call
  // (post.preRender), inside whatever the bench and the profiler time.
  if (post) post.preRender.push(() => atmo.updateSkyCache(renderer));
  else engine.onBeforeRender(() => atmo.updateSkyCache(renderer));

  await progress(95, 'systems');
  const urlq = new URLSearchParams(location.search);

  if (params.mode === 'shot' && params.shot) {
    if (!findPose(params.shot)) throw new Error(`Unknown shot pose '${params.shot}'`);

    // ---- Per-pose STAGING, run on every apply. ---------------------------
    // capture.mjs boots the world ONCE per cycle and re-poses in-page, so a
    // pose's subject (the viewmodel, the muzzle flash, a bot squad) has to be
    // staged by the re-pose path, not only by whichever pose happened to boot.
    // The first gauntlet lost four of its eight pairs to exactly that: after a
    // terrain boot, weapon-hip/weapon-ads re-posed with no rig, bots-mid with
    // no bots (and its readiness flag fired before the character module had
    // even loaded), and house-close was aimed at a field. Readiness is now
    // signalled only after the pose's async staging has finished.
    const fakePlayer = {
      ads: params.shot === 'weapon-ads',
      speed2D: 0,
      isSprinting: false,
      yaw: 0,
      pitch: 0,
    } as unknown as PlayerController;
    const staged = new THREE.Group();
    staged.name = 'shot-stage';
    scene.add(staged);
    let epoch = 0;
    let frameNo = 0;
    let flashAt = -1;
    const muzzle = new THREE.Vector3();
    const camEuler = new THREE.Euler();
    let charGen: typeof import('./gen/charactergen') | null = null;
    const rigs: import('./gen/charactergen').CharacterRig[] = [];
    // The rig and the combat FX are built on the FIRST weapon pose, not at
    // boot. CombatFX no longer carries scene lights (fx.ts, review wpn-5; the
    // flash lights the weapon through a shader term), but a terrain capture
    // still has no use for either. The rig also pays its vertex-AO bake at
    // construction.
    let vm: Viewmodel | null = null;
    let fx: CombatFX | null = null;

    const syncFake = (name: string) => {
      camEuler.setFromQuaternion(camera.quaternion, 'YXZ');
      fakePlayer.yaw = camEuler.y;
      fakePlayer.pitch = camEuler.x;
      fakePlayer.ads = name === 'weapon-ads';
    };

    // A squad posed RELATIVE to the camera, on the ground, with a line-of-sight
    // check against the settlement colliders and the terrain: a bot the camera
    // cannot see is not a bot in the frame, whatever the pose name promises.
    const stageBots = async (myEpoch: number) => {
      if (!charGen) charGen = await import('./gen/charactergen');
      if (myEpoch !== epoch) return;
      const { buildCharacter, poseCharacter } = charGen;
      const fwd = new THREE.Vector3();
      camera.getWorldDirection(fwd);
      fwd.y = 0;
      fwd.normalize();
      const right = new THREE.Vector3(-fwd.z, 0, fwd.x);
      // Mesh convention (charactergen faces +Z; navigation.ts derives yaw as
      // atan2(dirX, dirZ)): this is the yaw that faces AWAY down the view
      // axis, so a relative yaw of PI turns a bot toward the lens.
      const camYaw = Math.atan2(fwd.x, fwd.z);
      // [forward m, lateral m, yaw rel. to the view axis (0 = facing away
      //  from the lens, PI = facing it), speed01, crouch]
      // Close enough to read as people, not as fence posts: the reference
      // frame for this pair is an over-the-shoulder shot at a few metres.
      const spots: [number, number, number, number, number][] = [
        [8, -2.2, Math.PI * 0.5 + 0.2, 0.9, 0],  // running across, near, a little toward the lens
        [13, 3.2, Math.PI - 0.3, 0, 0],          // standing, turned toward the lens
        [21, 6.5, -Math.PI * 0.5 + 0.4, 0.5, 1], // crouched, side-on
        [32, -4.5, 0.25, 0.7, 0],                // running away
      ];
      const dir = new THREE.Vector3();
      const chest = new THREE.Vector3();
      spots.forEach(([d, s, yawRel, speed, crouch], i) => {
        let rig = rigs[i];
        if (!rig) {
          rig = buildCharacter(4000 + i * 31);
          rigs[i] = rig;
        }
        // Slide sideways until the chest is visible from the camera; if no
        // probe clears, keep the composed spot rather than the last probe.
        let x = camera.position.x + fwd.x * d + right.x * s;
        let z = camera.position.z + fwd.z * d + right.z * s;
        for (let attempt = 0; attempt < 6; attempt++) {
          const lateral = s + (attempt % 2 === 0 ? 1 : -1) * Math.ceil(attempt / 2) * 3.0;
          const px = camera.position.x + fwd.x * d + right.x * lateral;
          const pz = camera.position.z + fwd.z * d + right.z * lateral;
          if (!hf.walkable(px, pz)) continue;
          // The probe height rides hf.height like physics.raycastTerrain does,
          // so the ray and the terrain it is tested against agree.
          chest.set(px, hf.height(px, pz) + 1.3, pz);
          dir.copy(chest).sub(camera.position);
          const len = dir.length();
          dir.divideScalar(len);
          const hit = physics.raycast(camera.position, dir, len, -1);
          if (!hit || hit.distance > len - 0.6) {
            x = px;
            z = pz;
            break;
          }
        }
        // On the RENDERED ground plane, not the analytic curve (CLAUDE.md).
        rig.root.position.set(x, terrainSurfaceY(hf, x, z), z);
        rig.root.rotation.y = camYaw + yawRel;
        poseCharacter(rig, { walkPhase: i * 1.7, speed01: speed, aimPitch: 0, crouch, dead: 0 });
        staged.add(rig.root);
      });
    };

    const stage = (name: string): boolean => {
      const pose = findPose(name);
      if (!pose) return false;
      epoch++;
      const myEpoch = epoch;
      window.__SHOT_READY__ = undefined;
      applyPose(camera, hf, pose);
      camera.updateMatrixWorld(true);
      syncFake(name);
      staged.clear();
      // Retire any held capture FX (a 2.5 s muzzle flash is held, not aged)
      // from the previous pose. The viewmodel's own wrapper bumps this too
      // once it exists; bumping twice is harmless.
      vmLink.poseEpoch++;
      const weaponPose = name.startsWith('weapon-');
      if (weaponPose && !vm) {
        fx = new CombatFX(camera);
        scene.add(fx.group);
        engine.add(fx);
        // The rig wraps window.__APPLY_POSE__ (this function) at construction
        // to track its own aim state and fov per pose; from here on the
        // harness calls the wrapper.
        vm = new Viewmodel(camera, factory, fakePlayer, null as unknown as Weapon);
        engine.add(vm);
      }
      if (vm) vm.rig.visible = weaponPose;
      flashAt = name === 'weapon-hip' ? frameNo + 10 : -1;
      const finish = () => {
        if (myEpoch === epoch) signalReadyAfter(myEpoch === 1 ? 40 : 30, renderer);
      };
      if (name === 'bots-mid') {
        // A staging failure must still flag readiness, or capture.mjs waits
        // out a 60 s timeout that names no cause.
        stageBots(myEpoch).then(finish, (err: unknown) => {
          console.error('[shot] bots-mid staging failed', err);
          finish();
        });
      } else {
        finish();
      }
      return true;
    };
    window.__APPLY_POSE__ = stage;
    engine.add({
      update: () => {
        frameNo++;
        if (frameNo === flashAt && vm && fx) {
          vm.muzzleWorld(muzzle);
          fx.muzzleFlash(muzzle, 2.5);
          const dir = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
          fx.tracer(muzzle.clone().addScaledVector(dir, 2), muzzle.clone().addScaledVector(dir, 26));
        }
      },
    });
    window.__APPLY_POSE__(params.shot);
  } else if (params.mode === 'bench') {
    engine.add(new BenchFly(engine, hf));
  } else if (urlq.has('fly')) {
    const input = new Input(renderer.domElement);
    camera.position.set(-20, hf.height(-20, 82) + 1.8, 82);
    camera.lookAt(120, hf.height(120, 100) + 3, 100);
    engine.add(new FlyCamera(camera, input));
  } else {
    // ---- Game mode: player + weapon + FX + audio + HUD ----
    const input = new Input(renderer.domElement);
    const audio = new AudioSystem();

    // Deploy gate: first click locks the pointer and drops you in.
    const deploy = document.createElement('div');
    deploy.style.cssText =
      'position:fixed;inset:0;z-index:40;display:flex;flex-direction:column;align-items:center;' +
      'justify-content:center;gap:10px;background:rgba(5,7,9,0.55);color:#e8eef2;' +
      "font-family:'Segoe UI',system-ui,sans-serif;pointer-events:none;transition:opacity 0.4s;";
    deploy.innerHTML =
      '<div style="font-size:40px;letter-spacing:12px;font-weight:200">ERANGEL</div>' +
      '<div style="font-size:13px;letter-spacing:3px;color:#d9a12b">CLICK TO DEPLOY</div>' +
      '<div style="font-size:11px;letter-spacing:1px;color:#93a3ad">WASD move &nbsp; SHIFT sprint &nbsp; RMB aim &nbsp; R reload &nbsp; F pick up &nbsp; C crouch &nbsp; M map</div>';
    document.body.appendChild(deploy);
    document.addEventListener(
      'pointerlockchange',
      () => {
        // Only during play: at 'won'/'dead' the gate (z 40) would stack over
        // the HUD's end overlay (z 10). The end branch removes it anyway.
        if (match.state !== 'playing') return;
        deploy.style.opacity = document.pointerLockElement ? '0' : '1';
      }
    );

    const spawnX = 10, spawnZ = 95;
    const spawn = new THREE.Vector3(spawnX, hf.height(spawnX, spawnZ), spawnZ);
    const player = new PlayerController(camera, input, physics, spawn);
    const health = new Health();
    const ballistics = new Ballistics(physics);
    const fx = new CombatFX(camera);
    scene.add(fx.group);
    const weapon = new Weapon(camera, input, player, ballistics);
    const viewmodel = new Viewmodel(camera, factory, player, weapon);

    // Feedback hook FIRST — Match wraps it with the damage router.
    ballistics.onTargetHit = (bh) => {
      const tag = bh.hit.tag.replace('head:', '');
      if (tag.startsWith('bot:')) {
        hudRef?.showHitmarker();
        audio.play(bh.hit.tag.startsWith('head:') ? 'headshot' : 'hit', { volume: 0.5 });
      }
    };

    const match = new Match(scene, hf, physics, ballistics, player, health, camera, audio, built.lootSpots);
    const hud = new Hud(weapon, health, match, player);
    let hudRef: Hud | null = hud;
    // The player's own bullets must ignore the player's own capsule: the muzzle
    // sits inside it, and any pose that clips the head sphere would otherwise
    // score a self-headshot.
    weapon.ownerCapsuleId = match.playerCapsule;

    match.onKillFeed = (e) => hud.addFeedLine(e.text);
    match.onStateChange = (s) => {
      if (s === 'won' || s === 'dead') {
        hud.showEnd(s, match.kills, match.aliveCount);
        deploy.remove();
        document.exitPointerLock();
        // R redeploys once the match is over.
        window.addEventListener('keydown', (e) => {
          if (e.code === 'KeyR') location.reload();
        });
      }
    };
    health.onDamage = (amount) => {
      shotStats.damageTaken += amount;
      // Amount drives the arc width; direction flows through Hud's pendingDir.
      hud.showDamage(amount);
    };
    // Fall damage: the controller measures the landing, Health owns the number.
    // Without this line the whole landing model is computed and then discarded.
    player.onFallDamage = (amount) => health.damage(amount, 0, 0);
    health.onDeath = () => match.playerDied();
    const _muzzle = new THREE.Vector3();

    weapon.onShot = () => {
      viewmodel.triggerKick();
      viewmodel.muzzleWorld(_muzzle);
      fx.muzzleFlash(_muzzle);
      audio.play('shot', { volume: 0.9, detuneJitter: 0.04 });
      for (const bot of match.bots) bot.hearShot(player.position);
    };
    weapon.onReloadStart = () => {
      viewmodel.triggerReload();
      audio.play('mag-out');
      setTimeout(() => audio.play('mag-in'), 1400);
      setTimeout(() => audio.play('bolt'), 2300);
    };
    weapon.onDryFire = () => audio.play('dry');
    ballistics.onImpact = (hit) => {
      fx.impact(hit);
      audio.playAt('step-dirt', hit.point.x - camera.position.x, hit.point.y - camera.position.y, hit.point.z - camera.position.z, 10);
    };
    // NOTHING may assign ballistics.onTargetHit below this line. The hit
    // feedback is installed ABOVE, before `new Match(...)`, precisely so Match
    // can wrap it into the damage router; a second bare assignment here threw
    // that router away and was why no bullet — from the player or from a bot —
    // ever removed a single point of health. Wrap the existing handler instead.
    ballistics.onTrace = (from, to) => {
      if (from.distanceToSquared(camera.position) > 25) fx.tracer(from, to);
    };
    ballistics.listenerPos = camera.position;
    ballistics.onWhiz = () => audio.play('whiz', { volume: 0.55, detuneJitter: 0.25 });

    // Counters for tools/combat-test.mjs. The original playtest proved ammo
    // left the magazine; it never proved a bullet arrived anywhere, which is
    // exactly the gap that let "nothing takes damage" survive to the player.
    const shotStats = { fired: 0, impacts: 0, targetHits: 0, botShots: 0, damageTaken: 0, tags: [] as string[] };
    const prevOnShot = weapon.onShot;
    weapon.onShot = () => { shotStats.fired++; prevOnShot?.(); };
    const prevKillFeed = match.onKillFeed;
    match.onKillFeed = (e) => { shotStats.botShots++; prevKillFeed?.(e); };
    const prevImpact = ballistics.onImpact;
    ballistics.onImpact = (hit, dir) => { shotStats.impacts++; prevImpact?.(hit, dir); };
    const prevTarget = ballistics.onTargetHit;
    ballistics.onTargetHit = (bh) => {
      shotStats.targetHits++;
      shotStats.tags.push(bh.hit.tag);
      prevTarget?.(bh);
    };

    engine.add(player);
    engine.add(weapon);
    engine.add({ fixedUpdate: (dt) => ballistics.fixedUpdate(dt) });
    engine.add({ fixedUpdate: (dt) => match.fixedUpdate(dt), update: (dt) => match.update(dt) });
    engine.add(viewmodel);
    engine.add(fx);
    engine.add(new Footsteps(player, hf, audio));
    engine.add({
      fixedUpdate: () => {
        if (input.wasPressed('interact') && match.state === 'playing') {
          const item = match.lootInReach();
          if (item) {
            match.loot.take(item);
            if (item.type === 'ammo') {
              weapon.reserve += 30;
              audio.play('pickup', { volume: 0.7 });
            } else {
              health.heal(item.type === 'medkit' ? 75 : 15);
              audio.play('heal', { volume: 0.7 });
            }
          }
        }
      },
    });
    engine.add({ update: (dt) => hud.update(dt) });
    const minimap = new Minimap(hf);
    engine.add({
      update: () => {
        if (input.wasPressed('map')) minimap.toggleFull();
        minimap.update(player, match.zone);
      },
    });
    engine.add({
      update: () => {
        const d = Math.hypot(player.position.x - match.zone.center.x, player.position.z - match.zone.center.z);
        audio.setZoneProximity(match.zone.radius - d);
      },
    });
    engine.add({ update: () => input.endFrame() });

    // Scripted-playtest hooks (tools/playtest.mjs). Read-only state plus two
    // levers the harness needs; harmless if untouched in normal play.
    (window as unknown as Record<string, unknown>).__TEST__ = {
      state: () => ({
        playerPos: player.position.toArray(),
        playerHp: health.hp,
        playerDead: health.dead,
        ammo: weapon.ammo,
        reserve: weapon.reserve,
        kills: match.kills,
        alive: match.aliveCount,
        botsAlive: match.bots.filter((b) => b.alive).length,
        zoneRadius: match.zone.radius,
        zonePhase: match.zone.phaseIndex,
        matchState: match.state,
        lootNearby: match.lootInReach()?.type ?? null,
      }),
      damageBot: (i: number, amt: number) => {
        const b = match.bots[i];
        if (b && b.alive) {
          b.damage(amt);
          if (!b.alive) match.kills++;
        }
      },
      ffwdZone: (seconds: number) => {
        for (let s = 0; s < seconds * 2; s++) match.zone.update(0.5);
      },
      teleport: (x: number, z: number) => {
        player.position.set(x, hf.height(x, z), z);
      },
      /** Shot bookkeeping + the health of the bot the player is aiming at. */
      combat: () => {
        const aim = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
        const hit = physics.raycast(camera.position, aim, 400, -1);
        const tag = hit?.tag.replace('head:', '') ?? '';
        const idx = tag.startsWith('bot:') ? parseInt(tag.slice(4), 10) : -1;
        const target = idx >= 0 ? match.bots[idx] : match.bots.find((b) => b.alive);
        return {
          ...shotStats,
          playerHp: health.hp,
          targetHp: target ? target.hp : -1,
          aimTag: hit?.tag ?? 'nothing',
          aimDist: hit ? hit.distance : -1,
          // Whole-field evidence, so a wrong-bot lookup in the probe cannot be
          // mistaken for damage not landing.
          minBotHp: Math.min(...match.bots.map((b) => b.hp)),
          botsAlive: match.bots.filter((b) => b.alive).length,
          lastHitTags: shotStats.tags.slice(-4),
        };
      },
      /** Walk the player onto the nearest loot and press the pickup path. */
      lootProbe: () => {
        const item = match.loot.items.find((i) => !i.taken);
        if (!item) return { picked: false, type: null, dist: -1, before: 0, after: 0 };
        player.position.set(item.pos.x, hf.height(item.pos.x, item.pos.z), item.pos.z);
        const near = match.lootInReach();
        const before = weapon.reserve;
        const beforeHp = health.hp;
        if (near) {
          match.loot.take(near);
          if (near.type === 'ammo') weapon.reserve += 30;
          else health.heal(near.type === 'medkit' ? 75 : 15);
        }
        return {
          picked: !!near,
          type: near?.type ?? null,
          dist: near ? player.position.distanceTo(near.pos) : -1,
          before,
          after: weapon.reserve,
          healedFrom: beforeHp,
        };
      },
      /** Drive the player into a building wall and report how far it got. */
      solidProbe: () => {
        const box = physics.firstBox('building');
        if (!box) return { blocked: false, penetration: -1 };
        const cx = (box.min.x + box.max.x) / 2;
        const cz = (box.min.z + box.max.z) / 2;
        const startX = cx + (box.max.x - box.min.x) / 2 + 3.5;
        player.position.set(startX, hf.height(startX, cz), cz);
        for (let i = 0; i < 240; i++) {
          const res = physics.moveCapsule(player.position, new THREE.Vector3(-0.05, 0, 0), 0, 1 / 60, 0.38);
          player.position.copy(res.pos);
        }
        const penetration = Math.max(0, box.max.x - player.position.x);
        return { blocked: player.position.x > box.max.x - 0.5, penetration };
      },
      // Stage a firefight for review captures: drop the player at `dist` metres
      // from a living bot, aiming at its chest. The bot's own AI does the rest.
      encounter: (dist = 16, botIndex = -1) => {
        deploy.style.display = 'none';
        const candidates =
          botIndex >= 0 ? [match.bots[botIndex]] : match.bots.filter((b) => b.alive);
        for (const bot of candidates) {
          if (!bot || !bot.alive) continue;
          for (let a = 0; a < 12; a++) {
            const ang = (a / 12) * Math.PI * 2;
            const px = bot.pos.x + Math.sin(ang) * dist;
            const pz = bot.pos.z + Math.cos(ang) * dist;
            if (!hf.walkable(px, pz)) continue;
            // Clear line of sight from eye to bot chest, or try the next angle.
            const eye = new THREE.Vector3(px, hf.height(px, pz) + 1.68, pz);
            const chest = new THREE.Vector3(bot.pos.x, bot.pos.y + 1.25, bot.pos.z);
            const dir = chest.clone().sub(eye);
            const range = dir.length();
            const hit = physics.raycast(eye, dir.normalize(), range - 0.8);
            if (hit && hit.kind === 'terrain') continue;
            player.position.set(px, hf.height(px, pz), pz);
            const dx = bot.pos.x - px;
            const dz = bot.pos.z - pz;
            player.yaw = Math.atan2(-dx, -dz);
            player.pitch = Math.atan2(chest.y - eye.y, Math.hypot(dx, dz));
            return true;
          }
        }
        return false;
      },
    };
  }

  // Pre-compile every program the built world needs (pre-rcore-7). Without it
  // each material compiles synchronously on first sight, an FXC compile on
  // ANGLE/D3D11 of 100 ms to over 1 s for terrain/sky/vegetation, and those
  // stalls landed in the first seconds of play. r185's compile() walks
  // scene.traverseVisible with no frustum test, so off-screen chunks are
  // covered; shadow-depth variants compile on the first rendered frame.
  // Not in shot mode: pose staging signals __SHOT_READY__ on its own rAF count,
  // which fired while this await still held the loader over the canvas, so the
  // first poses of a capture photographed the loading screen. Review captures
  // do not care about first-sight compile stalls.
  if (params.mode !== 'shot') {
    await progress(97, 'compiling shaders');
    try {
      await renderer.compileAsync(scene, camera);
    } catch (err) {
      console.warn('[boot] shader precompile failed; compiling on first use', err);
    }
  }

  engine.start();
  await progress(100, 'ready');
  loading.classList.add('done');
}

boot().catch((err) => {
  loadstep.textContent = `BOOT FAILED: ${err instanceof Error ? err.message : String(err)}`;
  (loadstep as HTMLElement).style.color = '#e05a4e';
  console.error(err);
});
