'use strict';

/* Headless e2e test: 3 bots play a full round and assert the
 * server-authoritative contract (roles, paint validation, info filtering,
 * detection, results, reconnection, kick). Run: node test/e2e.js */

const WebSocket = require('ws');
const URL = process.env.TEST_URL || 'ws://localhost:3000';

let failures = 0;
function ok(cond, label) {
  if (cond) console.log(`  ✔ ${label}`);
  else {
    failures++;
    console.error(`  ✘ FAIL: ${label}`);
  }
}

class Bot {
  constructor(name) {
    this.name = name;
    this.msgs = [];
    this.waiters = [];
    this.closed = false;
  }
  connect() {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(URL);
      this.ws.on('open', res);
      this.ws.on('error', rej);
      this.ws.on('close', () => {
        this.closed = true;
      });
      this.ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        this.msgs.push(m);
        this.waiters = this.waiters.filter((w) => !w(m));
      });
    });
  }
  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }
  waitFor(pred, timeoutMs, label) {
    const existing = this.msgs.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`timeout waiting for ${label || 'msg'}`)), timeoutMs);
      this.waiters.push((m) => {
        if (pred(m)) {
          clearTimeout(timer);
          res(m);
          return true;
        }
        return false;
      });
    });
  }
  latest(pred) {
    for (let i = this.msgs.length - 1; i >= 0; i--) if (pred(this.msgs[i])) return this.msgs[i];
    return null;
  }
  close() {
    try {
      this.ws.close();
    } catch (_) {}
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log('== Chameleon Hide e2e ==');

  // --- Room plumbing ---
  const host = new Bot('HostBot');
  const b2 = new Bot('HiderBot');
  const b3 = new Bot('RejoinBot');
  await host.connect();
  await b2.connect();
  await b3.connect();

  host.send({
    t: 'create_room',
    name: host.name,
    settings: { mapId: 'office', prepTime: 15, huntTime: 60, seekerCount: 1, isPublic: true, password: '' },
  });
  const joined = await host.waitFor((m) => m.t === 'joined', 3000, 'joined');
  const code = joined.code;
  ok(!!code, `room created: ${code}`);

  b2.send({ t: 'join_room', code, name: b2.name });
  await b2.waitFor((m) => m.t === 'joined', 3000, 'b2 joined');
  b3.send({ t: 'join_room', code, name: b3.name });
  const j3 = await b3.waitFor((m) => m.t === 'joined', 3000, 'b3 joined');
  const b3token = j3.token;

  const rs = await host.waitFor((m) => m.t === 'room_state' && m.players.length === 3, 3000, '3 players');
  ok(rs.players.length === 3, 'room_state shows 3 players');
  ok(rs.hostId === rs.youId, 'host is creator');

  // Public room browser
  host.send({ t: 'list_rooms' });
  const list = await host.waitFor((m) => m.t === 'rooms_list' && m.rooms.some((r) => r.code === code), 3000, 'rooms_list');
  ok(list.rooms.some((r) => r.code === code), 'room appears in public browser');

  // --- Movement sync in lobby (march toward map center to dodge walls) ---
  await b2.waitFor((m) => m.t === 'state', 3000, 'b2 first state');
  const before = b2.latest((m) => m.t === 'state');
  const hb0 = before.players.find((p) => p.name === 'HostBot');
  for (let i = 0; i < 24; i++) host.send({ t: 'input', dx: 0, dy: 1, yaw: Math.atan2(8 - hb0.x, 15 - hb0.z) });
  await sleep(1200);
  host.send({ t: 'input', dx: 0, dy: 0 });
  await sleep(300);
  const st2 = b2.latest((m) => m.t === 'state');
  const hostBefore = before && before.players.find((p) => p.name === 'HostBot');
  const hostAfter = st2.players.find((p) => p.name === 'HostBot');
  ok(hostBefore && hostAfter && Math.abs(hostAfter.x - hostBefore.x) + Math.abs(hostAfter.z - hostBefore.z) > 1.5, 'host movement replicated to other client');

  // --- Start round / roles ---
  host.send({ t: 'start_game' });
  const [r1, r2, r3] = await Promise.all([
    host.waitFor((m) => m.t === 'your_role', 8000, 'role host'),
    b2.waitFor((m) => m.t === 'your_role', 8000, 'role b2'),
    b3.waitFor((m) => m.t === 'your_role', 8000, 'role b3'),
  ]);
  const roles = [r1.role, r2.role, r3.role];
  ok(roles.filter((x) => x === 'seeker').length === 1, `exactly 1 seeker assigned (${roles.join(',')})`);

  const seekerBot = r1.role === 'seeker' ? host : r2.role === 'seeker' ? b2 : b3;
  const hiderBots = [host, b2, b3].filter((b) => b !== seekerBot);
  console.log(`  seeker: ${seekerBot.name}`);

  // --- Paint validation (prep phase) ---
  await Promise.all([host, b2, b3].map((b) => b.waitFor((m) => m.t === 'phase_change' && m.phase === 'prep', 10000, 'prep')));
  const hider = hiderBots[0];
  const st = hider.latest((m) => m.t === 'state');
  const me = st.players.find((p) => p.id === hider.latest((m) => m.t === 'room_state').youId);
  ok(!!me, 'hider sees own state during prep');

  // valid paint: sample right next to the hider
  hider.send({ t: 'paint', region: 'torso', x: Math.round(me.x * 100) / 100 + 1, z: Math.round(me.z * 100) / 100 });
  const pb = await hider.waitFor((m) => m.t === 'paint_broadcast' && m.playerId === me.id, 3000, 'paint_broadcast');
  ok(/^#[0-9a-f]{6}$/.test(pb.color), `paint validated server-side (${pb.color})`);

  // invalid paint: too far away
  hider.send({ t: 'paint', region: 'head', x: Math.min(38, Math.round(me.x) + 8), z: Math.round(me.z) });
  const err = await hider.waitFor((m) => m.t === 'error', 3000, 'paint error');
  ok(/far/i.test(err.msg), 'far sample rejected');

  // seeker cannot paint
  const seekerState = seekerBot.latest((m) => m.t === 'state');
  const seekerMe = seekerState.players[0];
  seekerBot.send({ t: 'paint', region: 'torso', x: Math.round(seekerMe.x) + 1, z: Math.round(seekerMe.z) });
  const err2 = await seekerBot.waitFor((m) => m.t === 'error', 3000, 'seeker paint error');
  ok(/only hiders/i.test(err2.msg), 'seeker paint rejected');

  // --- Reconnection during prep ---
  b3.close();
  await sleep(300);
  const b3b = new Bot('RejoinBot');
  await b3b.connect();
  b3b.send({ t: 'join_room', code, name: 'RejoinBot', token: b3token });
  const rj = await b3b.waitFor((m) => m.t === 'joined' && m.reconnected, 4000, 'rejoined');
  ok(!!rj.reconnected, 'reconnection via token restores seat mid-round');

  // --- Info filtering during hunt ---
  await Promise.all([host, b2, b3b].map((b) => b.waitFor((m) => m.t === 'phase_change' && m.phase === 'hunt', 20000, 'hunt')));

  // Seeker's snapshots must not include hidden hiders.
  const seekerIsB3 = seekerBot === b3;
  const seekClient = seekerIsB3 ? b3b : seekerBot;
  let leak = false;
  const hiderIds = new Set();
  for (const b of [host, b2, b3b]) {
    const rsx = b.latest((m) => m.t === 'room_state');
    const role = b === seekClient ? 'seeker' : 'hider?';
    void role;
    void rsx;
  }
  // Determine hider ids from each hider's own snapshot (self id known via room_state youId)
  const youIds = {};
  for (const b of [host, b2, b3b]) {
    const rsx = b.latest((m) => m.t === 'room_state');
    youIds[b.name] = rsx.youId;
  }
  for (const b of [host, b2, b3b]) {
    if (b === seekClient) continue;
    hiderIds.add(youIds[b.name]);
  }
  // Only Hunt-phase snapshots count: Prep is open to everyone by design.
  await seekClient.waitFor((m) => m.t === 'state' && m.phase === 'hunt', 5000, 'first hunt state');
  for (let i = 0; i < 30; i++) {
    const s = seekClient.latest((m) => m.t === 'state' && m.phase === 'hunt');
    if (s) {
      for (const p of s.players) {
        if (hiderIds.has(p.id) && !p.caught) {
          leak = true;
          console.error(`    leaked entry: id=${p.id} phase=${s.phase} caught=${p.caught} x=${p.x} y=${p.y}`);
        }
      }
    }
    await sleep(100);
  }
  ok(!leak, 'anti-cheat: seeker client never receives hidden hider positions');

  // Hider sees seekers during hunt
  const hiderClient = hiderBots[0] === b3 ? b3b : hiderBots[0];
  const hs = hiderClient.latest((m) => m.t === 'state');
  ok(hs.players.some((p) => p.color), 'hider sees seekers during hunt');

  // --- Hunt: hiders gather at map center during prep, then freeze.
  // The seeker marches to the center; white paint + proximity => detection.
  const march = setInterval(() => {
    for (const b of [host, b2, b3b]) {
      if (b === seekClient) continue;
      const s = b.latest((m) => m.t === 'state');
      const meP = s && s.players.find((p) => p.id === youIds[b.name]);
      if (!meP) continue;
      b.send({ t: 'input', dx: 0, dy: 1, yaw: Math.atan2(8 - meP.x, 15 - meP.z) });
    }
  }, 150);
  await sleep(13000); // hiders walk to center while prep runs
  clearInterval(march);
  for (const b of [host, b2, b3b]) b.send({ t: 'input', dx: 0, dy: 0 });

  // Seeker marches toward the hider cluster, aiming its cone at the target.
  const hunt = setInterval(() => {
    const s = seekClient.latest((m) => m.t === 'state');
    const meP = s && s.players.find((p) => p.id === youIds[seekClient.name]);
    if (!meP) return;
    const yaw = Math.atan2(8 - meP.x, 15 - meP.z);
    seekClient.send({ t: 'input', dx: 0, dy: 1, yaw });
  }, 150);

  let caughtMsg = null;
  try {
    caughtMsg = await host.waitFor((m) => m.t === 'player_caught', 80000, 'player_caught');
  } catch (_) {}
  clearInterval(hunt);
  for (const b of [host, b2, b3b]) b.send({ t: 'input', dx: 0, dy: 0 });
  ok(!!caughtMsg, `server-authoritative detection fired (${caughtMsg ? caughtMsg.hiderName + ' by ' + caughtMsg.seekerName : 'none'})`);

  // --- Results ---
  const results = await host.waitFor((m) => m.t === 'round_results', 90000, 'round_results');
  ok(results.rows.length === 3, `results scoreboard has all 3 players (${results.rows.length})`);
  ok(results.rows.every((r) => typeof r.points === 'number' && typeof r.total === 'number'), 'results include points and totals');

  // --- Back to lobby ---
  await host.waitFor((m) => m.t === 'phase_change' && m.phase === 'lobby', 20000, 'back to lobby');
  ok(true, 'round looped back to lobby');

  // --- Kick ---
  host.send({ t: 'kick', playerId: youIds['RejoinBot'] });
  const kicked = await b3b.waitFor((m) => m.t === 'kicked', 4000, 'kicked');
  ok(!!kicked, 'host can kick a player');

  host.close();
  b2.close();
  b3b.close();

  console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('TEST CRASH:', e.message);
  process.exit(1);
});
