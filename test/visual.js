'use strict';

/* Two-tab visual test over CDP for the 3D game: full round on Manor House
 * (movement, wall-stick, paint via G, lock, hunt, results) + a tour of all
 * five maps. Run: node test/visual.js  (needs server + Chrome on :9222) */

const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const URL = 'http://localhost:3777';
const SHOTS = path.join(__dirname, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

let failures = 0;
function ok(cond, label) {
  if (cond) console.log(`  ✔ ${label}`);
  else {
    failures++;
    console.error(`  ✘ FAIL: ${label}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function newPage(browser, label) {
  const ctx = browser.contexts()[0] || (await browser.newContext());
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.error(`  [${label}] PAGE ERROR:`, e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/favicon/.test(m.text())) {
      console.error(`  [${label}] console.error:`, m.text());
    }
  });
  await page.goto(URL, { waitUntil: 'load' });
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.bringToFront();
  return page;
}

async function setShortTimings(page) {
  await page.evaluate(() => {
    const el = document.getElementById('l-settings');
    const set = (i, v) => {
      const inp = el.children[i].querySelector('input');
      inp.value = v;
      inp.dispatchEvent(new Event('change'));
    };
    set(2, '15');
    set(3, '35');
  });
  await sleep(400);
}

async function startRound(page, guest) {
  // (diagnostics added below on failure)
  await page.click('#btn-start');
  await page.waitForSelector('#screen-game:not(.hidden)', { timeout: 8000, polling: 250 });
  await guest.waitForSelector('#screen-game:not(.hidden)', { timeout: 8000, polling: 250 });
  await page.waitForFunction(() => document.getElementById('overlay-role').classList.contains('hidden'), { timeout: 8000, polling: 250 });
  await guest.waitForFunction(() => document.getElementById('overlay-role').classList.contains('hidden'), { timeout: 8000, polling: 250 });
}

async function finishRoundToLobby(page) {
  try {
    await page.waitForFunction(() => S.phase === 'results' || S.phase === 'hunt', { timeout: 60000, polling: 250 });
    if ((await page.evaluate(() => S.phase)) === 'hunt') {
      await page.waitForFunction(() => S.phase === 'results', { timeout: 90000, polling: 250 });
    }
    await page.waitForFunction(() => S.phase === 'lobby', { timeout: 30000, polling: 250 });
  } catch (e) {
    const dbg = await page.evaluate(() => ({
      phase: S.phase,
      screen: S.screen,
      remaining: Math.round(S.remaining),
      players: S.players.length,
      caught: S.caught,
      ws: S.ws ? S.ws.readyState : 'null',
      sinceMsg: S.lastStateAt ? Date.now() - S.lastStateAt : -1,
      code: S.code,
      map: S.map && S.map.id,
      msglog: S._msgLog || [],
    }));
    console.error(`  [debug] finishRoundToLobby failed: phase=${dbg.phase} rem=${dbg.remaining} ws=${dbg.ws} sinceMsg=${dbg.sinceMsg} code=${dbg.code} map=${dbg.map}`);
    console.error(`  [debug] msglog: ${JSON.stringify(dbg.msglog)}`);
    throw e;
  }
}

async function main() {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
  console.log('== Chameleon Hide 3D — two-tab visual test ==');

  // --- Tab 1: host creates room on Manor House ---
  const host = await newPage(browser, 'host');
  await host.fill('#m-name', 'Ada');
  await host.selectOption('#m-map', 'manor');
  await host.click('#btn-create');
  await host.waitForSelector('#screen-lobby:not(.hidden)', { timeout: 5000, polling: 250 });
  const code = (await host.textContent('#l-code')).trim();
  ok(/^[A-Z0-9]{4}$/.test(code), `host created room ${code}`);

  // --- Tab 2: guest joins ---
  const guest = await newPage(browser, 'guest');
  await guest.fill('#j-name', 'Bo');
  await guest.fill('#j-code', code);
  await guest.click('#btn-join');
  await guest.waitForSelector('#screen-lobby:not(.hidden)', { timeout: 5000, polling: 250 });
  const guestCount = (await guest.textContent('#l-count')).trim();
  ok(guestCount === '2', `guest sees 2 players in lobby (got ${guestCount})`);

  await setShortTimings(host);
  await startRound(host, guest);

  const hostRole = await host.evaluate(() => S.role);
  const guestRole = await guest.evaluate(() => S.role);
  ok(!!hostRole && !!guestRole && hostRole !== guestRole, `private roles assigned (${hostRole}/${guestRole})`);

  const hider = hostRole === 'hider' ? host : guest;
  const seeker = hostRole === 'hider' ? guest : host;

  // --- 3D scene sanity on both tabs ---
  for (const [label, page] of [['host', host], ['guest', guest]]) {
    const sceneOk = await page.evaluate(() =>
      !!(S.scene && S.renderer && S.map && S.map.surfaces.length > 10 && S.chars.size >= 1)
    );
    ok(sceneOk, `${label}: Three.js scene built with map surfaces + characters`);
  }
  await host.screenshot({ path: path.join(SHOTS, '3d-1-prep-thirdperson.png') });

  // --- Movement (hider walks forward) ---
  const before = await hider.evaluate(() => ({ x: S.local.x, z: S.local.z }));
  await hider.keyboard.down('w');
  await sleep(900);
  await hider.keyboard.up('w');
  await sleep(300);
  const after = await hider.evaluate(() => ({ x: S.local.x, z: S.local.z }));
  ok(Math.hypot(after.x - before.x, after.z - before.z) > 0.8, `hider moved in 3D (${before.x.toFixed(1)},${before.z.toFixed(1)} -> ${after.x.toFixed(1)},${after.z.toFixed(1)})`);

  // --- Wall-stick: aim the camera west (-X = yaw -PI/2), walk, stick ---
  await hider.evaluate(() => { S.camYaw = -Math.PI / 2; S.local.yaw = S.camYaw; });
  await hider.keyboard.down('w');
  await hider.waitForFunction(() => S.local && S.local.x < 1.5, { timeout: 15000, polling: 250 }).catch(() => {});
  await hider.keyboard.up('w');
  await sleep(200);
  await hider.keyboard.press('Space');
  await sleep(500);
  const stuck = await hider.evaluate(() => ({ stuck: !!S.local.stick, x: S.local.x, z: S.local.z }));
  ok(stuck.stuck, `wall-stick engaged and snapped flush to the nearest wall (${stuck.x.toFixed(2)}, ${stuck.z.toFixed(2)})`);
  await hider.screenshot({ path: path.join(SHOTS, '3d-2-wallstick.png') });

  // --- Paint: the hider samples the wall behind them with G ---
  if ((await hider.evaluate(() => S.phase)) === 'prep') {
    await hider.keyboard.press('f');
    await hider.waitForSelector('#paint-panel:not(.hidden)', { timeout: 3000, polling: 250 });
    await hider.keyboard.press('g');
    await sleep(500);
    const torso = await hider.evaluate(() => {
      const me = S.players.find((p) => p.id === S.youId);
      return me && me.paint ? me.paint.torso : null;
    });
    ok(torso && torso !== '#f5f5f5', `hider painted torso via G sample (${torso})`);
    await hider.screenshot({ path: path.join(SHOTS, '3d-3-paint-panel.png') });

    // --- Lock pose with confirmation ---
    await hider.keyboard.press('Escape'); // close panel
    await sleep(200);
    await hider.keyboard.press('Enter');
    await sleep(400);
    await hider.keyboard.press('Enter'); // confirm
    await sleep(600);
    const locked = await hider.evaluate(() => {
      const me = S.players.find((p) => p.id === S.youId);
      return me ? me.locked : null;
    });
    ok(locked === true, 'hider locked pose after confirmation');
    await hider.screenshot({ path: path.join(SHOTS, '3d-4-posed-lock.png') });
  }

  // --- Hunt ---
  await seeker.waitForFunction(() => S.phase === 'hunt', { timeout: 40000, polling: 250 });
  await sleep(800);
  const seekerView = await seeker.evaluate(() => ({
    role: S.role,
    ownHidden: !S.chars.get(S.youId).group.visible,
  }));
  ok(seekerView.ownHidden, 'seeker first-person: own body hidden');
  await seeker.screenshot({ path: path.join(SHOTS, '3d-5-hunt-firstperson.png') });
  await hider.screenshot({ path: path.join(SHOTS, '3d-6-hunt-hider.png') });

  // Anti-cheat: a hider client never sees other hidden hiders (2p: only seekers).
  const leak = await hider.evaluate(() => {
    const me = S.players.find((p) => p.id === S.youId);
    if (!me || me.role !== 'hider') return 'n/a';
    return S.players.some((p) => p.id !== S.youId && !p.color && !p.caught) ? 'LEAK' : 'clean';
  });
  ok(leak !== 'LEAK', `anti-cheat filtering holds in 3D (${leak})`);

  // --- Results ---
  await host.waitForSelector('#overlay-results:not(.hidden)', { timeout: 120000, polling: 250 });
  await host.screenshot({ path: path.join(SHOTS, '3d-7-results.png') });
  const rows = await host.locator('#results-table tr').count();
  ok(rows >= 3, `results table renders rows (${rows})`);

  // --- Map tour: fresh room per map (host leaves, creates, guest joins) ---
  const maps = ['barn', 'sewer', 'backrooms', 'frost'];
  for (const mapId of maps) {
    await host.click('#btn-leave-game').catch(() => {});
    await sleep(400);
    await guest.goto(URL, { waitUntil: 'load' });
    await host.goto(URL, { waitUntil: 'load' });
    await host.evaluate((id) => { localStorage.setItem('ch_name', 'Ada'); }, mapId);
    await host.selectOption('#m-map', mapId);
    await host.fill('#m-name', 'Ada');
    await host.click('#btn-create');
    await host.waitForSelector('#screen-lobby:not(.hidden)', { timeout: 6000, polling: 250 });
    const code2 = (await host.textContent('#l-code')).trim();
    await guest.fill('#j-name', 'Bo');
    await guest.fill('#j-code', code2);
    await guest.click('#btn-join');
    await guest.waitForSelector('#screen-lobby:not(.hidden)', { timeout: 6000, polling: 250 });
    await startRound(host, guest);
    await sleep(1500);
    await host.screenshot({ path: path.join(SHOTS, `3d-map-${mapId}.png`) });
    const onMap = await host.evaluate(() => S.map.id);
    ok(onMap === mapId, `tour: ${mapId} loaded and round started (${onMap})`);
  }
  console.log(failures === 0 ? '\nALL 3D VISUAL TESTS PASSED' : `\n${failures} 3D VISUAL TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('3D VISUAL TEST CRASH:', e.message);
  process.exit(1);
});
