import * as THREE from 'three';

// Character surface shader.
//
// One MeshStandardMaterial, one program, one draw call per bot — but the
// vertices carry an `aSurf` stream (roughness, metalness, rimWeight) and an
// `aAO` cavity term, so skin, cotton, ballistic nylon, leather, helmet shell
// and gun steel each get their own response out of the SAME program.
//
// Cycle 3 adds the thing whose absence did more to kill the AAA read than any
// geometry problem: an INDIRECT term. The scene key runs at intensity 22 while
// the whole ambient budget (hemi 0.15 + a 0.42 sky PMREM) lands near 0.2, i.e.
// under 1% of the key — so every shadow side crushed to ~RGB(15,12,10) and the
// figures read as black cut-outs with one lit face. Three terms fix it:
//
//  - a hemispheric irradiance probe lerped on the WORLD normal between sky and
//    ground-bounce colour, at ~12% of key irradiance, multiplied by the baked
//    cavity AO (indirect only — AO must never touch direct light);
//  - a wrap term on the key, saturate((NdotL + w)/(1 + w)) minus plain lambert,
//    so a limb cylinder's terminator does not fall to zero across two vertex
//    rings;
//  - a downward-biased ground bounce, which is what puts light back under a
//    jaw, a helmet brim and a pack flap.
//
// Plus, from cycle 2: a procedural two-octave cloth micro-normal computed as a
// real world-space gradient (scale-invariant, faded past ~24m), and a
// sky-tinted fresnel rim weighted per vertex.

const NOISE = /* glsl */ `
float csHash(vec3 p) {
  return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453123);
}
float csNoise(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float n000 = csHash(i);
  float n100 = csHash(i + vec3(1.0, 0.0, 0.0));
  float n010 = csHash(i + vec3(0.0, 1.0, 0.0));
  float n110 = csHash(i + vec3(1.0, 1.0, 0.0));
  float n001 = csHash(i + vec3(0.0, 0.0, 1.0));
  float n101 = csHash(i + vec3(1.0, 0.0, 1.0));
  float n011 = csHash(i + vec3(0.0, 1.0, 1.0));
  float n111 = csHash(i + vec3(1.0, 1.0, 1.0));
  return mix(
    mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
    mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y),
    f.z
  );
}
`;

export interface CharShaderKnobs {
  /** Sky-tinted rim colour (linear radiance). */
  rim: THREE.Color;
  /** Global rim gain. */
  rimK: number;
  /** Global micro-normal gain, in metres of "height" per unit gradient. */
  detail: number;
  /** Up-facing indirect irradiance (linear, same units as light.intensity). */
  skyIrradiance: THREE.Color;
  /** Down-facing indirect irradiance — warm ground bounce. */
  groundIrradiance: THREE.Color;
  /** Wrap width on the key's diffuse terminator. */
  wrap: number;
  /** How much of the wrap delta is added back (0..1). */
  wrapK: number;
  /** Grazing cloth sheen gain on the lit side (cloth slots only). */
  sheen: number;
  /** Fold relief amplitude, metres of height at full fold mask. */
  foldDepth: number;
  /** Metres added to the sun shadow's normalBias for character lookups. */
  shadowNormalExtra: number;
}

export const CHAR_SHADER: CharShaderKnobs = {
  rim: new THREE.Color(0.34, 0.45, 0.62),
  rimK: 0.34,
  detail: 0.0044,
  // ~18% of the 22.0 key, split cool over warm. The split is what makes a
  // turned-away cheek read as turned away rather than merely darker.
  //
  // Cycle 3 ran this at ~12% and the panel still measured a backlit figure's
  // shadow side at mean RGB [26,21,17] with a minimum of [1,0,0] — i.e. a flat
  // black cut-out with no form in it. The reference keeps its backlit sniper
  // legible at roughly 60-90, held up by sky fill and bounce. 18% plus a wider
  // wrap puts the terminator roll-off back and stops the shadow side from
  // reaching true black anywhere on the figure.
  //
  // xint c2 (review-1 major): dark kit still crushed shade-side (p50 18-23
  // against shadowed road ~40). The probe is now weighted by `up` (was up^2,
  // which handed side-facing normals mostly ground bounce) and lifted: sky
  // x1.5, ground to sun x dirt 0.3 x half-hemisphere (~3). Uniforms only.
  skyIrradiance: new THREE.Color(3.15, 4.12, 6.03),
  groundIrradiance: new THREE.Color(3.40, 2.80, 1.80),
  wrap: 0.38,
  wrapK: 0.70,
  // Overnight char c1. A cloth sheen is what separates "fabric" from "matte
  // plastic" at 8-25m: a lit, grazing-angle lift tinted by the cloth itself.
  sheen: 0.10,
  // 7.5mm of height on an 8.5cm fold is ~0.55 rad of slope at the crest: a
  // crease you read as a crease, not a ripple.
  foldDepth: 0.0075,
  /** Metres added to the sun shadow's normalBias for character lookups (acne). */
  shadowNormalExtra: 0.03,
};

/** Patches a MeshStandardMaterial to read the per-vertex `aSurf` stream. */
export function patchCharacterMaterial(m: THREE.MeshStandardMaterial): void {
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uRim = { value: CHAR_SHADER.rim };
    shader.uniforms.uRimK = { value: CHAR_SHADER.rimK };
    shader.uniforms.uDetail = { value: CHAR_SHADER.detail };
    shader.uniforms.uSkyIrr = { value: CHAR_SHADER.skyIrradiance };
    shader.uniforms.uGndIrr = { value: CHAR_SHADER.groundIrradiance };
    shader.uniforms.uWrap = { value: CHAR_SHADER.wrap };
    shader.uniforms.uWrapK = { value: CHAR_SHADER.wrapK };
    shader.uniforms.uSheen = { value: CHAR_SHADER.sheen };
    shader.uniforms.uFoldDepth = { value: CHAR_SHADER.foldDepth };

    // aFold = (fold mask, per-bot noise offset). Both are baked per vertex in
    // bakeShading(): the mask peaks at the elbow, knee, waist, crotch and ankle
    // on garment slots only, and the offset is one constant per bot so a squad
    // stops wearing the identical grain and weave phase at the same places
    // (a per-object uniform cannot do it: the material is shared and three
    // skips the re-upload between consecutive objects using it).
    shader.vertexShader =
      'attribute vec3 aSurf;\nattribute float aAO;\nattribute vec2 aFold;\n' +
      'varying vec3 vSurf;\nvarying vec3 vBindP;\nvarying float vAO;\nvarying vec2 vFold;\n' +
      shader.vertexShader;
    shader.vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      '#include <begin_vertex>\n\tvSurf = aSurf;\n\tvBindP = transformed;\n\tvAO = aAO;\n\tvFold = aFold;'
    );
    // Extra shadow-lookup normal offset for bodies only (xint). The crosshatch
    // the char critics read as elbow/cuff z-fighting survived c2's geometry
    // standoffs because it is shadow ACNE: limbs are 4-6 cm tubes, so every
    // forearm and wrist has a terminator band where the PCF lookup flips
    // lit/shadowed per texel, and the key WRAP term (which reads the shadowed
    // light past the terminator) paints that band. Sampling 3 cm out along the
    // normal puts the terminator lookup outside the limb: self-acne goes, an
    // external shadow (barn, tree) still lands. Per vertex, no fragment cost.
    shader.vertexShader = shader.vertexShader.replace(
      '#include <shadowmap_vertex>',
      THREE.ShaderChunk.shadowmap_vertex.replace(
        /directionalLightShadows\[ i \]\.shadowNormalBias/g,
        '( directionalLightShadows[ i ].shadowNormalBias + ' + CHAR_SHADER.shadowNormalExtra.toFixed(4) + ' )'
      )
    );

    shader.fragmentShader =
      'varying vec3 vSurf;\nvarying vec3 vBindP;\nvarying float vAO;\nvarying vec2 vFold;\n' +
      'uniform vec3 uRim;\nuniform float uRimK;\nuniform float uDetail;\n' +
      'uniform vec3 uSkyIrr;\nuniform vec3 uGndIrr;\nuniform float uWrap;\nuniform float uWrapK;\n' +
      'uniform float uSheen;\nuniform float uFoldDepth;\n' +
      NOISE +
      /* glsl */ `
// Band-limit for a bind-space octave of f cycles/metre: 1 well under Nyquist,
// 0 by the time one cycle spans two pixels. Every procedural octave takes it,
// or its derivative turns into per-pixel speckle with no TAA to resolve it.
float csBand(float f, float fw) { return 1.0 - smoothstep(0.25, 0.5, f * fw); }
// Compression folds: horizontal rings in bind space (every limb hangs straight
// down in the bind pose, so a fold ring is a function of bind y), warped round
// the limb by low-y / high-xz noise so the rings break into creases.
const float CS_FOLD_F = 11.76; // 1 / 0.085m
float csFoldPhase(vec3 bp, float y) {
  return y * (6.2831853 * CS_FOLD_F) + 2.6 * csNoise(bp * vec3(6.0, 1.3, 6.0));
}
` +
      shader.fragmentShader;

    // --- albedo break-up ------------------------------------------------------
    // Three terms, all in bind space so they stick to the cloth as the skeleton
    // moves: a three-octave grain, cavity grime on fabric, and fold troughs.
    // The old "edge wear" term (pow(1 - ao, 3)) brightened INSIDE cavities,
    // the opposite of its comment, and is gone. Grime is softer (0.82, not
    // 0.74) because aAO is now the occluder/shelf cavity term only and the
    // albedo no longer carries a second copy of it.
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <color_fragment>',
      /* glsl */ `#include <color_fragment>
	{
		vec3 bp = vBindP + vFold.y * vec3(17.1, 9.3, 5.7);
		float fw = max(length(fwidth(vBindP)), 1e-5);
		float gA = csNoise(bp * 2.4);
		float gB = mix(0.5, csNoise(bp * 6.3), csBand(6.3, fw));
		float gC = mix(0.5, csNoise(bp * 16.5), csBand(16.5, fw));
		float grain = 0.84 + (gA * 0.50 + gB * 0.32 + gC * 0.18) * 0.26;
		// Fabric-family mask: high roughness, non-metal. Skin (0.62) and helmet
		// shell stay out of the grime pass; cotton, nylon and pack take it all.
		float clothK = smoothstep(0.66, 0.86, vSurf.x) * (1.0 - vSurf.y);
		float grime = mix(1.0, mix(0.82, 1.0, vAO), clothK);
		float fk = vFold.x * csBand(CS_FOLD_F, fw);
		float trough = fk * (0.5 - 0.5 * sin(csFoldPhase(bp, vBindP.y)));
		diffuseColor.rgb *= grain * grime * (1.0 - 0.24 * trough);
	}`
    );

    // Per-vertex roughness/metalness. Both factors exist by this point.
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <roughnessmap_fragment>',
      '#include <roughnessmap_fragment>\n\troughnessFactor = clamp(vSurf.x, 0.04, 1.0);'
    );
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <metalnessmap_fragment>',
      '#include <metalnessmap_fragment>\n\tmetalnessFactor = vSurf.y;'
    );

    // Relief: weave + micro-noise + folds as ONE bind-space height field (in
    // metres), resolved into a real per-metre slope from screen derivatives so
    // the strength does not depend on screen scale. Each octave is band-limited
    // on its own (the old version faded everything together from 28m, while
    // the 2.2cm, 3.4cm and 7.7cm octaves had already crossed Nyquist at about
    // 7m, 10m and 23m and turned into speckle).
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <normal_fragment_maps>',
      /* glsl */ `#include <normal_fragment_maps>
	{
		float dist = length(vViewPosition);
		if (dist < 60.0) {
			vec3 bp = vBindP + vFold.y * vec3(17.1, 9.3, 5.7);
			float fw = max(length(fwidth(vBindP)), 1e-5);
			// An ANISOTROPIC weave, not isotropic noise; amplitude stays a grain
			// you read as texture, never as a plaid you can count.
			float wk = 70.0 + 130.0 * vSurf.x;
			float weave = (sin(bp.x * wk) + sin(bp.y * wk * 0.79)) * 0.045 * csBand(wk * 0.159155, fw);
			float micro = weave
				+ csNoise(bp * 46.0) * 0.36 * csBand(46.0, fw)
				+ csNoise(bp * 13.0) * 0.32 * csBand(13.0, fw);
			float bs = uDetail * (0.30 + 1.30 * smoothstep(0.36, 0.94, vSurf.x));
			float fk = vFold.x * csBand(CS_FOLD_F, fw);
			float h = bs * micro + uFoldDepth * fk * sin(csFoldPhase(bp, vBindP.y));
			vec3 vp = -vViewPosition;
			vec3 dpx = dFdx(vp);
			vec3 dpy = dFdy(vp);
			float dhx = dFdx(h);
			float dhy = dFdy(h);
			vec3 N = normalize(normal);
			vec3 T = dpx - N * dot(N, dpx);
			float tl = length(T);
			if (tl > 1e-7) {
				T /= tl;
				vec3 B = cross(N, T);
				vec2 ax = vec2(dot(dpx, T), dot(dpx, B));
				vec2 ay = vec2(dot(dpy, T), dot(dpy, B));
				float det2 = ax.x * ay.y - ax.y * ay.x;
				if (abs(det2) > 1e-12) {
					vec2 g = vec2(dhx * ay.y - dhy * ax.y, ax.x * dhy - ay.x * dhx) / det2;
					g = clamp(g, vec2(-2.4), vec2(2.4));
					normal = normalize(N - (T * g.x + B * g.y));
				}
			}
		}
	}`
    );

    // --- indirect: hemispheric probe + key wrap + cloth sheen -----------------
    // `irradiance` at this point holds only the ambient/hemisphere lights, and
    // is consumed by RE_IndirectDiffuse below. `normal` is in VIEW space;
    // `n * mat3(viewMatrix)` is transpose(V) * n, i.e. back to world.
    //
    // The wrap reads `directLight`, NOT directionalLights[0]: three's dir-light
    // loop runs last and leaves directLight.color already multiplied by the
    // shadow map, so a bot standing in a barn's shadow no longer gets ~4 units
    // of unshadowed sun at its terminator (an inverted, glowing outline).
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <lights_fragment_end>',
      /* glsl */ `
	{
		vec3 wN = normalize(normal * mat3(viewMatrix));
		float up = wN.y * 0.5 + 0.5;
		irradiance += mix(uGndIrr, uSkyIrr, up) * vAO;
		#if ( NUM_DIR_LIGHTS > 0 )
		{
			vec3 nN = normalize(normal);
			vec3 L = normalize(directLight.direction);
			float ndl = dot(nN, L);
			float wrapT = clamp((ndl + uWrap) / (1.0 + uWrap), 0.0, 1.0);
			float lam = clamp(ndl, 0.0, 1.0);
			// Skin (flagged by a negative rim weight) takes a red-shifted wrap: the
			// cheap stand-in for subsurface scatter that stops a face reading as clay.
			float skinK = step(vSurf.z, -1e-4);
			irradiance += directLight.color * (max(0.0, wrapT - lam) * uWrapK * vAO)
				* mix(vec3(1.0), vec3(1.0, 0.55, 0.40), skinK);
			// Cloth sheen: a lit grazing lift tinted by the fabric itself.
			float clothS = smoothstep(0.66, 0.86, vSurf.x) * (1.0 - vSurf.y);
			float nv = clamp(dot(nN, normalize(vViewPosition)), 0.0, 1.0);
			float gz = 1.0 - nv;
			reflectedLight.directSpecular += directLight.color * sqrt(max(diffuseColor.rgb, vec3(0.0)))
				* (uSheen * clothS * lam * gz * gz * gz);
		}
		#endif
	}
#include <lights_fragment_end>`
    );

    // Sky-tinted rim. Weighted up on helmet / pack / shoulders via aSurf.z so
    // the kit edge separates from terrain of the same value.
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      /* glsl */ `#include <opaque_fragment>
	{
		float f = 1.0 - clamp(dot(normalize(normal), normalize(vViewPosition)), 0.0, 1.0);
		gl_FragColor.rgb += uRim * (uRimK * abs(vSurf.z) * f * f * f);
	}`
    );
  };
  m.customProgramCacheKey = () => 'char-surf-8';
}
