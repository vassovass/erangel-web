// Score a blind gauntlet: node tools/gauntlet-score.mjs <blindDir> <verdicts.json>
// verdicts.json: {"panel":[{lens, picks:[{pair, better, realGame, margin, why}], aaaCall, ...}]}
// key.json in <blindDir> says which letter is ours per pair.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const blind = resolve(process.argv[2] || 'review/blind/gauntlet3');
const verdictsPath = resolve(process.argv[3] || 'management/gauntlet/gauntlet3-verdicts-raw.json');
const key = JSON.parse(readFileSync(resolve(blind, 'key.json'), 'utf8'));
const v = JSON.parse(readFileSync(verdictsPath, 'utf8'));

let wins = 0, fooled = 0, total = 0;
const perPair = {};
for (const critic of v.panel) {
  for (const p of critic.picks) {
    const ours = key[p.pair]?.ours;
    if (!ours) continue;
    total++;
    perPair[p.pair] ??= { wins: 0, fooled: 0, votes: 0, margins: [] };
    perPair[p.pair].votes++;
    perPair[p.pair].margins.push(p.margin);
    if (p.better === ours) { wins++; perPair[p.pair].wins++; }
    if (p.realGame === ours) { fooled++; perPair[p.pair].fooled++; }
  }
}
// aaaCall is a free-text field from an LLM critic; only an exact yes/no is a
// vote, and anything else fails loudly rather than scoring as a pass.
const aaa = v.panel.map((c, i) => {
  const a = String(c.aaaCall ?? '').trim().toLowerCase();
  if (a !== 'yes' && a !== 'no') throw new Error(`panel[${i}].aaaCall is not yes/no: ${JSON.stringify(c.aaaCall)}`);
  return a;
});
const result = { wins, fooled, total, aaaYes: aaa.filter((a) => a === 'yes').length, panelSize: v.panel.length, perPair };
console.log(JSON.stringify(result, null, 1));
v.result = result;
writeFileSync(verdictsPath, JSON.stringify(v, null, 1));
console.log(`result written into ${verdictsPath}`);
