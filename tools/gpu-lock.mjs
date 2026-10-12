// GPU lock for parallel lanes. A bench, profile, capture or browser test taken
// while another lane is rendering measures BOTH lanes (GPU timer queries count
// time-sliced work), so every GPU command goes through this:
//
//   node tools/gpu-lock.mjs -- node tools/capture.mjs --poses ... --url http://localhost:4711
//
// Acquires review/.gpulock (mkdir is atomic on NTFS), runs the command,
// releases on exit. A lock older than 20 minutes is treated as stale. FIFO:
// each waiter drops a ticket in review/.gpuqueue and only tries the lock when
// its ticket is the oldest live one, so a long-waiting job is not starved by
// newer ones that happen to poll first. The command runs under the platform
// shell (cmd.exe on Windows): no `VAR=x cmd` prefixes.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const LOCK = resolve(import.meta.dirname, '..', 'review', '.gpulock');
const QUEUE = resolve(import.meta.dirname, '..', 'review', '.gpuqueue');
const STALE_MS = 20 * 60 * 1000;
const sep = process.argv.indexOf('--');
const cmd = process.argv.slice(sep + 1);
if (sep < 0 || cmd.length === 0) {
  console.error('usage: node tools/gpu-lock.mjs -- <command...>');
  process.exit(2);
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
mkdirSync(QUEUE, { recursive: true });
const ticket = `${String(Date.now()).padStart(15, '0')}-${process.pid}`;
writeFileSync(resolve(QUEUE, ticket), cmd.join(' '));
const dropTicket = () => rmSync(resolve(QUEUE, ticket), { force: true });
process.on('exit', dropTicket);

const headOfQueue = () => {
  for (const t of readdirSync(QUEUE).sort()) {
    const pid = Number(t.split('-')[1]);
    if (t === ticket) return true;
    if (!alive(pid)) { rmSync(resolve(QUEUE, t), { force: true }); continue; }
    return false;
  }
  return true;
};

const t0 = Date.now();
let announced = false;
for (;;) {
  if (headOfQueue()) {
    try {
      mkdirSync(LOCK);
      writeFileSync(resolve(LOCK, 'owner.txt'), `${process.pid} ${new Date().toISOString()} ${cmd.join(' ')}`);
      break;
    } catch {
      try {
        if (Date.now() - statSync(LOCK).mtimeMs > STALE_MS) {
          rmSync(LOCK, { recursive: true, force: true });
          console.log('[gpulock] removed stale lock');
          continue;
        }
      } catch {}
    }
  }
  if (!announced) { console.log('[gpulock] GPU busy, waiting...'); announced = true; }
  sleep(3000);
}
dropTicket();
console.log(`[gpulock] acquired after ${((Date.now() - t0) / 1000).toFixed(0)} s`);
let status = 1;
try {
  const r = spawnSync(cmd[0], cmd.slice(1), { stdio: 'inherit', shell: true });
  status = r.status ?? 1;
} finally {
  rmSync(LOCK, { recursive: true, force: true });
  console.log('[gpulock] released');
}
process.exit(status);
