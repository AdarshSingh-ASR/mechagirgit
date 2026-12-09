'use strict';

/* Detection probe: 2 bots play a round; the probe mirrors the server's
 * detection geometry locally each second during hunt and reports which
 * check (range / angle / LOS) blocks visibility. */

const WebSocket = require('ws');
const P = require('../shared/physics');
const { getMap } = require('../server/maps3d');

const URL = process.env.TEST_URL || 'ws://localhost:3777';
const map = getMap('manor');

function bot(name) {
  const msgs = [];
  const ws = new WebSocket(URL);
  ws.on('message', (raw) => msgs.push(JSON.parse(raw.toString())));
  return { name, ws, msgs, send: (o) => ws.send(JSON.stringify(o)) };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const latest = (msgs, pred) => { for (let i = msgs.length - 1; i >= 0; i--) if (pred(msgs[i])) return msgs[i]; };

(async () => {
  const host = bot('ProbeSeeker');
  await new Promise((res, rej) => { host.ws.on('open', res); host.ws.on('error', rej); });
  host.send({
    t: 'create_room', name: 'ProbeSeeker',
    settings: { mapId: 'manor', prepTime: 15, huntTime: 30, seekerCount: 1, isPublic: false, mode: 'increasing_oni' },
  });
  await sleep(400);
  const code = latest(host.msgs, (m) => m.t === 'joined').code;
  const g = bot('ProbeHider');
  await new Promise((res) => g.ws.on('open', res));
  g.send({ t: 'join_room', code, name: 'ProbeHider' });
  await sleep(500);
  host.send({ t: 'start_game' });
  await sleep(3500); // role assign

  const myId = (b) => latest(b.msgs, (m) => m.t === 'room_state').youId;
  const hostId = myId(host);
  const guestId = myId(g);
  let hostIsSeeker = null;
  const roleMsg = latest(host.msgs, (m) => m.t === 'your_role');
  hostIsSeeker = roleMsg.role === 'seeker';
  const seeker = hostIsSeeker ? host : g;
  const hider = hostIsSeeker ? g : host;
  const seekId = hostIsSeeker ? hostId : guestId;
  const hideId = hostIsSeeker ? guestId : hostId;
  console.log('seeker is:', seeker.name);

  // Prep: hider walks to center and stops.
  const march = setInterval(() => {
    const st = latest(hider.msgs, (m) => m.t === 'state');
    const me = st && st.players.find((p) => p.id === hideId);
    if (me) hider.send({ t: 'input', dx: 0, dy: 1, yaw: Math.atan2(8 - me.x, 15 - me.z) });
  }, 150);
  await sleep(13000);
  clearInterval(march);
  hider.send({ t: 'input', dx: 0, dy: 0 });

  // Hunt: seeker marches + aims.
  const hunt = setInterval(() => {
    const st = latest(seeker.msgs, (m) => m.t === 'state');
    const me = st && st.players.find((p) => p.id === seekId);
    if (me) {
      const yaw = Math.atan2(8 - me.x, 15 - me.z);
      seeker.send({ t: 'input', dx: 0, dy: 1, yaw });
    }
  }, 150);

  await new Promise((res) => {
    const wait = setInterval(() => {
      if (latest(seeker.msgs, (m) => m.t === 'phase_change' && m.phase === 'hunt')) {
        clearInterval(wait);
        res();
      }
    }, 100);
  });
  console.log('HUNT started. Diagnosing every second:');
  const dirFor = (p) => {
    const cp = Math.cos(p.pitch || 0);
    return { x: cp * Math.sin(p.yaw), y: Math.sin(p.pitch || 0), z: cp * Math.cos(p.yaw) };
  };
  for (let i = 0; i < 35; i++) {
    const st = latest(seeker.msgs, (m) => m.t === 'state' && m.phase === 'hunt');
    const sp = st && st.players.find((p) => p.id === seekId);
    // The hider's position is only visible to the hider's own client.
    const hst = latest(hider.msgs, (m) => m.t === 'state' && m.phase === 'hunt');
    const hp = hst && hst.players.find((p) => p.id === hideId);
    if (sp && hp) {
      const eye = { x: sp.x, y: 1.55, z: sp.z };
      const dir = dirFor(sp);
      const dist = Math.hypot(hp.x - sp.x, hp.z - sp.z);
      const vx = hp.x - eye.x, vy = 1.05 - eye.y, vz = hp.z - eye.z;
      const vlen = Math.sqrt(vx * vx + vy * vy + vz * vz);
      const dot = (vx * dir.x + vy * dir.y + vz * dir.z) / (vlen || 1);
      const angDeg = (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI;
      const los = P.hasLineOfSight(map, eye.x, eye.y, eye.z, hp.x, 1.05, hp.z);
      console.log(
        `t=${i}s seeker=(${sp.x.toFixed(1)},${sp.z.toFixed(1)}) yaw=${((sp.yaw * 180) / Math.PI).toFixed(0)}°  hider=(${hp.x.toFixed(1)},${hp.z.toFixed(1)})  dist=${dist.toFixed(1)}m  angle=${angDeg.toFixed(0)}°  LOS=${los}`
      );
    } else {
      console.log(`t=${i}s snapshot missing (hider filtered or phase issue)`);
    }
    if (latest(seeker.msgs, (m) => m.t === 'player_caught')) {
      console.log('CAUGHT fired ✔');
      break;
    }
    await sleep(1000);
  }
  process.exit(0);
})().catch((e) => { console.error('probe crash:', e); process.exit(1); });
