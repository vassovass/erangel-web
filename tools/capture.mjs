// Screenshot + benchmark harness on the REAL GPU.
//
//   node tools/capture.mjs --poses terrain-vista,fields-low --out review/shots/terrain/cycle-1
//   node tools/capture.mjs --bench --out review/bench/latest.json
//
// Options: --url <base>  use a running server (dev or preview); otherwise this
//          script spawns `npx vite preview` over dist/ (run a build first).
//          --tod <h>     time-of-day override appended to the app URL.
//          --headful     force a visible window (benches always run headful:
//                        headless FPS numbers are not trustworthy).
//          --uncapped    launch with vsync and the frame-rate limit off, so
//                        frame times are the real cost instead of 16.7 ms
//                        multiples (diagnostic / lane benches; the vsync-on
//                        run stays the player-facing gate number).
//                        Read only avgFps / gpuMs from an uncapped run, never
//                        its tails: with the limiter off the CPU queues frames
//                        ahead of the GPU and then blocks inside a callback,
//                        so p1Low and jsMs p95/p99 there are back-pressure,
//                        not hitches (measured 2026-10-13 on medium: uncapped
//                        79 frames > 100 ms, vsync-on 0, worst 84 ms). Frame
//                        tails come from a vsync-on `--bench --js-ms` run.
//          --js-ms       bench only: also record JS ms per frame (every rAF
//                        callback of a frame, summed). Implied by --uncapped.
//                        jsMs covers EXACTLY the frames behind bench.ts's
//                        avgFps/p1Low (its 3 s warmup is reported apart as
//                        jsMsWarmup), and `wall` gives fps/1%-low from rAF
//                        timestamps over that same window, with no 250 ms
//                        clamp (engine.tick clamps its dt, so the bench's
//                        own p1Low can never read below 4.0).
//                        GPU ms per frame comes from src/debug/bench.ts
//                        itself (gpuMsMedian / gpuMsP95); a second timer
//                        query here would nest inside its query and fail.
//
// GPU: launched with ANGLE D3D11 (--use-angle=d3d11), the verified path for
// hardware WebGL in headless Chrome on Intel Gen9.5. --use-angle=gl crashes
// this HD 620 driver's GPU process. Any run that lands on SwiftShader FAILS.

import puppeteer from 'puppeteer-core';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const args = process.argv.slice(2);
function opt(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
}
const flag = (name) => args.includes(`--${name}`);

const CHROME_PATHS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  `${process.env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];

function findBrowser() {
  for (const p of CHROME_PATHS) if (existsSync(p)) return p;
  throw new Error('No Chrome/Edge found in standard locations');
}

async function startPreview(attempt = 0) {
  if (attempt >= 3) throw new Error('vite preview failed 3 times');
  try {
    return await startPreviewOnce();
  } catch {
    return startPreview(attempt + 1);
  }
}

// Kill the whole process tree. On Windows child.kill() terminates only the
// top process and orphans anything beneath it with the port still bound.
function killTree(child) {
  if (!child || child.pid == null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
  }
}

async function startPreviewOnce() {
  const port = 4300 + Math.floor(Math.random() * 400);
  const dist = opt('dist');
  const root = resolve(import.meta.dirname, '..');
  // Run vite's own bin under this node, no shell: the child IS the server, so
  // killing it frees the port (npx under cmd.exe left vite orphaned).
  const viteBin = resolve(root, 'node_modules/vite/bin/vite.js');
  const previewArgs = ['preview', '--port', String(port), '--strictPort'];
  if (dist) previewArgs.push('--outDir', dist);
  const child = existsSync(viteBin)
    ? spawn(process.execPath, [viteBin, ...previewArgs], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn('npx', ['vite', ...previewArgs], { cwd: root, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const url = await new Promise((resolveUrl, reject) => {
      const timer = setTimeout(() => reject(new Error('vite preview did not start in 30s')), 30000);
      // vite 8 colours its banner; strip ANSI escapes, and match on the
      // accumulated text so a line split across stdout chunks still matches.
      let buf = '';
      child.stdout.on('data', (d) => {
        buf = (buf + String(d)).replace(/\x1b\[[0-9;]*m/g, '').slice(-4096);
        const m = buf.match(/Local:\s+(http:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolveUrl(m[1].replace(/\/$/, ''));
        }
      });
      child.stderr.on('data', (d) => {
        if (String(d).includes('EADDRINUSE')) {
          clearTimeout(timer);
          reject(new Error('preview port in use'));
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`vite preview exited ${code}`));
      });
    });
    return { url, kill: () => killTree(child) };
  } catch (err) {
    killTree(child);
    throw err;
  }
}

async function launch(headful) {
  // --uncapped: real frame cost instead of vsync-quantized intervals.
  const uncapped = flag('uncapped') ? ['--disable-gpu-vsync', '--disable-frame-rate-limit'] : [];
  return puppeteer.launch({
    executablePath: findBrowser(),
    headless: !headful,
    defaultViewport: { width: 1920, height: 1080, deviceScaleFactor: 1 },
    args: [
      '--no-sandbox',
      '--use-angle=d3d11',
      '--enable-gpu',
      '--window-size=1920,1120',
      '--force-color-profile=srgb',
      '--disable-infobars',
      '--hide-crash-restore-bubble',
      ...uncapped,
    ],
  });
}

async function verifyGpu(page) {
  const rendererStr = await page.evaluate(() => {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    if (!gl) return 'NO-WEBGL';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : 'unknown';
  });
  if (/swiftshader|software/i.test(rendererStr) || rendererStr === 'NO-WEBGL') {
    throw new Error(`Software rendering detected: ${rendererStr}`);
  }
  return rendererStr;
}

async function waitForGlobal(page, name, timeoutMs) {
  await page.waitForFunction((n) => window[n] !== undefined, { timeout: timeoutMs }, name);
}

async function main() {
  const out = opt('out');
  if (!out) throw new Error('--out is required');
  const bench = flag('bench');
  const headful = bench || flag('headful');
  const tod = opt('tod');

  let server = null;
  let base = opt('url');
  if (!base) {
    server = await startPreview();
    base = server.url;
  }

  const browser = await launch(headful);
  try {
    const page = await browser.newPage();
    page.on('pageerror', (e) => console.error('[page]', e.message));
    page.on('console', (m) => {
      const t = m.type();
      if (t === 'error' || t === 'warning') console.log(`[console.${t}]`, m.text().slice(0, 500));
    });
    const gpu = await verifyGpu(page);
    console.log(`GPU: ${gpu}`);

    if (flag('game')) {
      // Smoke test: boot the full game mode, wait for the loader to finish,
      // let the match run a few seconds, screenshot.
      await page.goto(`${base}/`, { waitUntil: 'load', timeout: 60000 });
      await page.waitForFunction(
        () => document.getElementById('loading')?.classList.contains('done'),
        { timeout: 120000 }
      );
      // --click drops through the pre-game "CLICK TO DEPLOY" gate so a review
      // capture frames the HUD, not the deploy card. The click is the real
      // thing (it requests pointer lock); the fallback only covers headless
      // builds where pointer lock is refused.
      if (flag('click')) {
        await page.mouse.click(960, 540);
        await new Promise((r) => setTimeout(r, 400));
        await page.evaluate(() => {
          for (const el of Array.from(document.body.children)) {
            if (el instanceof HTMLElement && /CLICK TO DEPLOY/i.test(el.textContent || '')) {
              el.style.opacity = '0';
            }
          }
        });
      }
      await new Promise((r) => setTimeout(r, 4000));
      const state = await page.evaluate(() => ({
        alive: document.getElementById('alive')?.textContent,
        zone: document.getElementById('zonetimer')?.textContent,
        ammo: document.getElementById('mag')?.textContent,
      }));
      console.log('game state:', JSON.stringify(state));

      // Draw calls in game mode. Post-processing resets renderer.info on every
      // internal render, so a plain read after the frame reports the last
      // fullscreen pass (1 call). window.__FRAMEINFO__ (src/debug/shots.ts)
      // freezes autoReset and averages over 20 frames for the real per-frame
      // cost INCLUDING the post passes; the inline copy covers older builds.
      const readInfo = () =>
        page.evaluate(
          () =>
            window.__FRAMEINFO__ ? window.__FRAMEINFO__(20) : new Promise((res) => {
              const r = window.__RS__?.renderer;
              if (!r) return res(null);
              const prev = r.info.autoReset;
              r.info.autoReset = false;
              r.info.reset();
              let f = 0;
              const tick = () => {
                f++;
                if (f >= 20) {
                  const out = {
                    calls: Math.round(r.info.render.calls / f),
                    triangles: Math.round(r.info.render.triangles / f),
                  };
                  r.info.autoReset = prev;
                  res(out);
                } else requestAnimationFrame(tick);
              };
              requestAnimationFrame(tick);
            })
        );
      const pressKeys = async (spec) => {
        for (const k of String(spec).split('+').filter(Boolean)) await page.keyboard.press(k);
      };

      // --steps name[:key[+key]][@waitMs],...  captures several HUD states from
      // ONE boot (world-gen costs ~2 min, so re-booting per state is wasteful).
      // With --steps, --out is a DIRECTORY. Without it the original
      // single-file behaviour is unchanged.
      const steps = opt('steps');
      const extraWait = Number(opt('wait', '0')) || 0;
      const pressKey = opt('press-key');
      if (steps) {
        mkdirSync(resolve(out), { recursive: true });
        for (const raw of steps.split(',').filter(Boolean)) {
          const [head, waitStr] = raw.split('@');
          const [name, keys] = head.split(':');
          if (keys) await pressKeys(keys);
          await new Promise((r) => setTimeout(r, Number(waitStr) || 800));
          const file = resolve(out, `${name}.png`);
          await page.screenshot({ path: file });
          const info = await readInfo();
          console.log(`  -> ${file}${info ? ` (calls: ${info.calls}, tris: ${info.triangles})` : ''}`);
        }
      } else {
        if (pressKey) await pressKeys(pressKey.replace(/,/g, '+'));
        if (extraWait) await new Promise((r) => setTimeout(r, extraWait));
        mkdirSync(dirname(resolve(out)), { recursive: true });
        await page.screenshot({ path: resolve(out) });
        const info = await readInfo();
        console.log(`  -> ${resolve(out)}${info ? ` (calls: ${info.calls}, tris: ${info.triangles})` : ''}`);
      }
    } else if (bench) {
      // --q <preset> benches a named preset; without it the bench runs the
      // default play preset (medium), which carries NO post-AO. The `full`
      // stack (high/ultra) is only measured when asked for by name.
      const q = opt('q');
      const url = `${base}/?bench=1${tod ? `&tod=${tod}` : ''}${q ? `&q=${q}` : ''}`;
      console.log(`bench: ${url}${flag('uncapped') ? ' (uncapped: vsync off)' : ''}`);
      const jsMs = flag('js-ms') || flag('uncapped');
      if (jsMs) {
        // Time every rAF callback from before any app script runs. Callbacks
        // of one frame share its timestamp, so a new timestamp closes a frame:
        // frames[i] is that frame's summed JS ms and ts[i] its rAF timestamp.
        // The record FREEZES in the frame that writes __BENCH_RESULT__ (call it
        // N): endT = t(N) and frame N itself is never pushed. engine.stats()
        // measures the intervals ENDING at ticks up to N, i.e. the work of the
        // frames before N, so the last `result.frames` entries line up with
        // avgFps/p1Low exactly, and nothing after the result leaks in.
        await page.evaluateOnNewDocument(() => {
          const raf = window.requestAnimationFrame.bind(window);
          const J = (window.__JSMS__ = { acc: 0, lastT: -1, frames: [], ts: [], endT: -1, frozen: false });
          window.requestAnimationFrame = (cb) =>
            raf((t) => {
              if (t !== J.lastT) {
                if (J.lastT >= 0 && !J.frozen) {
                  J.frames.push(J.acc);
                  J.ts.push(J.lastT);
                  if (J.frames.length > 20000) {
                    J.frames.splice(0, 10000);
                    J.ts.splice(0, 10000);
                  }
                }
                J.acc = 0;
                J.lastT = t;
              }
              const s = performance.now();
              try {
                cb(t);
              } finally {
                J.acc += performance.now() - s;
                if (!J.frozen && window.__BENCH_RESULT__ !== undefined) {
                  J.frozen = true;
                  J.endT = t;
                }
              }
            });
        });
      }
      const t0 = Date.now();
      await page.goto(url, { waitUntil: 'load', timeout: 60000 });
      // The world boot alone can take minutes (1M height queries); give it its
      // own window so a slow boot is not reported as a stalled bench.
      await page.waitForFunction(
        () => document.getElementById('loading')?.classList.contains('done') || window.__BENCH_RESULT__ !== undefined,
        { timeout: 300000 }
      );
      const bootS = (Date.now() - t0) / 1000;
      console.log(`  booted in ${bootS.toFixed(0)} s`);
      // Boot frames are not bench frames (whatever remains before the bench
      // window after this clear is the warmup, reported as jsMsWarmup).
      if (jsMs) {
        await page.evaluate(() => {
          if (window.__JSMS__) {
            window.__JSMS__.frames = [];
            window.__JSMS__.ts = [];
          }
        });
      }
      await waitForGlobal(page, '__BENCH_RESULT__', 90000);
      const result = JSON.parse(await page.evaluate(() => window.__BENCH_RESULT__));
      result.bootSeconds = Math.round(bootS);
      if (flag('uncapped')) result.uncapped = true;
      if (jsMs) {
        const J = await page.evaluate(() => {
          const j = window.__JSMS__;
          return j ? { frames: j.frames, ts: j.ts, endT: j.endT, frozen: j.frozen } : null;
        });
        const r2 = (v) => +v.toFixed(2);
        const summary = (a) => {
          if (!a.length) return null;
          const s = [...a].sort((x, y) => x - y);
          const pick = (p) => r2(s[Math.min(s.length - 1, Math.floor(s.length * p))]);
          return {
            n: s.length,
            mean: r2(s.reduce((x, y) => x + y, 0) / s.length),
            med: pick(0.5),
            p95: pick(0.95),
            p99: pick(0.99),
            max: r2(s[s.length - 1]),
          };
        };
        const all = J?.frames ?? [];
        // The bench window is the last `result.frames` closed frames.
        const n = Math.min(all.length, result.frames || all.length);
        const win = all.slice(all.length - n);
        result.jsMs = summary(win);
        if (result.jsMs) {
          result.jsMs.window = 'bench';
          // Fewer recorded frames than the bench counted: the boot clear landed
          // inside the window (or the record never froze). Say so, do not guess.
          if (n < result.frames || !J.frozen) result.jsMs.partial = true;
        }
        result.jsMsWarmup = summary(all.slice(0, all.length - n));
        // Wall-clock frame intervals over the SAME frames, from rAF timestamps:
        // interval i = t(i+1) - t(i), the last one closing on endT.
        if (J && J.frozen && n > 1) {
          const T = [...J.ts.slice(J.ts.length - n), J.endT];
          const iv = [];
          for (let i = 1; i < T.length; i++) iv.push(T[i] - T[i - 1]);
          const total = iv.reduce((x, y) => x + y, 0);
          const worst = [...iv].sort((x, y) => y - x);
          const k = Math.max(1, Math.floor(worst.length * 0.01));
          const p1Ms = worst.slice(0, k).reduce((x, y) => x + y, 0) / k;
          result.wall = {
            seconds: +(total / 1000).toFixed(1),
            avgFps: +((iv.length * 1000) / total).toFixed(1),
            p1Low: +(1000 / p1Ms).toFixed(1),
            // Median far below gpuMsMedian = the CPU runs ahead of the GPU and
            // then blocks in a callback (back-pressure), typical of --uncapped.
            medMs: r2(worst[worst.length >> 1]),
            p95Ms: r2(worst[Math.floor(worst.length * 0.05)]),
            maxMs: r2(worst[0]),
            // Frames the engine clamped to 250 ms: each one under-counts in
            // the bench's avgFps and floors its p1Low at 4.0.
            over250: iv.filter((v) => v > 250).length,
          };
          // Where the spikes land: bench frames whose rAF callbacks took over
          // 100 ms. over100 counts all of them, split by camera phase; the list
          // keeps the 40 worst, in time order. atS = wall seconds into the
          // window; benchS = the camera script's clock (3 s warmup + engine-
          // clamped dt: orbit before 18 s, low coastal pass after, end 30 s).
          // jsMs is ALL time in rAF callbacks: JS plus any blocking GL/driver
          // work (shader link, texture upload, sync readback); this harness
          // cannot split them.
          let hitches = [];
          const over100 = { all: 0, orbit: 0, lowPass: 0 };
          let benchMs = 3000;
          for (let i = 0; i < n; i++) {
            if (win[i] > 100) {
              over100.all++;
              over100[benchMs < 18000 ? 'orbit' : 'lowPass']++;
              hitches.push({ atS: +((T[i] - T[0]) / 1000).toFixed(2), benchS: +(benchMs / 1000).toFixed(1), jsMs: r2(win[i]), wallMs: r2(iv[i]) });
            }
            benchMs += Math.min(iv[i], 250);
          }
          if (hitches.length > 40) hitches = hitches.sort((x, y) => y.jsMs - x.jsMs).slice(0, 40).sort((x, y) => x.atS - y.atS);
          result.wall.over100 = over100;
          result.wall.hitches = hitches;
          // Mechanical alignment proof (ui-c2 audit): with no engine-clamped
          // frame the wall window and the bench window are the same frames, so
          // their fps must agree and the window must span the bench's 27 s.
          // jsMs.n == frames proves nothing (n is capped at frames).
          if (result.wall.over250 === 0 && typeof result.avgFps === 'number') {
            result.wall.alignDeltaFps = +(result.wall.avgFps - result.avgFps).toFixed(2);
            if (Math.abs(result.wall.alignDeltaFps) > 0.5 || Math.abs(result.wall.seconds - 27) > 0.5) {
              if (result.jsMs) result.jsMs.misaligned = true;
            }
          }
        }
      }
      result.gpu = gpu;
      result.headful = headful;
      result.timestamp = new Date().toISOString();
      mkdirSync(dirname(resolve(out)), { recursive: true });
      writeFileSync(resolve(out), JSON.stringify(result, null, 2));
      console.log(JSON.stringify(result, null, 2));
    } else {
      const poses = (opt('poses') || '').split(',').filter(Boolean);
      if (poses.length === 0) throw new Error('--poses is required for shot capture');
      mkdirSync(resolve(out), { recursive: true });
      // World-gen is expensive: boot ONCE on the first pose, then re-pose in-page.
      let booted = false;
      for (const pose of poses) {
        if (!booted) {
          // --q <preset> captures at a play preset instead of the ultra review budget.
          const url = `${base}/?shot=${pose}${tod ? `&tod=${tod}` : ''}${opt('q') ? `&q=${opt('q')}` : ''}`;
          console.log(`shot: ${url}`);
          await page.goto(url, { waitUntil: 'load', timeout: 60000 });
          await waitForGlobal(page, '__SHOT_READY__', 240000);
          booted = true;
          // Ground-contact skirt coverage (world/bld-shadow.ts): a budget that
          // runs out leaves later casters skirtless, silently.
          const decals = await page.evaluate(() => window.__DECALS__ ?? null);
          if (decals) console.log(`  decals: ${decals.drawn}/${decals.casters} casters, ${decals.vertices} verts`);
        } else {
          console.log(`shot (re-pose): ${pose}`);
          const ok = await page.evaluate((p) => window.__APPLY_POSE__ && window.__APPLY_POSE__(p), pose);
          if (!ok) {
            console.error(`  !! unknown pose ${pose}, skipped`);
            continue;
          }
          await waitForGlobal(page, '__SHOT_READY__', 60000);
        }
        const file = resolve(out, `${pose}.png`);
        await page.screenshot({ path: file });
        const info = await page.evaluate(() => (window.__INFO__ ? window.__INFO__() : null));
        console.log(`  -> ${file}${info ? ` (calls: ${info.calls}, tris: ${info.triangles})` : ''}`);
      }
    }
  } finally {
    await browser.close();
    server?.kill();
  }
}

main().catch((err) => {
  console.error(`CAPTURE FAILED: ${err.message}`);
  process.exit(1);
});
