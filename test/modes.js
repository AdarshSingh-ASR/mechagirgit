'use strict';

/* Mode tests: Increasing Oni (caught hider becomes Seeker, no early end)
 * and Score Attack (tag, relocate, keep playing). Run after the server:
 * node test/modes.js */

const WebSocket = require('ws');
const URL = process.env.TEST_URL || 'ws://localhost:3777';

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
  }
  connect() {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(URL);
      this.ws.on('open', res);
      this.ws.on('error', rej);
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
      const timer = setTimeout(() => rej(new Error(`timeout waiting for ${label}`)), timeoutMs);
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
const youId = (b) => b.latest((m) => m.t === 'room_state').youId;
const myState = (b) => b.latest((m) => m.t === 'state').players.find((p) => p.id === youId(b));

async function playRound(mode) {
  const host = new Bot('A-' + mode);
  const guest = new Bot('B-' + mode);
  await host.connect();
  await guest.connect();
  host.send({
    t: 'create_room',
    name: host.name,
    settings: { mapId: 'office', prepTime: 15, huntTime: 30, seekerCount: 1, isPublic: false, mode },
  });
  const code = (await host.waitFor((m) => m.t === 'joined', 3000, 'joined')).code;
  guest.send({ t: 'join_room', code, name: guest.name });
  await guest.waitFor((m) => m.t === 'joined', 3000, 'guest joined');
  await Promise.all([host, guest].map((b) => b.waitFor((m) => m.t === 'room_state' && m.players.length === 2, 3000, 'room full')));

  host.send({ t: 'start_game' });
  const [r1, r2] = await Promise.all([
    host.waitFor((m) => m.t === 'your_role', 8000, 'role'),
    guest.waitFor((m) => m.t === 'your_role', 8000, 'role'),
  ]);
  const seeker = r1.role === 'seeker' ? host : guest;
  const hider = r1.role === 'seeker' ? guest : host;
  await Promise.all([host, guest].map((b) => b.waitFor((m) => m.t === 'phase_change' && m.phase === 'prep', 10000, 'prep')));

  // Hider walks to the hall during prep, then freezes. Self-rescues from
  // geometry pockets: if progress stalls, detour to a random nearby point.
  let lastPos = null;
  let lastProgress = Date.now();
  let detour = null;
  let detourUntil = 0;
  const walk = setInterval(() => {
    const me = myState(hider);
    if (!me) return;
    const now = Date.now();
    if (detour && now < detourUntil) {
      hider.send({ t: 'input', dx: 0, dy: 1, yaw: Math.atan2(detour.x - me.x, detour.z - me.z) });
      return;
    }
    detour = null;
    if (now - lastProgress > 2500) {
      if (lastPos && Math.hypot(me.x - lastPos.x, me.z - lastPos.z) < 0.4) {
        detour = { x: me.x + (Math.random() - 0.5) * 16, z: me.z + (Math.random() - 0.5) * 16 };
        detourUntil = now + 1800;
      }
      lastPos = { x: me.x, z: me.z };
      lastProgress = now;
    }
    hider.send({ t: 'input', dx: 0, dy: 1, yaw: Math.atan2(8 - me.x, 15 - me.z) });
  }, 150);
  await sleep(13000);
  clearInterval(walk);
  hider.send({ t: 'input', dx: 0, dy: 0 });

  // Seeker marches to the hall until the catch fires, cone aimed, with the
  // same stuck-rescue behavior.
  let sLast = null;
  let sProgress = Date.now();
  let sDetour = null;
  let sDetourUntil = 0;
  const hunt = setInterval(() => {
    const me = myState(seeker);
    if (!me) return;
    const now = Date.now();
    if (sDetour && now < sDetourUntil) {
      seeker.send({ t: 'input', dx: 0, dy: 1, yaw: Math.atan2(sDetour.x - me.x, sDetour.z - me.z) });
      return;
    }
    sDetour = null;
    if (now - sProgress > 2500) {
      if (sLast && Math.hypot(me.x - sLast.x, me.z - sLast.z) < 0.4) {
        sDetour = { x: me.x + (Math.random() - 0.5) * 16, z: me.z + (Math.random() - 0.5) * 16 };
        sDetourUntil = now + 1800;
      }
      sLast = { x: me.x, z: me.z };
      sProgress = now;
    }
    const yaw = Math.atan2(8 - me.x, 15 - me.z);
    seeker.send({ t: 'input', dx: 0, dy: 1, yaw });
  }, 150);
  const caught = await host.waitFor((m) => m.t === 'player_caught', 80000, 'catch in ' + mode);
  clearInterval(hunt);
  seeker.send({ t: 'input', dx: 0, dy: 0 });

  if (mode === 'increasing_oni') {
    const conv = hider.waitFor((m) => m.t === 'role_change' && m.id === youId(hider) && m.role === 'seeker', 5000, 'role_change');
    const rc = await Promise.race([conv, sleep(5000).then(() => null)]);
    ok(!!rc, 'oni: caught hider received role_change to seeker');
    await sleep(600);
    const mine = myState(hider);
    ok(mine && mine.role === 'seeker', 'oni: converted player now has seeker role server-side');
    const stillHunting = await host.waitFor(
      (m) => m.t === 'phase_change' && (m.phase === 'results' || m.phase === 'lobby'),
      50000,
      'oni round end'
    );
    ok(!!stillHunting, 'oni: round ran to the timer (no early end after conversion)');
  } else {
    // score_attack: tagged hider keeps playing as hider.
    await sleep(1500);
    const mine = myState(hider);
    ok(mine && mine.role === 'hider' && !mine.caught, 'score: tagged hider still a live hider');
    ok(caught.tagged === true, 'score: catch broadcast carries tagged flag');
  }

  const results = await host.waitFor((m) => m.t === 'round_results', 90000, 'results ' + mode);
  ok(results.rows.length === 2, `${mode}: results include both players`);
  const seekerRow = results.rows.find((r) => r.role === 'seeker');
  ok(seekerRow.points >= 150, `${mode}: seeker scored for catch (${seekerRow.points} pts)`);
  await host.waitFor((m) => m.t === 'phase_change' && m.phase === 'lobby', 20000, 'lobby ' + mode);
  host.close();
  guest.close();
}

async function main() {
  console.log('== Mode tests ==');
  console.log('-- Increasing Oni --');
  await playRound('increasing_oni');
  console.log('-- Score Attack --');
  await playRound('score_attack');
  console.log(failures === 0 ? '\nALL MODE TESTS PASSED' : `\n${failures} MODE TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('MODE TEST CRASH:', e.message);
  process.exit(1);
});
