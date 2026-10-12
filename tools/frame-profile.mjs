// One-boot in-page frame profiler (replaces tools/profile.mjs's never-wired
// ablation rows; see CLAUDE.md).
//   npx vite preview --outDir dist --port 4700 --strictPort   (in another shell)
//   node tools/gpu-lock.mjs -- node tools/frame-profile.mjs --url http://localhost:4700 --q medium --poses fields-low,village-street,terrain-vista
// Per pose: baseline, then one ablation at a time, each measured over a fixed
// frame window with the camera parked. Reports wall frame ms, JS ms per frame
// (all rAF callbacks), and GPU ms from EXT_disjoint_timer_query_webgl2.
// Rows: shadow pass off, post bypass, pixelRatio x0.5, then each top-level
// scene layer hidden. --deep N hides each child of layer N; --castoff N
// measures layer N with castShadow off; --skip-layers drops the layer rows.
// CAVEAT: the 'post bypass' row renders straight to the canvas without a
// clear (the composer sets autoClear=false), so it reuses last frame's depth
// and under-reads; do not use it to cost the post stack.
import puppeteer from 'puppeteer-core';
import { existsSync, writeFileSync, mkdirSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (n, d = null) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const base = opt('url', 'http://localhost:4700');
const q = opt('q', 'medium');
const poses = opt('poses', 'fields-low,village-street,terrain-vista').split(',');
const frames = Number(opt('frames', '60'));
const extra = opt('extra', '');
const out = opt('out', 'review/bench/diag-prof.json');
// --deep 8,7      also hide each CHILD of these top-level layers one at a time
// --castoff 8,7   also measure each layer with castShadow forced off (shadow-pass share)
// --skip-layers   skip the top-level hide rows
const deep = (opt('deep', '') || '').split(',').filter(Boolean).map(Number);
const castoff = (opt('castoff', '') || '').split(',').filter(Boolean).map(Number);
const skipLayers = args.includes('--skip-layers');
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', `${process.env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => existsSync(p));

const browser = await puppeteer.launch({
  executablePath: CHROME, headless: false,
  defaultViewport: { width: 1920, height: 1080, deviceScaleFactor: 1 },
  args: ['--no-sandbox', '--use-angle=d3d11', '--enable-gpu', '--window-size=1920,1120', '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows'],
});
const results = [];
try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.error('[page]', e.message));
  page.on('console', (m) => { if (m.type() === 'error') console.log('[console.error]', m.text().slice(0, 300)); });
  // Wrap rAF BEFORE any app script runs so every callback is timed.
  await page.evaluateOnNewDocument(() => {
    const raf = window.requestAnimationFrame.bind(window);
    window.__JS__ = { acc: 0 };
    window.requestAnimationFrame = (cb) => raf((t) => { const s = performance.now(); try { cb(t); } finally { window.__JS__.acc += performance.now() - s; } });
  });
  const url = `${base}/?shot=${poses[0]}&q=${q}${extra ? '&' + extra : ''}`;
  console.log('boot', url);
  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(() => window.__SHOT_READY__ !== undefined, { timeout: 300000 });
  console.log(`booted in ${((Date.now() - t0) / 1000).toFixed(0)} s`);

  await page.evaluate(() => {
    const { renderer, scene } = window.__RS__;
    const gl = renderer.getContext();
    const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    window.__GPUEXT__ = !!ext;
    const pipe = window.__PIPE__;
    const camera = scene.children.find((c) => c.isPerspectiveCamera);
    window.__CAM__ = camera;
    const origPipeRender = pipe ? pipe.render.bind(pipe) : null;
    window.__BYPASS__ = false;
    const inner = (dt) => {
      if (window.__BYPASS__ || !pipe) { renderer.setRenderTarget(null); renderer.render(scene, camera); }
      else origPipeRender(dt);
    };
    const queries = [];
    window.__GPU__ = { done: [] };
    const frameFn = (dt) => {
      let qy = null;
      if (ext && queries.length < 4) { qy = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, qy); }
      inner(dt);
      if (qy) { gl.endQuery(ext.TIME_ELAPSED_EXT); queries.push(qy); }
      for (let i = queries.length - 1; i >= 0; i--) {
        const qq = queries[i];
        if (gl.getQueryParameter(qq, gl.QUERY_RESULT_AVAILABLE)) {
          const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
          const ns = gl.getQueryParameter(qq, gl.QUERY_RESULT);
          if (!disjoint) window.__GPU__.done.push(ns / 1e6);
          gl.deleteQuery(qq); queries.splice(i, 1);
        }
      }
    };
    if (pipe) pipe.render = frameFn;
    else { const r = renderer.render.bind(renderer); let busy = false; renderer.render = (s, c) => { if (busy) return r(s, c); busy = true; try { frameFn(0); } finally { busy = false; } }; }
    window.__LAYERS__ = scene.children.map((c, i) => ({ i, type: c.type, name: c.name, ctor: c.constructor.name, kids: c.children.length, mat: c.material ? (c.material.type + ':' + (c.material.name || '')) : '' }));
    window.__MEASURE__ = (n) => new Promise((res) => {
      let f = 0, last = 0; const dts = []; const js = [];
      const warm = 15;
      const tick = (t) => {
        f++;
        if (f === warm) { window.__JS__.acc = 0; window.__GPU__.done = []; last = t; }
        else if (f > warm) { dts.push(t - last); last = t; js.push(window.__JS__.acc); window.__JS__.acc = 0; }
        if (f >= warm + n) {
          const s = [...dts].sort((a, b) => a - b);
          const g = [...window.__GPU__.done].sort((a, b) => a - b);
          const mean = (a) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
          res({ frameMed: s[s.length >> 1], frameMean: mean(dts), frameP99: s[Math.floor(s.length * 0.99)] ?? s[s.length - 1], jsMean: mean(js), gpuMed: g.length ? g[g.length >> 1] : null, gpuN: g.length, calls: renderer.info.render.calls });
        } else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  });
  const layers = await page.evaluate(() => window.__LAYERS__);
  const gpuExt = await page.evaluate(() => window.__GPUEXT__);
  console.log('GPU timer ext:', gpuExt);
  console.log('layers:', JSON.stringify(layers));

  const measure = async (label, setup, teardown, arg) => {
    if (setup) await page.evaluate(setup, arg);
    const r = await page.evaluate((n) => window.__MEASURE__(n), frames);
    if (teardown) await page.evaluate(teardown, arg);
    const row = { label, ...r };
    const f = (v) => (v == null ? '  -  ' : v.toFixed(1).padStart(6));
    console.log(`${label.padEnd(34)} frame ${f(r.frameMed)} (mean ${f(r.frameMean)} p99 ${f(r.frameP99)})  js ${f(r.jsMean)}  gpu ${f(r.gpuMed)} [${r.gpuN}]`);
    return row;
  };

  for (const pose of poses) {
    if (pose !== poses[0]) {
      await page.evaluate((p) => window.__APPLY_POSE__(p), pose);
      await page.waitForFunction(() => window.__SHOT_READY__ !== undefined, { timeout: 60000 });
    }
    console.log(`\n== pose ${pose}`);
    const rows = [];
    rows.push(await measure('baseline'));
    rows.push(await measure('shadow pass off (autoUpdate=false)',
      () => { const r = window.__RS__.renderer; r.shadowMap.autoUpdate = false; },
      () => { const r = window.__RS__.renderer; r.shadowMap.autoUpdate = true; }));
    rows.push(await measure('post bypass (direct render)', () => { window.__BYPASS__ = true; }, () => { window.__BYPASS__ = false; }));
    rows.push(await measure('pixelRatio x0.5',
      () => { const { renderer } = window.__RS__; window.__PR__ = renderer.getPixelRatio(); renderer.setPixelRatio(window.__PR__ * 0.5); renderer.setSize(innerWidth, innerHeight, false); window.__PIPE__?.setSize(innerWidth, innerHeight); },
      () => { const { renderer } = window.__RS__; renderer.setPixelRatio(window.__PR__); renderer.setSize(innerWidth, innerHeight, false); window.__PIPE__?.setSize(innerWidth, innerHeight); }));
    for (const i of castoff) {
      rows.push(await measure(`castShadow off in #${i}`,
        (i) => { window.__CS__ = []; window.__RS__.scene.children[i].traverse((o) => { if (o.castShadow) { window.__CS__.push(o); o.castShadow = false; } }); },
        () => { for (const o of window.__CS__) o.castShadow = true; }, i));
    }
    for (const i of deep) {
      const kids = await page.evaluate((i) => window.__RS__.scene.children[i].children.map((c, j) => ({ j, type: c.type, name: c.name, n: c.isInstancedMesh ? c.count : (c.geometry?.index?.count ?? c.geometry?.attributes?.position?.count ?? 0), mat: c.material ? (c.material.type + ':' + (c.material.name || '')) : '', cs: !!c.castShadow, vis: c.visible })), i);
      for (const k of kids) {
        if (!k.vis) continue;
        rows.push(await measure(`  #${i}.${k.j} ${k.type}${k.name ? ':' + k.name : ''} n${k.n}${k.cs ? ' CS' : ''}`.slice(0, 34),
          (a) => { window.__RS__.scene.children[a[0]].children[a[1]].visible = false; },
          (a) => { window.__RS__.scene.children[a[0]].children[a[1]].visible = true; }, [i, k.j]));
      }
    }
    for (const L of skipLayers ? [] : layers) {
      if (L.type === 'PerspectiveCamera' || /Light/.test(L.type) || L.type === 'Object3D') continue;
      rows.push(await measure(`hide #${L.i} ${L.ctor}${L.name ? ':' + L.name : ''}${L.mat ? ' ' + L.mat : ''} (${L.kids})`.slice(0, 34),
        (i) => { window.__RS__.scene.children[i].visible = false; },
        (i) => { window.__RS__.scene.children[i].visible = true; }, L.i).catch((e) => ({ label: 'err', e: String(e) })));
    }
    results.push({ pose, rows });
  }
} finally {
  await browser.close();
}
mkdirSync('review/bench', { recursive: true });
writeFileSync(out, JSON.stringify(results, null, 2));
console.log('wrote', out);
