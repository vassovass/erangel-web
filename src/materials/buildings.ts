import type { MaterialRecipe } from '../gen/texgen';
import { quality } from '../core/settings';

// Building surface recipes — owned by the buildings stream (3), separate from
// the terrain stream's library.ts. Erangel rural kit: weathered plaster,
// rusted sheet-metal roofs, sun-bleached plank wood, fired brick, straw.
//
// Scale discipline: these textures are read at 1-4 m. Anything with a feature
// larger than ~1 m belongs in per-building vertex colour (world/buildings.ts
// tints each building and darkens the band under the eaves), NOT in the tile —
// macro-scale noise inside a 2.6 m tile is what made the walls read blotchy.

/**
 * Relief strength, stated at the 1024 reference bake.
 *
 * texgen's sobel pass computes `uStrength = normalStrength * size * 0.012` with
 * its taps one texel apart, so the baked slope per unit UV is already
 * resolution-independent for any feature the bake resolves. The old relief()
 * getter pinned uStrength itself, which made the slope inversely proportional
 * to textureSize: play at 'medium' (512) carried twice the relief the review
 * panels judged at 'ultra' (1024). These are relief(k) evaluated at 1024
 * (k / 12.288), so ultra is unchanged and medium now matches it.
 */
const R1024 = 1024 * 0.012;

/**
 * Top-octave cap. texgen rule 3 (library.ts): no octave may exceed
 * textureSize/4 lattice cells per tile, or the noise aliases into per-texel
 * static that is baked into BOTH albedo and height (and so into the normal
 * map). `cells` is the base octave's lattice cells per tile; returns how many
 * octaves fit under the bound at the current bake size, never fewer than one.
 */
function oct(cells: number, want: number): number {
  const bound = Math.max(64, quality.textureSize) / 4;
  let n = 1;
  while (n < want && cells * Math.pow(2, n) <= bound) n++;
  return n;
}

export const plasterRecipe: MaterialRecipe = {
  name: 'plaster',
  period: 6,
  normalStrength: 5.0 / R1024,
  aoStrength: 0.95,
  // A getter: octave counts follow quality.textureSize (read at bake time).
  // Every lattice multiplier lands on an INTEGER cell count per tile (period 6),
  // and every anisotropic term passes its SMALLER scale as the period with the
  // other axis an integer multiple of it, so the tile wraps on both axes.
  get glsl() {
    return /* glsl */ `
void materialSample(in vec2 uv, out vec3 albedo, out float height, out float rough, out float metal) {
  vec2 p = uv * uPeriod;

  // Stucco tooth (102 cells), plus a finer layer only where the bake resolves it.
  float grain = fbm(p * 17.0, uPeriod * 17.0, ${oct(102, 2)}, 0.5);
  float micro = ${quality.textureSize >= 1024 ? 'fbm(p * 23.0, uPeriod * 23.0, 1, 0.5)' : '0.5'};
  // Trowel mottling at two scales, both on the tiling lattice.
  float mottle = wfbm(p * 3.0, uPeriod * 3.0, 0.7, 3);
  float mottleB = wfbm(p * 7.0 + 13.3, uPeriod * 7.0, 0.9, ${oct(42, 3)});
  mottle = mottle * 0.62 + mottleB * 0.38;
  // MID-FREQUENCY relief: trowel swirl at ~9 cm and float marks at ~20 cm. The
  // old height carried only 2-3 cm grain, so past 10 m the wall shaded as a
  // perfect plane once that grain mipped away.
  float swirl = wfbm(p * 5.0 + 4.1, uPeriod * 5.0, 1.2, ${oct(30, 3)});
  float floatM = fbm(p * 2.0 + 8.3, uPeriod * 2.0, 3, 0.55);

  // Render loss. ONLY the loss FIELD is baked, into the metal slot (plaster is
  // a dielectric, so ORM blue is free and the material drops its metalnessMap).
  // world/buildings.ts reads it from the ORM texel it already fetches and gates
  // it with a world-space cluster field, then paints the scratch coat and a
  // world-coursed brick into the gated part. Baked into albedo, any gate inside
  // a 2.6 m tile stamps the identical chip cluster once per tile (the c1 frames
  // showed exactly that), so nothing below ~16 cells per tile drives albedo
  // here any more. 18 cells per tile.
  float dmgN = wfbm(p * 3.0 + 7.7, uPeriod * 3.0, 1.1, ${oct(18, 4)});
  float hair = smoothstep(0.86, 0.97, ridged(p * 9.0 + 3.1, uPeriod * 9.0, ${oct(54, 3)}));
  float crack = smoothstep(0.89, 0.97, ridged(p * 4.0, uPeriod * 4.0, ${oct(24, 4)}));

  vec3 clean = vec3(0.595, 0.575, 0.525);
  vec3 soiled = vec3(0.420, 0.392, 0.336);

  albedo = mix(clean, soiled, smoothstep(0.28, 0.72, mottle) * 0.66);
  albedo *= 0.93 + grain * 0.10 + micro * 0.05 + (swirl - 0.5) * 0.06;
  albedo *= 1.0 - crack * 0.30;
  albedo *= 1.0 - hair * 0.22;

  // A shallow dent where the field peaks: uneven render where the gate keeps the
  // colour, the edge of the loss where it does not.
  float dent = smoothstep(0.62, 0.76, dmgN);
  height = 0.60 + grain * 0.06 + micro * 0.03 + swirl * 0.14 + floatM * 0.10
         - dent * 0.12 - crack * 0.26 - hair * 0.10;
  rough = 0.80 + mottle * 0.10 + swirl * 0.05;
  metal = clamp((dmgN - 0.50) / 0.35, 0.0, 1.0);
}
`;
  },
};

export const roofMetalRecipe: MaterialRecipe = {
  name: 'roofMetal',
  period: 8,
  normalStrength: 11.0 / R1024,
  aoStrength: 0.8,
  get glsl() {
    return /* glsl */ `
void materialSample(in vec2 uv, out vec3 albedo, out float height, out float rough, out float metal) {
  vec2 p = uv * uPeriod;
  // RIB AXIS. gableRoof builds the slab as BoxGeometry(slope, t, runD) and maps
  // UVs BEFORE the rotate, so on the top face uv.x runs DOWN-SLOPE and uv.y runs
  // along the ridge. A rib is a line of constant phase, so varying the sinusoid
  // along uv.y makes ribs that run down-slope — which is the direction water has
  // to leave by. Varying along uv.x (the old code) dammed the roof and, at
  // uPeriod*6 = 48 cycles across a 2.8 m tile (21 texels/cycle at 1024), moired
  // into the diagonal chevron hatch on every slope in the set. At 3.0 the rib
  // pitch is ~11.6 cm / 42 texels per cycle, which is plausible sheet and does
  // not alias. Panel end-laps then run ACROSS the slope, i.e. along uv.x.
  float corr = sin(uv.y * uPeriod * 6.2831 * 3.0) * 0.5 + 0.5;
  float seam = smoothstep(0.04, 0.0, abs(fract(uv.x * uPeriod) - 0.5) - 0.46);
  // 9 cells per tile: the old 1.1 multiplier put 8.8 cells on a period of 8.8,
  // so the lattice never closed at the tile edge.
  float rustMask = wfbm(p * 1.125, uPeriod * 1.125, 2.0, 4);
  float rust = smoothstep(0.45, 0.75, rustMask);
  float deepRust = smoothstep(0.65, 0.88, rustMask);
  float speck = fbm(p * 16.0, uPeriod * 16.0, ${oct(128, 3)}, 0.5);
  // Streaks of rust bleeding down the corrugations. Smaller scale passed as the
  // period (4 cells), the other axis 16x that, so both axes wrap.
  float bleed = smoothstep(0.58, 0.86, fbm(vec2(p.x * 0.5, p.y * 8.0), uPeriod * 0.5, 2, 0.55));
  // Lap courses: each sheet overlaps the one below, so the height ramps across a
  // course and drops at the lap. That step is a shadow line every course.
  float lap = fract(uv.x * uPeriod);

  vec3 paint = vec3(0.42, 0.24, 0.18);      // faded oxide-red paint
  vec3 rustCol = vec3(0.44, 0.26, 0.12);
  vec3 deepRustCol = vec3(0.28, 0.15, 0.08);
  albedo = mix(paint, rustCol, rust);
  albedo = mix(albedo, deepRustCol, deepRust * (0.5 + speck * 0.5));
  albedo = mix(albedo, rustCol * 0.8, bleed * 0.35);
  albedo *= 0.85 + corr * 0.2 + speck * 0.1;
  albedo *= 1.0 - seam * 0.35;

  height = 0.42 + corr * 0.22 + lap * 0.16 - seam * 0.25 - deepRust * 0.1;
  // A sheet-metal roof under a low sun carries a broad grazing sheen; the old
  // 0.55 floor with metalness dropping to 0.20 over rust made every slope read
  // as matte paper. Clean sheet is smooth and properly metallic, rust patches
  // break the highlight into bands rather than washing it out everywhere. The
  // corrugation modulates roughness along its own axis so the sheen is striped.
  // Floor raised to 0.44: below that a mip-averaged rib normal on a distant roof
  // resolves as single-pixel specular sparkle rather than as a sheen.
  rough = 0.44 + rust * 0.30 + deepRust * 0.14 + speck * 0.05 + bleed * 0.05 - corr * 0.05;
  // Held under 0.5: past that the diffuse term all but disappears and a drum or
  // a roof slope becomes a black mirror of a dim environment.
  metal = 0.46 - rust * 0.24 - deepRust * 0.12;
}
`;
  },
};

export const woodPlankRecipe: MaterialRecipe = {
  name: 'woodPlank',
  period: 6,
  normalStrength: 6.5 / R1024,
  aoStrength: 0.9,
  get glsl() {
    return /* glsl */ `
void materialSample(in vec2 uv, out vec3 albedo, out float height, out float rough, out float metal) {
  vec2 p = uv * uPeriod;

  // BOARDS. This used to call brickGrid(uv.yx, vec2(uPeriod*0.5, uPeriod*4.0))
  // whose second axis gets its joint width scaled by count.x/count.y — 3/24 —
  // so the 24 board joints across the tile were 0.7 texels wide and mipped to
  // nothing past ~8 m, while the 3 "courses" on the other axis got a 44-texel
  // joint that banded every shed wall horizontally. Explicit here instead: 24
  // vertical boards per tile (0.19 m boards at WOOD_TILE 4.6 m) with a real
  // 10 mm gap, and NO cross-course at all — planks run the full height.
  float bcount = uPeriod * 4.0;
  float bpos = uv.x * bcount;
  float bid = floor(bpos);
  float bf = fract(bpos);
  float brnd = hash12(pmod(vec2(bid, 5.0), bcount));
  // 0.055 of a board on each edge = ~10 mm at a 0.19 m board.
  float joint = smoothstep(0.0, 0.055, bf) * smoothstep(1.0, 0.945, bf);

  // Grain at 60 cells per tile (was 132 x 4 octaves = 1056, eight times the
  // high-frequency bound at 512: baked per-texel static in albedo and normal).
  float grain = fbm(vec2(p.x * 2.0 + brnd * 13.0, p.y * 10.0), uPeriod * 10.0, ${oct(60, 4)}, 0.55);
  float knot = smoothstep(0.12, 0.02, voronoi(p * vec2(2.0, 4.0) + brnd * 9.0, uPeriod * 4.0).x);
  float weather = wfbm(p * 1.2, uPeriod * 1.2, 1.6, 3);

  // Weathered farm timber, not fresh pine: the old palette went salmon in
  // sunlight, so this pulls the red down and lets the grey dominate. The dark
  // mix is held off black — fence rails and log piles measured 2/255 against a
  // lit plaster wall, which is a legibility problem as much as a look one.
  vec3 fresh = vec3(0.330, 0.262, 0.186);
  vec3 grey = vec3(0.322, 0.308, 0.284);     // sun-bleached
  vec3 dark = vec3(0.140, 0.112, 0.084);
  albedo = mix(fresh, grey, smoothstep(0.18, 0.62, weather));
  // Joint contrast has to carry the board read on its own once the 10 mm gap
  // mips away, so it is hard (0.85) and the per-board tone spread is wide
  // enough (+/-0.17) to survive to the first few mips.
  albedo = mix(albedo, dark, (1.0 - joint) * 0.85 + knot * 0.45);
  albedo *= 0.87 + grain * 0.20 + (brnd - 0.5) * 0.34;

  height = joint * 0.42 + grain * 0.10 - knot * 0.16 - (1.0 - joint) * 0.30;
  rough = 0.80 + weather * 0.10 - grain * 0.05;
  metal = 0.0;
}
`;
  },
};

/** Fired brick — chimneys, yard walls, the village well. */
export const brickRecipe: MaterialRecipe = {
  name: 'brick',
  period: 4,
  normalStrength: 3.2 / R1024,
  aoStrength: 1.0,
  get glsl() {
    return /* glsl */ `
// Local brick grid. The shared brickGrid() scales the SECOND axis' joint by
// count.x/count.y, which for an 8 x 28 course grid makes bed joints 12x too
// thin — the reason the coursing was carried almost entirely by an over-driven
// normal map and vanished to a mushy brown post at 40 m. Both joints are stated
// in cell fractions here, so both come out ~12 mm on a 0.225 x 0.064 m brick.
vec4 bkGrid(vec2 uvw, vec2 count, float jointU, float jointV) {
  vec2 q = uvw * count;
  float crs = floor(q.y);
  q.x += mod(crs, 2.0) * 0.5;
  vec2 cel = floor(q);
  vec2 f = fract(q);
  float mu = smoothstep(0.0, jointU, f.x) * smoothstep(1.0, 1.0 - jointU, f.x);
  float mv = smoothstep(0.0, jointV, f.y) * smoothstep(1.0, 1.0 - jointV, f.y);
  return vec4(mu * mv, hash12(pmod(cel, max(count.x, count.y))), f.x, f.y);
}

void materialSample(in vec2 uv, out vec3 albedo, out float height, out float rough, out float metal) {
  vec2 p = uv * uPeriod;
  // At BRICK_TILE = 1.8 m an 8 x 28 grid lands on 0.225 m x 0.064 m courses with
  // a half-brick stagger.
  vec4 course = bkGrid(uv, vec2(uPeriod * 2.0, uPeriod * 7.0), 0.055, 0.19);
  float body = course.x;          // 1 inside a brick, 0 in the mortar joint
  float id = course.y;            // per-brick random

  float grit = fbm(p * 27.0, uPeriod * 27.0, ${oct(108, 3)}, 0.5);
  float soot = wfbm(p * 2.0, uPeriod * 2.0, 1.3, 3);
  float chip = smoothstep(0.74, 0.90, fbm(p * 9.5 + id * 21.0, uPeriod * 9.5, ${oct(38, 3)}, 0.5));

  // Old, damp, soot-stained brick. Bright red reads as toy plastic at 30 m.
  vec3 red = vec3(0.320, 0.183, 0.140);
  vec3 pale = vec3(0.415, 0.290, 0.225);
  vec3 burnt = vec3(0.205, 0.122, 0.098);
  vec3 face = mix(red, pale, id);
  face = mix(face, burnt, step(0.87, id));
  face *= 0.86 + grit * 0.24;
  face *= 1.0 - chip * 0.20;

  // Mortar lifted and the joint widened so the COURSING lives in albedo and
  // survives mip-down, instead of being carried by relief that disappears.
  vec3 mortar = vec3(0.52, 0.50, 0.47) * (0.84 + grit * 0.26);
  albedo = mix(mortar, face, body);
  albedo = mix(albedo, albedo * 0.62, smoothstep(0.56, 0.88, soot));

  // 10 mm proud on a 225 mm brick — not the 0.55 step that tilted every joint
  // normal 82 degrees off the wall.
  height = body * 0.16 + grit * 0.05 - chip * 0.08;
  rough = 0.90 - body * 0.06;
  metal = 0.0;
}
`;
  },
};

/** Baled/piled straw — haystacks and barn bales. */
export const strawRecipe: MaterialRecipe = {
  name: 'straw',
  period: 4,
  normalStrength: 6.0 / R1024,
  aoStrength: 1.0,
  get glsl() {
    return /* glsl */ `
void materialSample(in vec2 uv, out vec3 albedo, out float height, out float rough, out float metal) {
  vec2 p = uv * uPeriod;
  // FIBRE DIRECTION. A rick's outer straw is raked DOWNWARD to shed rain, so the
  // strands run down the stack: fast variation around it (u), slow down it (v).
  // The old rings ran around the stack and, with nothing periodic in u, cut a
  // seam on every stack. Smaller scale is passed as the period on both terms,
  // the other axis an integer multiple of it.
  float strand = fbm(vec2(p.x * 16.0, p.y * 2.0), uPeriod * 2.0, ${oct(64, 3)}, 0.55);
  float fine = fbm(vec2(p.x * 32.0 + 11.0, p.y * 4.0), uPeriod * 4.0, ${oct(128, 2)}, 0.5);
  // Loose strands lying across the grain, so the surface is not combed.
  float crossS = fbm(vec2(p.x * 3.0 + 5.0, p.y * 12.0), uPeriod * 3.0, 2, 0.5);
  float clump = wfbm(p * 4.0, uPeriod * 4.0, 1.1, 3);
  float wet = smoothstep(0.56, 0.86, wfbm(p * 1.75 + 3.3, uPeriod * 1.75, 1.0, 3));

  // Held under the plaster ceiling (0.595): the old bleach at 0.70 clipped to a
  // smooth cream dome under the 22-intensity key.
  vec3 gold = vec3(0.545, 0.430, 0.205);
  vec3 bleach = vec3(0.630, 0.548, 0.340);
  vec3 dun = vec3(0.300, 0.240, 0.130);
  float sv = smoothstep(0.25, 0.75, strand);
  albedo = mix(gold, bleach, sv);
  albedo = mix(albedo, dun, wet * 0.65 + (1.0 - clump) * 0.22);
  // Dark gaps between strands carry the fibre read once the relief mips out.
  float lay = smoothstep(0.55, 0.85, crossS);
  albedo *= 0.66 + fine * 0.42 + lay * 0.10;

  height = sv * 0.45 + fine * 0.30 + clump * 0.20 + lay * 0.12;
  rough = 0.95 - strand * 0.05;
  metal = 0.0;
}
`;
  },
};
