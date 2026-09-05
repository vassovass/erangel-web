// Build blind A/B pairs for a gauntlet:
//   node tools/gauntlet-pairs.mjs <shotsDir> <blindDir>
// Writes <blindDir>/<pair>/{a,b}.png plus key.json (which letter is ours).
// Critics read only a.png/b.png; key.json is for scoring afterwards.
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const shots = resolve(process.argv[2] || 'review/shots/grounding/c1');
const blind = resolve(process.argv[3] || 'review/blind/gauntlet3');
const REF = 'review/reference';
const PAIRS = [
  ['terrain-vista', 'terrain-vista-erangel-fields.jpg'],
  ['village-street', 'village-street-apartments.jpg'],
  ['fields-low', 'terrain-vista-coastal-resort.jpg'],
  ['forest-edge', 'forest-woodland-flowers.jpg'],
  ['weapon-hip', 'weapon-fp-boardwalk.jpg'],
  ['weapon-ads', 'weapon-ads-akm-treeline.jpg'],
  ['bots-mid', 'character-thirdperson-ridge.jpg'],
  ['house-close', 'village-street-snow-compound.jpg'],
];
// Deterministic parity so a re-run reproduces the same letters, but hashed
// from the pose name rather than alternating: a critic who identifies one
// pair must not be able to read the other seven off the pattern.
const hashParity = (s) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) & 1;
};
const key = {};
PAIRS.forEach(([pose, ref]) => {
  const ours = hashParity(pose) === 0 ? 'a' : 'b';
  const theirs = ours === 'a' ? 'b' : 'a';
  const dir = resolve(blind, pose);
  mkdirSync(dir, { recursive: true });
  copyFileSync(resolve(shots, `${pose}.png`), resolve(dir, `${ours}.png`));
  copyFileSync(resolve(REF, ref), resolve(dir, `${theirs}.png`));
  key[pose] = { ours: ours.toUpperCase(), reference: ref };
});
writeFileSync(resolve(blind, 'key.json'), JSON.stringify(key, null, 2));
console.log(`pairs written to ${blind}`);
console.log(JSON.stringify(key, null, 1));
