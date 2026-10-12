import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { sweep, roundedRect, tintGeo } from './vm-geometry';
import type { Station, SweepOpts } from './vm-geometry';

// Gloved hands and jacket sleeves, built in the same SIGHT-LINE SPACE as
// vm-akm.ts. Gloves merge into ONE draw call and sleeves into ONE more (a
// distinct cloth material, see materials.ts gunSleeveRecipe). Both are parented
// to the weapon root, not to the camera, so every pose, sway, bob, sprint and
// recoil transform carries them for free.
//
// Anatomy is blocked out, not articulated: a palm slab that CUPS toward the
// part it holds, a raised knuckle row, four separately swept fingers that curl
// round the part, a thumb, a gauntlet cuff, and a sleeve with a hem and folds
// that runs off the frame edge. At viewmodel screen size finger SEPARATION, the
// curl silhouette and the glove/sleeve value break carry the read.
//
// Local build frame for one hand:
//   +Z = knuckles -> fingertips        +X = index -> pinky (the finger row)
//   +Y = back of the hand (knuckle side)
// `orient` then drops that frame anywhere on the gun with a basis matrix.

// 10 repeats/m put the glove weave at ~2 SCREEN PIXELS on a support hand 25 cm
// from the eye — a moiring checkerboard that read as a UV-debug texture. The
// bake's own weave frequency came down with it (materials.ts).
const GLOVE: Partial<SweepOpts> = { uPerM: 4, vPerM: 4, wear: 0.1 };
// 3 -> 12 (review wpnfix-3): the 45-degree twill read as ~5 mm corduroy
// stripes at hip distance; four times the density reads as a fine weave.
const SLEEVE: Partial<SweepOpts> = { uPerM: 12, vPerM: 12, wear: 0.0 };

function orient(
  geo: THREE.BufferGeometry,
  ex: THREE.Vector3,
  ey: THREE.Vector3,
  ez: THREE.Vector3,
  px: number,
  py: number,
  pz: number
): THREE.BufferGeometry {
  const m = new THREE.Matrix4().makeBasis(ex, ey, ez);
  m.setPosition(px, py, pz);
  geo.applyMatrix4(m);
  return geo;
}

export interface HandOpts {
  /** Finger ARC LENGTH, knuckle to tip (0.076 = relaxed support grip). */
  reach: number;
  /**
   * Radius of the circle the finger centreline follows. This is the whole grip
   * model: put the circle's centre on the axis of the part being held and set
   * the radius to (part radius + finger half-thickness), and the fingers close
   * around it by construction. Wrap angle falls out as reach / wrapR.
   */
  wrapR: number;
  /** Row pitch between fingers. */
  pitch?: number;
  /** Forearm axis in the LOCAL hand frame (wrist -> elbow), unit-ish. */
  arm: [number, number, number];
  /** Forearm length; it is meant to leave the frame, not reach an elbow. */
  armLen: number;
  /** Local-frame thumb. The support hand gets a bespoke one in gun space
   *  instead, because its thumb has to lie ALONG the gun. */
  thumb?: boolean;
  /**
   * Palm CUP: how far (m) the heel of the palm bends toward the palm side
   * (local -Y), growing quadratically from the knuckles. A flat palm slab
   * leaves the heel standing off the part in a straight tangent; a held part
   * sits IN the palm.
   */
  cup?: number;
}

interface HandParts {
  glove: THREE.BufferGeometry[];
  sleeve: THREE.BufferGeometry[];
}

/** One blocked-out gloved hand plus its sleeve, in the hand's local frame. */
function hand(o: HandOpts): HandParts {
  const glove: THREE.BufferGeometry[] = [];
  const sleeve: THREE.BufferGeometry[] = [];
  const pitch = o.pitch ?? 0.0186;
  const cup = o.cup ?? 0;
  const cupAt = (z: number): number => (z < 0 ? -cup * (z / 0.078) * (z / 0.078) : 0);

  // --- four fingers, index longest, pinky shortest and set slightly back ---
  // The station list CURLS BACK UP at the tip so the hand closes around the
  // part instead of laying four hooks over it. Each finger carries a
  // mid-length KNUCKLE bulge (sy 1.07 at the second joint): a 6 mm silhouette
  // break reads at this screen size where a vertex tint does not.
  const lenScale = [1.0, 1.04, 0.98, 0.86];
  const backSet = [0.0, -0.002, -0.004, -0.01];
  const taper = [1.0, 1.06, 1.0, 0.95, 0.88, 0.8, 0.68];
  const thick = [1.0, 1.07, 0.99, 0.93, 0.86, 0.76, 0.62];
  for (let i = 0; i < 4; i++) {
    const L = o.reach * lenScale[i];
    const R = o.wrapR;
    const wrap = L / R;
    const x = (i - 1.5) * pitch;
    const st: Station[] = [];
    for (let k = 0; k < taper.length; k++) {
      const th = wrap * (k / (taper.length - 1));
      st.push({
        z: backSet[i] + R * Math.sin(th),
        ox: x,
        oy: -R * (1 - Math.cos(th)),
        sx: taper[k],
        sy: thick[k],
      });
    }
    // 15 mm wide on an 18.6 mm pitch: a clear ~3.6 mm gap the AO bake darkens,
    // so the fingers read as four, not as a mitten.
    glove.push(sweep(roundedRect(0.015, 0.0192, 0.0064, 2), st, GLOVE));

    // Raised KNUCKLE (MCP) pad on the back of the hand over each finger root:
    // the knuckle row is the single strongest "this is a hand" cue on a glove.
    glove.push(
      tintGeo(
        sweep(
          roundedRect(0.0148, 0.009, 0.004, 2),
          [
            { z: -0.016 + backSet[i], ox: x, oy: 0.0135, sx: 0.7, sy: 0.6 },
            { z: -0.008 + backSet[i], ox: x, oy: 0.0152 },
            { z: 0.004 + backSet[i], ox: x, oy: 0.0142, sx: 0.9, sy: 0.8 },
            { z: 0.01 + backSet[i], ox: x, oy: 0.011, sx: 0.6, sy: 0.5 },
          ],
          { ...GLOVE, wear: 0.24 }
        ),
        1.12
      )
    );
  }

  // --- palm / back of hand, cupped, running back into the cuff -------------
  const palmSt: Station[] = [
    { z: -0.078, sx: 0.32, sy: 0.6, oy: -0.013 },
    { z: -0.068, sx: 0.6, sy: 1.04, oy: -0.012 },
    { z: -0.052, sx: 0.86, sy: 1.06, oy: -0.008 },
    { z: -0.028, sx: 1.0, sy: 1.0, oy: -0.003 },
    { z: 0.004, sx: 0.99, sy: 0.96, oy: 0 },
  ].map((s) => ({ ...s, oy: s.oy + cupAt(s.z) }));
  glove.push(sweep(roundedRect(0.0742, 0.0322, 0.012, 2), palmSt, GLOVE));

  // --- thumb: off the index side, laid along the gripped part ---
  if (o.thumb !== false) {
    glove.push(
      sweep(
        roundedRect(0.0198, 0.0216, 0.0084, 2),
        [
          { z: -0.03, ox: -0.03, oy: -0.02, sx: 0.9, sy: 0.9 },
          { z: 0.004, ox: -0.036, oy: -0.024, sx: 1.0, sy: 1.0 },
          { z: 0.03, ox: -0.041, oy: -0.03, sx: 0.94, sy: 0.9 },
          { z: 0.048, ox: -0.044, oy: -0.038, sx: 0.78, sy: 0.74 },
        ],
        GLOVE
      )
    );
  }

  // --- wrist, gauntlet cuff and sleeve, swept along the forearm axis ---------
  const a = new THREE.Vector3(o.arm[0], o.arm[1], o.arm[2]).normalize();
  const up = Math.abs(a.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
  const ax = new THREE.Vector3().crossVectors(up, a).normalize();
  const ay = new THREE.Vector3().crossVectors(a, ax).normalize();
  const wz = -0.064;
  const wy = -0.016 + cupAt(wz);

  // Glove gauntlet: starts INSIDE the palm (start cap buried), flares into a
  // cuff with a raised band where the glove ends.
  const cuff = sweep(
    roundedRect(0.07, 0.06, 0.022, 3),
    [
      { z: -0.012, sx: 0.5, sy: 0.44 },
      { z: 0.006, sx: 0.72, sy: 0.66 },
      { z: 0.03, sx: 0.8, sy: 0.76 },
      { z: 0.046, sx: 0.9, sy: 0.85 },
      { z: 0.054, sx: 0.92, sy: 0.87 },
      { z: 0.062, sx: 0.86, sy: 0.81 },
    ],
    { ...GLOVE, wear: 0.2, caps: [true, true] }
  );
  glove.push(tintGeo(orient(cuff, ax, ay, a, 0, wy, wz), 0.9));

  // Sleeve: a HEM ring that swallows the glove cuff, then cloth that bunches
  // into folds (alternating swell and pinch, sagging on the underside) and
  // runs past the frame edge. Deterministic ripple; no Math.random in gen.
  const L = o.armLen;
  const st: Station[] = [
    { z: 0.05, sx: 0.99, sy: 0.94 },
    { z: 0.058, sx: 1.06, sy: 1.0 },
    { z: 0.072, sx: 1.07, sy: 1.02 },
    { z: 0.08, sx: 1.0, sy: 0.96 },
  ];
  // BUNCHING near the cuff (review wpnfix-3): three tight rings of +/-8% with
  // a few mm of sideways jitter, so the outline breaks where cloth gathers
  // against the glove instead of running as one constant-radius tube.
  for (let b = 1; b <= 3; b++) {
    const z = 0.08 + b * 0.012;
    const k = b % 2 === 0 ? 0.93 : 1.08;
    st.push({ z, sx: k * 1.02, sy: k, ox: Math.sin(b * 2.9) * 0.004, oy: Math.cos(b * 1.3) * 0.003 });
  }
  const folds = 7;
  for (let f = 1; f <= folds; f++) {
    const t = f / folds;
    const z = 0.116 + (L - 0.116) * t;
    const swell = f % 2 === 0 ? 1.0 : 1.09;
    const sag = Math.sin(f * 2.3) * 0.005 - 0.003 * t;
    // The forearm WIDENS toward the elbow (wrist ~7 cm, below the elbow ~11):
    // with the arm running back toward the lens this is what turns the
    // visible stretch into a wedge growing to the frame edge, not a tube.
    // 0.55 -> 0.9 (review wpnfix-3): the taper was too gentle to break the
    // constant-radius read.
    const grow = 1 + t * 0.9;
    st.push({ z, sx: swell * grow * 1.02, sy: swell * (1 + t * 0.7), oy: sag, ox: Math.sin(f * 1.7) * 0.004 });
  }
  const sl = sweep(roundedRect(0.074, 0.066, 0.026, 3), st, { ...SLEEVE, caps: [true, false] });
  sleeve.push(orient(sl, ax, ay, a, 0, wy, wz));
  // Hem stitch band: a slightly darker ring just behind the hem edge.
  sleeve.push(
    tintGeo(
      orient(
        sweep(
          roundedRect(0.074, 0.066, 0.026, 3),
          [
            { z: 0.062, sx: 1.085, sy: 1.035 },
            { z: 0.068, sx: 1.09, sy: 1.04 },
          ],
          { ...SLEEVE, caps: false }
        ),
        ax,
        ay,
        a,
        0,
        wy,
        wz
      ),
      0.8
    )
  );

  return { glove, sleeve };
}

/** Local-frame vector for a gun-space direction, given the hand's basis. */
function toLocal(w: THREE.Vector3, ex: THREE.Vector3, ey: THREE.Vector3, ez: THREE.Vector3): [number, number, number] {
  const n = w.clone().normalize();
  return [n.dot(ex), n.dot(ey), n.dot(ez)];
}

/**
 * Both hands on the AKM: support hand UNDER the lower handguard, firing hand on
 * the pistol grip. Returns the merged glove geometry and the merged sleeve
 * geometry (one draw call each).
 */
export function buildHands(): { glove: THREE.BufferGeometry; sleeve: THREE.BufferGeometry } {
  const glove: THREE.BufferGeometry[] = [];
  const sleeve: THREE.BufferGeometry[] = [];

  // ---- support hand: UNDERHAND grip (review wpn-2) --------------------------
  // The old overhand grip laid the palm ON TOP of the handguard with the
  // fingers curling down the far side and a forearm hanging straight down, so
  // from the up-left hip camera the hand was a flat-capped slab and the arm a
  // vertical grey tube ending inside the frame. Now the handguard sits IN the
  // palm: knuckle row at the lower-right of the wood, fingers curling up the
  // far side, palm heel cupping the lower-left, thumb along the near face, and
  // the forearm runs BACK TOWARD THE CAMERA and down, so it is foreshortened
  // into a short wedge of sleeve at the frame edge (the PUBG read).
  //
  // Placement is derived: the lower handguard's axis is (0, -0.077), its
  // half-section 25 x 21 mm, a finger 19.2 mm thick, so the wrap circle of
  // radius 34 mm is centred on that axis and the knuckle row sits on it at
  // angle THETA from straight down (positive = toward the far, +x side).
  const HG_Y = -0.077;
  const HG_Z = -0.235;
  const R = 0.034;
  const TH = (25 * Math.PI) / 180;
  const sx = new THREE.Vector3(0, 0, 1); // finger row along the gun (+Z = toward shooter)
  const sy = new THREE.Vector3(Math.sin(TH), -Math.cos(TH), 0); // back of hand: outward, down-right
  const sz = new THREE.Vector3(Math.cos(TH), Math.sin(TH), 0); // fingers set off right-and-up
  // Forearm in gun space: back toward the shooter, down and out to the left.
  // Long enough that its open end is past the frame edge in hip, ADS, sprint
  // and the reload dip.
  // (-0.24,-0.44,0.86) -> (-0.2,-0.34,0.92) (review wpnfix-3): swung further
  // back toward the lens so the forearm FORESHORTENS into a short widening
  // wedge under the hand instead of a long tube across 15% of the frame.
  const supArm = toLocal(new THREE.Vector3(-0.2, -0.34, 0.92), sx, sy, sz);
  const sup = hand({
    // 0.068 -> 0.08 (review 1): the index and middle fingertips now crest the
    // far top edge of the handguard and break its silhouette as knuckle bumps.
    reach: 0.08,
    wrapR: R,
    // Positive pitch with +X along +Z puts the index finger DOWNRANGE, where a
    // left hand held palm-up under the gun has it.
    pitch: 0.0186,
    arm: supArm,
    armLen: 0.36,
    thumb: false,
    cup: 0.028,
  });
  const kx = Math.sin(TH) * R;
  const ky = HG_Y - Math.cos(TH) * R;
  for (const g of sup.glove) glove.push(orient(g, sx, sy, sz, kx, ky, HG_Z));
  for (const g of sup.sleeve) sleeve.push(orient(g, sx, sy, sz, kx, ky, HG_Z));

  // Support thumb, authored straight in gun space: it rises out of the palm
  // heel at the lower-left and lies ALONG the handguard's near (left) face,
  // pointing downrange. Its 21 mm section overlaps the wood by a few mm so the
  // AO bake lays a contact band under it. Stations run tip -> root (+z).
  //
  // Review 1: the thumb floated 2-7 mm off the wood (daylight between thumb and
  // handguard in the hip frame) because the handguard narrows to scale 0.945
  // at its finger grooves. The tip stations now SEAT on the wood: ox is derived
  // from the lower handguard's own station scale at each z (half-width 25 mm x
  // s(z)) so the thumb's inner face overlaps the wood by 1 mm, and the tip
  // rides ~8 mm higher, on the upper half of the near face where the hip
  // camera sees the contact.
  const HG_STATIONS: [number, number][] = [
    [-0.302, 0.8],
    [-0.292, 0.96],
    [-0.275, 1.0],
    [-0.259, 0.945],
    [-0.243, 1.0],
    [-0.227, 0.945],
  ];
  const hgScale = (z: number): number => {
    if (z <= HG_STATIONS[0][0]) return HG_STATIONS[0][1];
    for (let i = 1; i < HG_STATIONS.length; i++) {
      const [z1, s1] = HG_STATIONS[i];
      if (z <= z1) {
        const [z0, s0] = HG_STATIONS[i - 1];
        return s0 + ((z - z0) / (z1 - z0)) * (s1 - s0);
      }
    }
    return HG_STATIONS[HG_STATIONS.length - 1][1];
  };
  // Seated ox: wood half-width x s(z), plus the thumb's own half-width at that
  // station, minus 1 mm of overlap.
  const seat = (z: number, sxT: number): number => -(0.025 * hgScale(z) + 0.0103 * sxT - 0.001);
  glove.push(
    sweep(
      roundedRect(0.0206, 0.0224, 0.0086, 2),
      [
        { z: -0.31, ox: seat(-0.31, 0.66), oy: -0.067, sx: 0.66, sy: 0.64 },
        { z: -0.298, ox: seat(-0.298, 0.88), oy: -0.069, sx: 0.88, sy: 0.86 },
        { z: -0.279, ox: seat(-0.279, 1.0), oy: -0.074, sx: 1.0, sy: 1.0 },
        { z: -0.26, ox: seat(-0.26, 1.04), oy: -0.085, sx: 1.04, sy: 1.02 },
        { z: -0.243, ox: -0.04, oy: -0.097, sx: 1.08, sy: 1.06 },
        { z: -0.228, ox: -0.046, oy: -0.105, sx: 1.0, sy: 1.0 },
      ],
      GLOVE
    )
  );

  // ---- firing hand: right side of the pistol grip, fingers round the front --
  // Finger row runs DOWN the grip (index at the trigger), fingers wrap forward
  // and left around it. The basis is ORTHONORMALISED (review wpn-14): the
  // authored fx and fz met at 85.1 degrees, so makeBasis sheared the whole
  // hand ~4.9 degrees. fz is kept, fx is made perpendicular to it.
  const fz = new THREE.Vector3(-0.694, -0.101, -0.713).normalize();
  const fx0 = new THREE.Vector3(0, 0.966, -0.257);
  const fx = fx0.addScaledVector(fz, -fx0.dot(fz)).normalize();
  const fy = new THREE.Vector3().crossVectors(fz, fx).normalize();
  // Same gun-space forearm direction as before the basis fix: back and down to
  // the shooter's right shoulder, off the bottom of the frame.
  const fire = hand({
    reach: 0.058,
    wrapR: 0.03,
    pitch: -0.0172,
    arm: toLocal(new THREE.Vector3(0.3, -0.45, 0.84), fx, fy, fz),
    armLen: 0.3,
  });
  for (const g of fire.glove) glove.push(orient(g, fx, fy, fz, 0.026, -0.128, 0.055));
  for (const g of fire.sleeve) sleeve.push(orient(g, fx, fy, fz, 0.026, -0.128, 0.055));

  const merge = (parts: THREE.BufferGeometry[]): THREE.BufferGeometry => {
    const m = mergeGeometries(parts, false);
    if (!m) throw new Error('viewmodel: hand merge failed');
    for (const p of parts) p.dispose();
    return m;
  };
  return { glove: merge(glove), sleeve: merge(sleeve) };
}
