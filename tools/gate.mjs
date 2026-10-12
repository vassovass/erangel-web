// The mechanical gate. Exit 0 only if ALL of:
//   1. tsc --noEmit clean
//   2. vite build succeeds
//   3. headful bench on the real GPU: avg >= 30fps, 1% low >= 24, calls <= 400
// Usage: node tools/gate.mjs [--skip-bench] [--dist <outDir>] [--q <preset>]
//
// --dist builds into (and benches) <outDir> instead of dist/, so a parallel
// lane never clobbers another lane's preview build.
//
// drawCalls / triangles are WHOLE-FRAME counts (shadow + scene + post passes):
// src/debug/bench.ts freezes renderer.info.autoReset and resets the counter once
// per frame. Before that fix every bench reported drawCalls 1 / triangles 2 (the
// last post pass), so the calls budget was never actually checked.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const opt = (n, d = null) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d;
};
const skipBench = args.includes('--skip-bench');
const dist = opt('dist');
const preset = opt('q');

const BUDGET = { avgFps: 30, p1Low: 24, drawCalls: 400 };

function run(label, cmd, cmdArgs) {
  console.log(`\n=== ${label} ===`);
  const r = spawnSync(cmd, cmdArgs, { cwd: ROOT, shell: true, stdio: 'inherit', timeout: 300000 });
  if (r.status !== 0) {
    console.error(`GATE FAIL: ${label} (exit ${r.status})`);
    process.exit(1);
  }
}

run('typecheck', 'npx', ['tsc', '--noEmit']);
run('build', 'npx', ['vite', 'build', ...(dist ? ['--outDir', dist] : [])]);

if (!skipBench) {
  run('bench', 'node', [
    'tools/capture.mjs', '--bench', '--out', 'review/bench/latest.json',
    ...(dist ? ['--dist', dist] : []),
    ...(preset ? ['--q', preset] : []),
  ]);
  const bench = JSON.parse(readFileSync(resolve(ROOT, 'review/bench/latest.json'), 'utf8'));
  console.log('\n=== budget check ===');
  if (bench.drawCalls != null && bench.drawCalls <= 2) {
    // A frame of one or two calls means the counter was read after a post pass
    // reset it, i.e. the bench is not measuring the frame. Fail loudly rather
    // than pass a budget nobody checked.
    console.log(`FAIL  drawCalls: ${bench.drawCalls} is a post-pass reading, not a frame (bench harness regression)`);
    console.error('\nGATE FAIL: bench harness');
    process.exit(1);
  }
  const checks = [
    ['avgFps', bench.avgFps, '>=', BUDGET.avgFps],
    ['p1Low', bench.p1Low, '>=', BUDGET.p1Low],
    ['drawCalls', bench.drawCalls, '<=', BUDGET.drawCalls],
  ];
  let ok = true;
  for (const [name, actual, op, limit] of checks) {
    const pass = op === '>=' ? actual >= limit : actual <= limit;
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}: ${actual} (${op} ${limit})`);
    if (!pass) ok = false;
  }
  // Informational: the GPU side of the frame (median / p95 ms over the run) and
  // the median frame's counters, so a regression is attributable.
  console.log(
    `info  gpuMs median ${bench.gpuMsMedian ?? 'n/a'} p95 ${bench.gpuMsP95 ?? 'n/a'} (${bench.gpuSamples ?? 0} samples), ` +
      `calls median ${bench.drawCallsMedian ?? 'n/a'}, triangles max ${bench.triangles} median ${bench.trianglesMedian ?? 'n/a'}`
  );
  if (/swiftshader|software/i.test(bench.gpu || '')) {
    console.log(`FAIL  gpu: ${bench.gpu}`);
    ok = false;
  }
  if (!ok) {
    console.error('\nGATE FAIL: performance budget');
    process.exit(1);
  }
}

console.log('\nGATE PASS');
