// Does shooting actually hurt anyone? The 00:58 playtest asserted that firing
// CONSUMES AMMO and that a scripted damageBot() call kills — it never asserted
// that a real bullet, fired from the real weapon down the real crosshair, ever
// reaches a bot. This does, plus the reciprocal (a bot shooting the player) and
// loot pickup, which is the other thing reported broken.
//
//   node tools/combat-test.mjs --url http://localhost:4530

import puppeteer from 'puppeteer-core';
import { existsSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (n, d = null) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};
const base = opt('url', 'http://localhost:4530');

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  `${process.env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find((p) => existsSync(p));

let fails = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) fails++;
};

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  defaultViewport: { width: 1280, height: 720 },
  args: ['--no-sandbox', '--use-angle=d3d11', '--enable-gpu'],
});

try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => { console.error('[pageerror]', e.message); fails++; });
  await page.goto(`${base}/?q=low`, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(
    () => document.getElementById('loading')?.classList.contains('done'),
    { timeout: 300000 }
  );
  await new Promise((r) => setTimeout(r, 1500));

  // --- 1. player shoots a bot ------------------------------------------------
  const staged = await page.evaluate(() => window.__TEST__.encounter(18));
  check('encounter staged', staged === true);

  const before = await page.evaluate(() => window.__TEST__.combat());
  await page.click('canvas');                       // pointer lock -> weapon live
  await new Promise((r) => setTimeout(r, 300));
  // SHORT BURSTS, re-aiming between them. A single 2.5 s burst walks the muzzle
  // several degrees up the AKM recoil pattern and every later round sails over
  // the target — correct weapon behaviour, and a bad way to ask "can bullets
  // hit a bot at all".
  // ADS (right button held) then short bursts. Hip fire at 18 m is a genuine
  // coin flip by design — testing the hit path through the widest spread the
  // weapon has makes the result about luck instead of about whether damage
  // works at all.
  await page.mouse.down({ button: 'right' });
  for (let i = 0; i < 6; i++) {
    await page.evaluate(() => window.__TEST__.encounter(12));
    await new Promise((r) => setTimeout(r, 300));
    await page.mouse.down();
    await new Promise((r) => setTimeout(r, 300));   // ~3 rounds
    await page.mouse.up();
    await new Promise((r) => setTimeout(r, 400));
  }
  await page.mouse.up({ button: 'right' });
  const after = await page.evaluate(() => window.__TEST__.combat());

  check('rounds left the muzzle', after.fired > before.fired,
        `fired ${before.fired} -> ${after.fired}`);
  check('bullets resolved against the world', after.impacts + after.targetHits > 0,
        `impacts ${after.impacts}, target hits ${after.targetHits}`);
  check('BULLETS HIT THE BOT', after.targetHits > 0, `target hits ${after.targetHits}`);
  // Whole-field: which bot the aim ray happens to resolve to varies, so assert
  // that SOMEONE out there lost health rather than trusting a single lookup.
  check('A BOT LOST HEALTH', after.minBotHp < 100,
        `lowest bot hp ${after.minBotHp}, alive ${after.botsAlive}/15`);

  // --- 1b. the player's hit volume (xint c2, review-1 blocker) ---------------
  // Bot-style chest shots (+/-8 cm cone, 0-45 degrees above) at a standing and
  // a CROUCHED player: a crouched capsule used to have a 6 cm hole between
  // body band and head sphere exactly where bots aimed (39% head, 41% clean
  // pass-through), and steep shots went through the chest of anyone.
  const hv = await page.evaluate(() => window.__AI_TEST__?.playerHitProbe?.() ?? null);
  if (!hv) check('player hit volume probe available', false, '__AI_TEST__.playerHitProbe missing');
  else {
    for (const st of ['standing', 'crouched']) {
      const r = hv[st];
      check(`player ${st}: chest shots hit, few headshots`, r.miss / r.n < 0.05 && r.head / r.n < 0.15,
            `body ${r.body}, head ${r.head}, pass-through ${r.miss} of ${r.n}`);
    }
  }

  // --- 2. bots shoot the player ---------------------------------------------
  // Stand still, in the open, close. Bots now have a reaction delay and a real
  // aim cone, so this needs a genuine engagement window, not a glance.
  await page.evaluate(() => window.__TEST__.encounter(10));
  const p0 = await page.evaluate(() => window.__TEST__.state().playerHp);
  await new Promise((r) => setTimeout(r, 16000));
  const p1 = await page.evaluate(() => window.__TEST__.combat());
  check('PLAYER TAKES RETURN FIRE', p1.damageTaken > 0,
        `cumulative damage taken ${p1.damageTaken.toFixed(1)}`);

  // --- 3. bot hit volumes (xint) ---------------------------------------------
  // The drawn head scores head at centre and crown, the neck scores body, and
  // rays 0.25 m beside the jaw are air (review-1: the old band ran a 0.72 m
  // wide cylinder up to the jaw and scored those as chest hits). Only bots
  // the camera sees unoccluded at every probe point count.
  // Runs BEFORE the solidity probe, which parks the player 0.38 m from a
  // building wall: from there every staged bot was occluded, "checked 0"
  // scored as a pass, and a head/neck/jaw regression would have shipped green.
  // Re-stage once in the open (both stances probe from the same spot) and wait
  // for rendered frames: headProbe reads the CAMERA, which the controller only
  // syncs to the player in update(). A probe needs at least 3 bots checked.
  const st = await page.evaluate(() => window.__TEST__.encounter(14));
  check('head probe staged in the open', st === true);
  await new Promise((r) => setTimeout(r, 400));
  await page.evaluate(() => new Promise((r) =>
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))));
  for (const crouch of [false, true]) {
    const hp = await page.evaluate((c) => window.__AI_TEST__?.headProbe?.(8, c) ?? null, crouch);
    if (!hp) { check('bot hit volume probe available', false, '__AI_TEST__.headProbe missing'); break; }
    const ok = hp.checked >= 3 &&
      hp.headOk === hp.checked && hp.crownOk === hp.checked && hp.neckOk === hp.checked && hp.jawClear === hp.checked;
    const detail = `staged ${hp.staged}, checked ${hp.checked}: head ${hp.headOk}, crown ${hp.crownOk}, neck=body ${hp.neckOk}, jaw clear ${hp.jawClear}`;
    check(`bot hit volumes (${crouch ? 'crouched' : 'standing'})`, ok,
          ok ? detail : `${detail}${hp.checked < 3 ? ' (need >= 3 checked)' : ''}; skipped: ${hp.skipped?.join('; ') || 'none'}`);
  }

  // --- 4. loot ---------------------------------------------------------------
  const loot = await page.evaluate(() => window.__TEST__.lootProbe());
  check('loot is reachable and pickable', loot.picked === true,
        `nearest ${loot.type ?? 'none'} at ${loot.dist?.toFixed?.(2) ?? '?'}m, reserve ${loot.before} -> ${loot.after}`);

  // --- 5. solidity (last: it leaves the player against a wall) --------------
  const solid = await page.evaluate(() => window.__TEST__.solidProbe());
  check('buildings block movement', solid.blocked === true,
        `walked ${solid.penetration.toFixed(2)}m into a wall`);
} finally {
  await browser.close();
}

console.log(fails === 0 ? '\nCOMBAT TEST PASS' : `\nCOMBAT TEST FAIL (${fails})`);
process.exit(fails === 0 ? 0 : 1);
