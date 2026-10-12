# ERANGEL-web — PUBG-class FPS in Three.js (fully procedural)

BR-lite FPS: procedural Erangel-style 1200m island, bots, shrinking zone, loot.
**Hard rules: zero asset downloads (all textures/models/audio generated in code);
npm code deps allowed. Target: Intel HD 620 — avg >=30fps, 1% low >=24, <=400
draw calls at 1080p. three r185 / WebGL2 / TypeScript / Vite.**

## Commands

- `npx tsc --noEmit` — typecheck
- `npx vite build` — build (needed before capture; capture serves dist/)
- `node tools/capture.mjs --poses <a,b,c> --out review/shots/<item>/cycle-<n>` — screenshots on the real GPU (headless, ANGLE D3D11)
- `node tools/capture.mjs --bench --out review/bench/latest.json` — 30s benchmark (always headful; headless fps lies)
- `node tools/gate.mjs` — full mechanical gate (typecheck + build + bench + budgets). `--skip-bench` for quick iteration.
- `node tools/frame-profile.mjs --url <preview> --q medium --poses <a,b,c>` - parked-camera GPU/JS ms per scene layer (one boot, GPU timer queries). `capture.mjs --bench --uncapped --js-ms` measures the moving camera.
- `node tools/gpu-lock.mjs -- <command>` - wrap EVERY GPU command (capture, bench, profile, playtest/combat/ai tests) when lanes run in parallel.
- `node tools/gameplay-gate.mjs` - playtest + combat + AI suites against a fresh build.

## Architecture map

- `src/gen/` — all procedural generation: `noise.ts` (CPU, seeded from WORLD_SEED), `texgen.ts` (GPU TextureFactory: recipes bake albedo+height/normal/ORM sets; PERIODIC noise GLSL lib so textures tile), `terraingen.ts` (Heightfield: height/splat/roads/walkable)
- `src/materials/library.ts` — material recipes (one per surface category). ORM packing: r=AO, g=rough, b=metal; one texture assigned as aoMap+roughnessMap+metalnessMap.
- `src/world/` — terrain (splat via onBeforeCompile), sky (Sky addon + PMREM env bake), water
- `src/core/` — engine (fixed 60Hz step), renderer (ACES, PCFShadowMap — PCFSoft is deprecated in r183+), settings (quality dials — respect them), input
- `src/debug/shots.ts` — named camera POSES (add poses for new content there), `bench.ts` — scripted benchmark
- `review/reference/` — official PUBG stills for blind A/B comparison (see MANIFEST.md)
- `management/PROGRESS.md` — stream/cycle/verdict state. Update it when you finish a cycle.

## Gotchas (earned knowledge — do not rediscover)

- GLSL ES reserved words WILL silently break texgen recipes: never name variables `patch`, `sample`, `filter`, `input`, `output`, `buffer`, `flat`. Recipe shader errors surface as `[console.error]` lines in capture output — always check them.
- The texgen GLSL noise lattice takes ONE scalar period. Non-uniform scales must keep axes in an integer ratio with the SMALLER scale passed as the period, or the texture never tiles (rule documented atop src/materials/library.ts).
- Nothing driving ALBEDO may run below ~16 lattice cells per tile — low-frequency blobs baked into a texture tile in lockstep and no stochastic sampling hides them. Macro variation belongs in the surface shader at world scale.
- three applies fog AFTER tone mapping: fog color is a display-space value. Anything blending toward the haze must do it post-colorspace to match.
- Sky/water animate on a FRAME COUNTER, not wall clock, so captures are byte-reproducible. Keep it that way for anything animated that appears in review shots.
- Boot costs ~2min/pose in capture (splat/field map bake is 1M height queries). Batch all poses into ONE capture call per cycle; SPLAT_SIZE 1024→768 in terrain.ts is the approved lever if it gets worse.
- Headless capture MUST use ANGLE D3D11 (`--use-angle=d3d11` already set in capture.mjs). `--use-angle=gl` crashes this Intel driver's GPU process.
- Textures bake into render targets: albedo is an sRGB RT with HEIGHT in alpha (alpha stays linear). Author albedo in sRGB inside recipes; `srgb2lin` is applied by the wrapper.
- Terrain material is a patched MeshStandardMaterial; if you change its onBeforeCompile string, bump `customProgramCacheKey`.
- The 16-texture-unit limit is real on this GPU: terrain already uses ~11 units incl. env+shadow. Don't add per-category ORM sampling to terrain without dropping something.
- All world-gen must stay deterministic in WORLD_SEED (no Math.random in gen paths; use mulberry32/hash2).
- Keep new meshes within draw-call budget: merge static geometry per material, InstancedMesh for repeats. Check `calls:` printed by capture.

## Gotchas earned in the grounding pass (2026-09-06)

- **capture.mjs boots ONCE and re-poses in-page, so every pose must stage its own subject on EVERY apply.** The first gauntlet lost four of eight pairs because the viewmodel and the bot squad were only spawned when the BOOT pose asked for them; bots-mid also flagged `__SHOT_READY__` before its dynamic import resolved. main.ts shot mode now runs one `stage(name)` per apply and signals readiness only after async staging.
- **A hidden Browser-pane tab never fires requestAnimationFrame, and the loader awaits one per step** - the page sits at "renderer 5%" forever with no error. Diagnose through the headless harness (tools/capture.mjs, or a one-boot puppeteer script under tools/) against `npx vite preview --outDir dist --port 4700`.
- **The terrain DOES receive the real-time shadow map.** "No building shadows" was two confounds: at the default sun heading the village-street shadows fall away from the camera and foreshorten to a sliver, and the camera-hugging grass carpet (which samples shadows itself) sits over the terrain. Test bare terrain with shadows toggled, and compare like with like (a carpet-on frame against a carpet-off frame proves nothing).
- **Never clear the depth buffer for the viewmodel.** The rig used `renderer.clearDepth()` before its own projection, which left the frame's depth texture as "far" for every world pixel and silently disabled every depth-based post effect while a weapon was on screen. It now draws inside `gl.depthRange(0, VM_DEPTH_RANGE_MAX)` (0.02); post/ao.ts derives the rig distance from that constant and the camera near plane and passes everything in the band through.
- **Screen-space AO double-counts a sward.** Blades already shade themselves in vegLight (ao + sward-interior ambient); a 0.9 m hemisphere AO on top took the near field down ~40%. post/ao.ts carries a foliage mask (neighbour depth-step ratio + far-occluder fraction, blurred with the AO) and stands down where it fires.
- **The vegetation mask is 4.7 m/texel and disc-shaped; it cannot keep grass off a wall line.** Cards planted through a barn wall read as a translucent wall. Buildings AND props hand their footprints (the contact-decal caster list) to Vegetation, which indexes them on an 8 m grid and plants nothing inside a footprint plus a margin that scales with the caster (0.12 m at a fence post, 0.32 m at a barn).
- **Stage review poses with the sun in FRONT of the camera when the brief is about shadows or contact.** Every pose in the original set put the sun behind the lens, so each caster hid its own shadow and three blind panels reported "no cast shadows" for a shadow map that was working. house-close is now backlit from (30,76): the roof and crate shadows fall toward the camera and the shaded wall shows its sky fill.
- **Measure before you tune a lighting term.** The shade-side fill was set from one in-page uniform sweep (one boot, five variants, `renderer.properties.get(material).uniforms`) against the reference ratio (a clear-sky shadow measures ~0.60 of lit in display bytes). A 2.3x fill moved a barrel's shade side from 0.37 to 0.46 with lit faces under +2%: numbers a screenshot-by-eye pass would not have found.
- **Character yaw is the MESH convention: `rotation.y = atan2(dir.x, dir.z)` faces along `dir`** (charactergen authors the body forward on +Z; navigation.ts derives yaw the same way). `atan2(-dir.x, -dir.z)` is the camera convention and turns every staged bot the wrong way; the first bots-mid gauntlet frame had the "facing the lens" bot showing its back.
- **EYEPOINTS in buildings.ts deletes props around each entry in EVERY mode.** Only camera positions belong there, never a pose's look-at point, and check the literal prop coordinates first: (30,76) was 6.0 m from a haystack with a 6.5 m clearance and removed it from the village for players.
- **A depth-reading post effect must reject the viewmodel band at every read, not only at the centre pixel.** Neighbour and kernel taps that land on the rig read ~8 cm and register as far occluders; before the fix they stood the AO down in a ~180 px halo around the weapon outline.
- **Hidden diagnostics: `?off=ao` (or `?noao=1`) drops contact occlusion; `window.__PIPE__` exposes the post pipeline for in-page A/B without a reboot.**

## Parallel lanes (IMPORTANT)

Multiple visual streams edit disjoint files in ONE shared working tree at the
same time. Consequences for every executor:
- If `tsc` reports errors ONLY in files outside your ownership list, another
  lane is mid-cycle: ignore those errors and proceed. Your gate is: your OWN
  files typecheck-clean and `npx vite build --outDir dist-<your-item>` succeeds.
- If `vite build` fails on another lane's file, wait ~2 minutes and retry once
  or twice — their executor is mid-edit and coherent states return quickly.
- NEVER "fix" a file you do not own, even to unblock a build.
- Do not run plain `vite build` (it clobbers other lanes' preview); always use
  your own --outDir.

## Gotchas earned in the finish pass (2026-08-04)

- **Anything that must lie ON the ground uses `terrainSurfaceY()` (gen/terraingen.ts), never `hf.height()`.** The mesh draws flat triangles on a 2.34m lattice; across a hollow that triangle sits centimetres ABOVE the analytic curve, so a decal planted on `hf.height` is buried and only fragments surface — hard-edged dark shards.
- **A flat, up-facing card is intrinsically ~3x darker than the blades beside it** at this sun elevation, before any albedo choice. If it is also denied transmission and sheen and given the sward-interior ambient case, it renders as charcoal no matter how pale you make the colour. Light ground-lying geometry AS GROUND.
- **Module-level `const X = base * quality.dial` silently captures the default** — consts initialise before `parseBootParams()` applies the preset. Read quality dials inside a function or a constructor, never at module scope.
- **Never assign `ballistics.onTargetHit` after `new Match(...)`.** Match WRAPS the existing handler to install the damage router; a second bare assignment throws the router away and nothing in the game takes damage. Wrap, don't assign.
- **A gameplay test that asserts on side effects proves nothing about the mechanic.** The original playtest checked that firing consumed ammo and that a scripted `damageBot()` killed — both passed for six hours while no bullet ever damaged anyone. `tools/combat-test.mjs` fires real rounds and asserts health actually moves.
- **Fire SHORT BURSTS when testing hits.** A continuous 2.5s burst walks the muzzle several degrees up the recoil pattern and every later round misses high — correct weapon behaviour, useless as a hit test.
- **Late-session benchmarks on this laptop are not comparable.** The same build measured 13.3 and 6.6 fps ninety minutes apart under sustained load. Kill stray `vite preview`/Chrome processes and let it settle before trusting a number.
- Profile, don't guess. **`tools/profile.mjs`'s woody/near/cards/carpet rows were never wired** (no file reads those `?off=` keys; only veg, shadow, post and ao exist), so every profile.json before 2026-10-13 is five baseline runs. Use `node tools/frame-profile.mjs` (one boot, camera parked, GPU ms from EXT_disjoint_timer_query_webgl2, hides each scene layer or child in-page).

## Gotchas earned in the overnight pass (2026-10-13)

- **The August "6.6 fps" was mostly CPU on a moving camera, not GPU.** Parked, the medium frame was 42-49 ms of GPU and 2-3 ms of JS; moving, vegetation re-scattered its rings on the main thread (uncached analytic heights, full instance re-uploads). Measure both: `frame-profile.mjs` parked, `capture.mjs --bench` moving.
- **An ablation that bypasses the EffectComposer must clear.** The composer sets `renderer.autoClear = false`; a direct render without a clear reuses last frame's depth and early-z rejects the scene, so the "post costs 6-9 ms" reading was an artefact.
- **Island-wide merged or instanced meshes are never frustum-culled** (bounding spheres the size of the island), in the main AND the shadow pass. Spatial tiles (vegetation woody layer) cut its shadow share from ~7 ms to 0.2-2.5 ms.
- **Draw the terrain LAST among opaques** (renderOrder 900, sky 1000): early-z then rejects ground pixels under grass, props and buildings. The sky is shaded once into a cached cube at medium/low.
- **The vsync-off (`--uncapped`) bench is not the play experience on this driver:** with no frame pacing the GL queue fills and blocking calls show up as 200-1000 ms "JS" stalls. The gate's capped bench is the number.
- **The bench flies 10-17x player speed**, so every 6 m / 24 m vegetation cell crossing happens several times per second.
- **The remaining 1% low (12.5 vs 24) is GPU-bound, not JS** (CDP CPU profile of the capped medium bench, 05:20): inside the 70 long frames the main thread is idle 81% of the time and all JS adds up to ~0.9 s; the frames sit at exactly 50 / 67 / 83 ms (vsync-quantised), and 61 of 70 fall in the bench's high-altitude ORBIT over the whole island, only 9 in the low road pass where vegetation re-scatters. Cut worst-case GPU on wide aerial views (profile a 30 m AGL pose with frame-profile.mjs) before touching CPU paths.
- **Parallel lanes share ONE GPU:** wrap every capture, bench, profile and test in `node tools/gpu-lock.mjs -- <cmd>` (FIFO). Two lanes rendering at once corrupt each other's GPU timings. The lock runs commands under cmd.exe: no `VAR=x cmd` prefixes.
- **Unattended agents must never `rm` with globs** (`rm -f dir/*`): it raises a permission prompt and the agent waits forever with nobody awake. Overwrite in place.
- **Never `SendMessage` a running workflow agent:** it resumes a second copy of the agent from its transcript, and the two then edit the same files.
- **`terrainSurfaceY` is exact only inside `quality.terrainLod`** (300 m at medium, 220 m at low). Past it the terrain draws a 2x-coarser triangulation, so anything grounded far away at medium/low can float or sink by the coarse/fine difference.
- **rotate90 must match three's rotateY: (x,z) -> (z,-x) per quarter.** The old (-z,x) point-mirrored colliders and loot on every odd-rotation building (doors blocked, back walls passable).

## Review loop (visual items)

Executor builds → `vite build` → capture poses → 3-critic panel reads PNGs vs
`review/reference/` (blind A/B) → verdict files in `review/verdicts/` → fix →
repeat until panel majority WOWED or 8 cycles (then mark CAPPED in PROGRESS.md).
Critics are fresh-context and harsh; findings must be concrete and actionable.
