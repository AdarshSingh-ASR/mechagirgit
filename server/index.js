'use strict';

/*
 * Chameleon Hide 3D — server-authoritative game server.
 *
 * The server owns: positions (XZ + yaw/pitch), painted colors (validated
 * against stage ground truth), the phase/timer state machine, role
 * assignment, and 3D detection (vision cone + occlusion raycasts +
 * color-distance + lighting zones). Clients are renderers + input layers.
 *
 * Shared physics (shared/physics.js) runs identically on server (authority)
 * and client (prediction) so they agree exactly.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { MAPS, getMap, LEGACY } = require('./maps3d');
const P = require('../shared/physics');

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------
const TICK_MS = 50; // 20 Hz
const MAX_PLAYERS = 10;
const MIN_START = 2;
const DISCONNECT_GRACE_MS = 20000;
const EMPTY_ROOM_TTL_MS = 45000;
const RESULTS_TIME = 10;
const ROLE_ASSIGN_TIME = 3;
const REGIONS = ['head', 'torso', 'armL', 'armR', 'legL', 'legR'];
const DEFAULT_PAINT = '#f5f5f5';
const SEEKER_COLOR = '#e63946';
const MAX_MSG_PER_SEC = 80;
const MAX_PAINT_PER_SEC = 8;
const MAX_ROOMS_PER_MIN = 6;
const MODES = ['normal', 'increasing_oni', 'score_attack'];

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const rooms = new Map();
let nextId = 1;
const uid = () => String(nextId++);

function randomCode() {
  // Ambiguity-safe alphabet (no 0/O, 1/I).
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = '';
    for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  } while (rooms.has(code));
  return code;
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (_) {}
  }
}

function broadcast(room, obj, filterFn) {
  for (const p of room.players.values()) {
    if (p.ws && p.ws.readyState === 1 && (!filterFn || filterFn(p))) send(p.ws, obj);
  }
}

// ---------------------------------------------------------------------------
// Settings / players / rooms
// ---------------------------------------------------------------------------
function defaultSettings() {
  return {
    mapId: 'manor',
    mode: 'normal',
    prepTime: 40,
    huntTime: 90,
    seekerCount: 1,
    isPublic: true,
    password: '',
  };
}

function sanitizeSettings(raw) {
  const s = defaultSettings();
  if (!raw || typeof raw !== 'object') return s;
  if (MAPS.some((m) => m.id === raw.mapId) || LEGACY[raw.mapId]) s.mapId = getMap(raw.mapId).id;
  if (MODES.includes(raw.mode)) s.mode = raw.mode;
  const prep = parseInt(raw.prepTime, 10);
  if (prep >= 15 && prep <= 120) s.prepTime = prep;
  const hunt = parseInt(raw.huntTime, 10);
  if (hunt >= 30 && hunt <= 300) s.huntTime = hunt;
  const sc = parseInt(raw.seekerCount, 10);
  if (sc >= 1 && sc <= 5) s.seekerCount = sc;
  s.isPublic = !!raw.isPublic;
  if (typeof raw.password === 'string') s.password = raw.password.slice(0, 24);
  return s;
}

function makePlayer(ws, name) {
  return {
    id: uid(),
    name: String(name || 'Player').slice(0, 16) || 'Player',
    ws,
    token: uid() + uid(),
    x: 2, z: 2, y: 0,
    yaw: 0,
    pitch: 0,
    moving: false,
    locked: false,
    stick: null, // { id, nx, nz }
    input: { dx: 0, dy: 0 },
    paint: null,
    reference: null, // captured surface color at lock time
    tensionSeen: 0,
    ready: false,
    role: null,
    caught: false,
    caughtBy: null,
    revealed: false,
    eliminated: false,
    suspicion: 0,
    riskTime: 0,
    roundCatches: 0,
    bankRisk: 0,
    disconnectedAt: null,
    score: { points: 0, catches: 0, survived: 0, rounds: 0 },
  };
}

function createRoom(ws, name, rawSettings) {
  const code = randomCode();
  const room = {
    code,
    name: String(name || 'Host').slice(0, 16),
    hostId: null,
    settings: sanitizeSettings(rawSettings),
    phase: 'lobby',
    phaseEndsAt: 0,
    phaseDuration: 0,
    round: 0,
    players: new Map(),
    order: [],
    emptyAt: null,
  };
  rooms.set(code, room);
  const host = makePlayer(ws, name);
  const map = getMap(room.settings.mapId);
  const spawn = P.findSpawns(map, 1)[0];
  host.x = spawn.x;
  host.z = spawn.z;
  room.players.set(host.id, host);
  room.order.push(host.id);
  room.hostId = host.id;
  return { room, player: host };
}

function connectedCount(room) {
  let n = 0;
  for (const p of room.players.values()) if (p.ws) n++;
  return n;
}

function aliveHiders(room) {
  const out = [];
  for (const p of room.players.values()) {
    if (p.role === 'hider' && !p.caught && !p.eliminated) out.push(p);
  }
  return out;
}

function roomPlayersInOrder(room) {
  return room.order.map((id) => room.players.get(id)).filter(Boolean);
}

function destroyRoom(room) {
  clearInterval(room.tickTimer);
  rooms.delete(room.code);
}

function removePlayer(room, player, reason) {
  room.players.delete(player.id);
  room.order = room.order.filter((id) => id !== player.id);
  if (room.hostId === player.id) {
    const next = roomPlayersInOrder(room).find((p) => p.ws);
    room.hostId = next ? next.id : null;
    broadcast(room, { t: 'host_changed', hostId: room.hostId });
  }
  broadcast(room, { t: 'player_left', id: player.id, reason });
  broadcastRoomState(room);
  if (room.players.size === 0) room.emptyAt = Date.now();
}

function promoteHostIfNeeded(room) {
  if (room.hostId && room.players.has(room.hostId)) return;
  const next = roomPlayersInOrder(room).find((p) => p.ws);
  room.hostId = next ? next.id : null;
  if (room.hostId) broadcast(room, { t: 'host_changed', hostId: room.hostId });
}

// ---------------------------------------------------------------------------
// Phase state machine
// ---------------------------------------------------------------------------
function setPhase(room, phase, duration) {
  room.phase = phase;
  room.phaseDuration = duration;
  room.phaseEndsAt = Date.now() + duration * 1000;
  console.log(`[room ${room.code}] phase -> ${phase} (${duration}s) round=${room.round} players=${room.players.size}`);
  broadcast(room, { t: 'phase_change', phase, duration, remaining: duration });
}

function startRound(room) {
  room.round++;
  const map = getMap(room.settings.mapId);
  const players = roomPlayersInOrder(room).filter((p) => p.ws);

  for (const p of room.players.values()) {
    p.paint = {};
    for (const r of REGIONS) p.paint[r] = DEFAULT_PAINT;
    p.caught = false;
    p.caughtBy = null;
    p.revealed = false;
    p.eliminated = false;
    p.suspicion = 0;
    p.riskTime = 0;
    p.roundCatches = 0;
    p.bankRisk = 0;
    p.locked = false;
    p.stick = null;
    p.input = { dx: 0, dy: 0 };
    p.moving = false;
    p.reference = null;
    p.tensionSeen = 0;
    p.pitch = 0;
  }

  // Random, private role assignment.
  const shuffled = players.slice();
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const seekerCount = Math.max(1, Math.min(room.settings.seekerCount, Math.floor((players.length - 1) / 2) || 1));
  const seekers = new Set(shuffled.slice(0, seekerCount).map((p) => p.id));
  for (const p of players) {
    p.role = seekers.has(p.id) ? 'seeker' : 'hider';
    p.score.rounds++;
  }

  // Seekers spawn in one corner; hiders spread out.
  const seekerSpawn = { x: map.w - 1.5, z: map.d - 1.5 };
  if (P.circleHitsWorld(map, seekerSpawn.x, seekerSpawn.z, P.CONST.PLAYER_R + 0.1)) {
    const s = P.findSpawns(map, 1)[0];
    seekerSpawn.x = s.x;
    seekerSpawn.z = s.z;
  }
  const hiderSpawns = P.findSpawns(map, players.length - seekers.size);
  let hi = 0;
  for (const p of players) {
    if (p.role === 'seeker') {
      p.x = seekerSpawn.x;
      p.z = seekerSpawn.z;
      p.yaw = Math.PI; // look toward map center
    } else {
      const sp = hiderSpawns[hi++] || { x: map.w / 2, z: map.d / 2 };
      p.x = sp.x;
      p.z = sp.z;
      p.yaw = Math.random() * Math.PI * 2;
    }
  }

  setPhase(room, 'role_assign', ROLE_ASSIGN_TIME);
  for (const p of players) send(p.ws, { t: 'your_role', role: p.role, round: room.round, mode: room.settings.mode });
  broadcastRoomState(room);
}

function endRound(room) {
  const rows = [];
  for (const p of room.players.values()) {
    if (!p.role) continue;
    let pts = 0;
    let detail = '';
    if (p.role === 'hider') {
      const survived = !p.caught && !p.eliminated;
      pts = Math.round(p.riskTime * 12) + (survived && room.settings.mode !== 'score_attack' ? 100 : 0);
      detail = survived
        ? `Survived! +${Math.round(p.riskTime * 12)} risk pts${room.settings.mode !== 'score_attack' ? ' +100' : ''}`
        : p.eliminated
          ? 'Disconnected'
          : `Spotted by ${p.caughtBy ? p.caughtBy.name : '?'} · ${Math.round(p.riskTime * 12)} risk pts`;
      if (survived) p.score.survived++;
    } else {
      pts = p.roundCatches * 150 + (p.bankRisk || 0);
      detail = `${p.roundCatches} catch${p.roundCatches === 1 ? '' : 'es'}` + (p.bankRisk ? ` · +${p.bankRisk} banked risk` : '');
      p.score.catches += p.roundCatches;
    }
    p.score.points += pts;
    rows.push({ id: p.id, name: p.name, role: p.role, points: pts, detail, total: p.score.points });
  }
  rows.sort((a, b) => b.points - a.points);
  setPhase(room, 'results', RESULTS_TIME);
  broadcast(room, { t: 'round_results', round: room.round, rows });
}

function tickRoom(room, now, dt) {
  if (room.players.size === 0 || (connectedCount(room) === 0 && room.emptyAt && now - room.emptyAt > EMPTY_ROOM_TTL_MS)) {
    destroyRoom(room);
    return;
  }

  for (const p of room.players.values()) {
    if (p.disconnectedAt && now - p.disconnectedAt > DISCONNECT_GRACE_MS && !p.eliminated) {
      if (room.phase === 'prep' || room.phase === 'hunt') {
        p.eliminated = true;
        p.ws = null;
        broadcast(room, { t: 'player_out', id: p.id, reason: 'disconnect' });
      } else {
        removePlayer(room, p, 'disconnect');
      }
    }
  }
  promoteHostIfNeeded(room);

  const map = getMap(room.settings.mapId);


  if (room.phase !== 'lobby' && now >= room.phaseEndsAt) {
    if (room.phase === 'role_assign') setPhase(room, 'prep', room.settings.prepTime);
    else if (room.phase === 'prep') setPhase(room, 'hunt', room.settings.huntTime);
    else if (room.phase === 'hunt') endRound(room);
    else if (room.phase === 'results') {
      room.phase = 'lobby';
      room.phaseEndsAt = 0;
      for (const p of room.players.values()) p.ready = false;
      broadcast(room, { t: 'phase_change', phase: 'lobby', duration: 0, remaining: 0 });
      broadcastRoomState(room);
    }
  }

  if (room.phase === 'lobby' || room.phase === 'prep' || room.phase === 'hunt') {
    for (const p of room.players.values()) {
      if (!p.ws || p.eliminated || p.caught) continue;
      if (room.phase === 'prep' && p.role === 'seeker') continue; // eyes closed
      const canMove =
        room.phase !== 'hunt' || p.role === 'seeker' || (p.role === 'hider' && !p.locked);
      if (!canMove) continue;
      P.stepPlayer(map, p, dt);
    }
  }

  if (room.phase === 'hunt') {
    runDetection(room, map, dt);
    if (
      room.settings.mode !== 'increasing_oni' &&
      aliveHiders(room).length === 0 &&
      room.phase === 'hunt'
    ) {
      endRound(room);
    }
  }

  const remaining = room.phase === 'lobby' ? 0 : Math.max(0, (room.phaseEndsAt - now) / 1000);
  for (const p of room.players.values()) {
    if (!p.ws) continue;
    const envelope = {
      t: 'state',
      remaining,
      phase: room.phase,
      players: snapshotFor(room, p),
    };
    if (p.role === 'seeker') envelope.tension = Math.round(p.tensionSeen * 10) / 10;
    send(p.ws, envelope);
  }
}

// ---------------------------------------------------------------------------
// 3D detection: cone + occlusion + color distance + lighting zones
// ---------------------------------------------------------------------------
function coneDir(p) {
  const cp = Math.cos(p.pitch);
  return {
    x: cp * Math.sin(p.yaw),
    y: Math.sin(p.pitch),
    z: cp * Math.cos(p.yaw),
  };
}

function runDetection(room, map, dt) {
  const seekers = [];
  const hiders = [];
  for (const p of room.players.values()) {
    p.tensionSeen = 0;
    if (p.eliminated) continue;
    if (p.role === 'seeker') seekers.push(p);
    else if (p.role === 'hider' && !p.caught) hiders.push(p);
  }
  if (!seekers.length || !hiders.length) return;

  for (const h of hiders) {
    // Reference: stored at lock time; dynamic for unlocked hiders.
    const refHex = h.locked && h.reference ? h.reference : P.referenceColorAt(map, h);
    const refRgb = hexToRgb(refHex);
    const body = avgPaintColor(h);

    let visible = false;
    let seenBy = null;
    let bestTension = 0;
    for (const s of seekers) {
      const eye = { x: s.x, y: P.CONST.EYE_H, z: s.z };
      const dir = coneDir(s);
      const samples = [P.CONST.FEET_H, P.CONST.CHEST_H, P.CONST.HEAD_H];
      let seenThisSeeker = false;
      for (const sy of samples) {
        const vx = h.x - eye.x;
        const vy = sy - eye.y;
        const vz = h.z - eye.z;
        const dist = Math.sqrt(vx * vx + vy * vy + vz * vz);
        if (dist > P.CONST.VISION_RANGE || dist < 0.1) continue;
        const dot = (vx * dir.x + vy * dir.y + vz * dir.z) / dist;
        const ang = Math.acos(Math.max(-1, Math.min(1, dot)));
        if (ang > P.CONST.VISION_HALF_ANGLE) continue;
        if (!P.hasLineOfSight(map, eye.x, eye.y, eye.z, h.x, sy, h.z)) continue;
        seenThisSeeker = true;
        break;
      }
      if (seenThisSeeker) {
        visible = true;
        seenBy = s;
        if (h.suspicion > bestTension) bestTension = h.suspicion;
      }
    }

    if (visible) {
      h.riskTime += dt;
      const mismatch =
        Math.hypot(body[0] - refRgb[0], body[1] - refRgb[1], body[2] - refRgb[2]) / 441.67;
      let nearest = P.CONST.VISION_RANGE;
      for (const s of seekers) {
        const d = Math.hypot(h.x - s.x, h.z - s.z);
        if (d < nearest) nearest = d;
      }
      const prox = 1 - nearest / P.CONST.VISION_RANGE;
      const lightFactor = 0.45 + 0.75 * P.lightIntensityAt(map, h.x, h.z);
      const rate =
        (0.12 + 1.1 * mismatch) * (0.55 + 0.9 * prox) * (h.moving ? 3.2 : 1) * lightFactor;
      h.suspicion = Math.min(P.CONST.CATCH_SUS, h.suspicion + rate * dt);
      if (seenBy) seenBy.tensionSeen = Math.max(seenBy.tensionSeen, bestTension, h.suspicion);

      if (h.suspicion >= P.CONST.CATCH_SUS) {
        let catcher = seenBy || seekers[0];
        let bestD = Infinity;
        for (const s of seekers) {
          const d = Math.hypot(h.x - s.x, h.z - s.z);
          if (d < bestD) {
            bestD = d;
            catcher = s;
          }
        }
        h.caughtBy = catcher;
        h.revealed = true;
        catcher.roundCatches++;
        broadcast(room, {
          t: 'player_caught',
          hiderId: h.id,
          hiderName: h.name,
          seekerId: catcher.id,
          seekerName: catcher.name,
          tagged: room.settings.mode === 'score_attack',
        });
        if (room.settings.mode === 'score_attack') {
          h.suspicion = 0;
          const away = P.findSpawns(map, 1)[0];
          h.x = away.x;
          h.z = away.z;
          h.stick = null;
        } else {
          h.caught = true;
          h.suspicion = P.CONST.CATCH_SUS;
          if (room.settings.mode === 'increasing_oni') {
            h.caught = false;
            h.locked = false;
            h.stick = null;
            h.input = { dx: 0, dy: 0 };
            h.moving = false;
            h.bankRisk += Math.round(h.riskTime * 12);
            h.riskTime = 0;
            h.role = 'seeker';
            broadcast(room, { t: 'role_change', id: h.id, role: 'seeker' });
          }
        }
      }
    } else {
      h.suspicion = Math.max(0, h.suspicion - P.CONST.SUS_DECAY * dt);
    }
  }
}

// ---------------------------------------------------------------------------
// Colors
// ---------------------------------------------------------------------------
const _rgbCache = new Map();
function hexToRgb(hex) {
  let rgb = _rgbCache.get(hex);
  if (!rgb) {
    const n = parseInt(hex.slice(1), 16);
    rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    _rgbCache.set(hex, rgb);
  }
  return rgb;
}

function avgPaintColor(p) {
  let r = 0, g = 0, b = 0;
  for (const region of REGIONS) {
    const rgb = hexToRgb((p.paint && p.paint[region]) || DEFAULT_PAINT);
    r += rgb[0];
    g += rgb[1];
    b += rgb[2];
  }
  return [r / REGIONS.length, g / REGIONS.length, b / REGIONS.length];
}

// ---------------------------------------------------------------------------
// Per-connection snapshot filtering (anti-cheat info asymmetry)
// ---------------------------------------------------------------------------
function snapshotFor(room, viewer) {
  const hunt = room.phase === 'hunt';
  const viewerIsSeeker = viewer.role === 'seeker';
  const viewerIsSpectator =
    viewer.eliminated || viewer.caught || !viewer.ws || room.phase === 'results';

  const out = [];
  for (const p of roomPlayersInOrder(room)) {
    const isSelf = p.id === viewer.id;
    let include = true;
    let includePaint = true;
    let includeRole = isSelf;
    let includePitch = isSelf;

    if (hunt) {
      if (viewerIsSeeker && !isSelf) {
        if (p.role === 'hider' && !p.revealed) include = false;
        else if (p.role === 'hider') includeRole = false;
      } else if (!viewerIsSeeker && !viewerIsSpectator && !isSelf) {
        if (p.role === 'hider') include = false;
      }
      if (p.role === 'hider' && !p.revealed && !isSelf && !viewerIsSpectator) {
        includePaint = false;
      }
    } else if (room.phase === 'prep') {
      if (!isSelf) includeRole = false;
    } else if (room.phase === 'role_assign') {
      if (!isSelf) include = false;
    } else if (room.phase === 'results') {
      includeRole = true;
    } else if (room.phase === 'lobby') {
      includeRole = false;
    }

    if (!include) continue;
    out.push({
      id: p.id,
      name: p.name,
      host: p.id === room.hostId,
      x: Math.round(p.x * 100) / 100,
      z: Math.round(p.z * 100) / 100,
      yaw: Math.round(p.yaw * 1000) / 1000,
      pitch: includePitch ? Math.round(p.pitch * 1000) / 1000 : undefined,
      moving: p.moving,
      locked: p.locked,
      stuck: !!p.stick,
      caught: p.caught,
      eliminated: p.eliminated,
      connected: !!p.ws,
      role: includeRole ? p.role : undefined,
      color: p.role === 'seeker' ? SEEKER_COLOR : undefined,
      paint: includePaint ? p.paint : undefined,
    });
  }
  return out;
}

function broadcastRoomState(room) {
  const players = roomPlayersInOrder(room).map((p) => ({
    id: p.id,
    name: p.name,
    host: p.id === room.hostId,
    connected: !!p.ws,
    ready: p.ready,
    score: p.score,
  }));
  for (const p of room.players.values()) {
    if (p.ws) {
      send(p.ws, {
        t: 'room_state',
        code: room.code,
        hostId: room.hostId,
        youId: p.id,
        phase: room.phase,
        round: room.round,
        settings: room.settings,
        mapName: getMap(room.settings.mapId).name,
        players,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Message handlers
// ---------------------------------------------------------------------------
function handleCreateRoom(ws, msg, rate) {
  if (roomFor(ws)) return;
  rate.createWindowStart = rate.createWindowStart || 0;
  rate.createCount = rate.createCount || 0;
  const now = Date.now();
  if (now - rate.createWindowStart > 60000) {
    rate.createWindowStart = now;
    rate.createCount = 0;
  }
  rate.createCount++;
  if (rate.createCount > MAX_ROOMS_PER_MIN) {
    return send(ws, { t: 'error', msg: 'Slow down — too many rooms created' });
  }
  const { room, player } = createRoom(ws, msg.name, msg.settings);
  room.emptyAt = null;
  ws.roomCode = room.code;
  ws.playerId = player.id;
  send(ws, {
    t: 'joined',
    code: room.code,
    youId: player.id,
    token: player.token,
    map: getMap(room.settings.mapId),
    settings: room.settings,
  });
  broadcastRoomState(room);
}

function roomFor(ws) {
  return ws.roomCode ? rooms.get(ws.roomCode) : null;
}

function handleJoinRoom(ws, msg) {
  const room = rooms.get(String(msg.code || '').toUpperCase());
  if (!room) return send(ws, { t: 'error', msg: 'Room not found' });
  if (room.settings.password && room.settings.password !== String(msg.password || '')) {
    return send(ws, { t: 'error', msg: 'Wrong password' });
  }

  if (msg.token) {
    for (const p of room.players.values()) {
      if (p.token === msg.token) {
        if (p.ws && p.ws.readyState === 1) {
          // A valid token proves identity: evict the stale half-open socket
          // so a reconnecting client can always reclaim its seat.
          try {
            p.ws.close();
          } catch (_) {}
        }
        p.ws = ws;
        p.disconnectedAt = null;
        ws.roomCode = room.code;
        ws.playerId = p.id;
        send(ws, {
          t: 'joined',
          code: room.code,
          youId: p.id,
          token: p.token,
          reconnected: true,
          map: getMap(room.settings.mapId),
          settings: room.settings,
        });
        broadcastRoomState(room);
        broadcast(room, { t: 'player_rejoined', id: p.id, name: p.name });
        return;
      }
    }
  }

  if (connectedCount(room) >= MAX_PLAYERS) return send(ws, { t: 'error', msg: 'Room is full' });
  const active = room.phase === 'role_assign' || room.phase === 'prep' || room.phase === 'hunt';
  if (active) return send(ws, { t: 'error', msg: 'Round in progress — try again when it ends' });

  room.emptyAt = null;
  const player = makePlayer(ws, msg.name);
  const map = getMap(room.settings.mapId);
  const spawn = P.findSpawns(map, 1)[0];
  player.x = spawn.x;
  player.z = spawn.z;
  room.players.set(player.id, player);
  room.order.push(player.id);
  ws.roomCode = room.code;
  ws.playerId = player.id;
  send(ws, {
    t: 'joined',
    code: room.code,
    youId: player.id,
    token: player.token,
    map,
    settings: room.settings,
  });
  broadcast(room, { t: 'player_joined', id: player.id, name: player.name });
  broadcastRoomState(room);
}

function handleListRooms(ws) {
  const list = [];
  for (const room of rooms.values()) {
    if (!room.settings.isPublic) continue;
    if (!(room.phase === 'lobby' || room.phase === 'results')) continue;
    list.push({
      code: room.code,
      name: room.name,
      players: connectedCount(room),
      capacity: MAX_PLAYERS,
      map: getMap(room.settings.mapId).name,
      mode: room.settings.mode,
      hasPassword: !!room.settings.password,
      phase: room.phase,
    });
  }
  send(ws, { t: 'rooms_list', rooms: list });
}

function handleStart(ws, room, player) {
  if (player.id !== room.hostId) return send(ws, { t: 'error', msg: 'Only the host can start' });
  if (room.phase !== 'lobby') return send(ws, { t: 'error', msg: 'Round already running' });
  const n = connectedCount(room);
  if (n < MIN_START) return send(ws, { t: 'error', msg: `Need at least ${MIN_START} players` });
  startRound(room);
}

function handleReady(room, player, msg) {
  if (room.phase !== 'lobby') return;
  player.ready = !!msg.v;
  broadcastRoomState(room);
}

function handleSettings(ws, room, player, raw) {
  if (player.id !== room.hostId) return send(ws, { t: 'error', msg: 'Only the host can change settings' });
  if (room.phase !== 'lobby') return send(ws, { t: 'error', msg: 'Settings locked during a round' });
  room.settings = sanitizeSettings({ ...room.settings, ...raw });
  broadcast(room, { t: 'map_changed', map: getMap(room.settings.mapId) });
  broadcastRoomState(room);
}

function handleKick(ws, room, player, targetId) {
  if (player.id !== room.hostId) return send(ws, { t: 'error', msg: 'Only the host can kick' });
  const target = room.players.get(targetId);
  if (!target || target.id === player.id) return;
  send(target.ws, { t: 'kicked' });
  if (target.ws) {
    try {
      target.ws.close();
    } catch (_) {}
    target.ws = null;
  }
  removePlayer(room, target, 'kicked');
}

function handleInput(room, player, msg) {
  if (room.phase !== 'lobby' && room.phase !== 'prep' && room.phase !== 'hunt') return;
  player.input.dx = Math.max(-1, Math.min(1, Number(msg.dx) || 0));
  player.input.dy = Math.max(-1, Math.min(1, Number(msg.dy) || 0));
  if (Number.isFinite(msg.yaw)) player.yaw = Number(msg.yaw) % (Math.PI * 2);
  if (Number.isFinite(msg.pitch)) player.pitch = Math.max(-1.2, Math.min(1.2, Number(msg.pitch)));
}

function handleStick(room, player, msg, map) {
  if (msg.on) {
    if (player.locked) return;
    const hit = P.findStickSurface(map, player.x, player.z, player.yaw);
    if (hit) {
      player.stick = { id: hit.id, nx: hit.nx, nz: hit.nz };
      // hit.px/pz lies on the capsule-radius-expanded AABB, i.e. exactly the
      // flush center position � snap there and align back to the wall.
      player.x = hit.px;
      player.z = hit.pz;
      player.yaw = Math.atan2(hit.nx, hit.nz);
    }
    // No wall in range: no-op (client shows a "denied" cue).
  } else {
    player.stick = null;
  }
}

function handlePaint(room, player, msg, map) {
  if (room.phase !== 'prep') return send(player.ws, { t: 'error', msg: 'Painting is only allowed during Prep' });
  if (player.role !== 'hider') return send(player.ws, { t: 'error', msg: 'Only hiders can paint' });
  if (!REGIONS.includes(msg.region)) return send(player.ws, { t: 'error', msg: 'Unknown body region' });
  const x = Number(msg.x);
  const z = Number(msg.z);
  if (!Number.isFinite(x) || !Number.isFinite(z)) return;
  if (x < 0 || z < 0 || x > map.w || z > map.d) {
    return send(player.ws, { t: 'error', msg: 'Sample point out of bounds' });
  }
  const d = Math.hypot(x - player.x, z - player.z);
  if (d > P.CONST.SAMPLE_R + 0.6) return send(player.ws, { t: 'error', msg: 'Too far to sample' });
  // The server computes the color itself from its ground truth — the client
  // never names an arbitrary color.
  let color;
  if (msg.surfaceId) {
    const surf = map.surfaces.find((s) => s.id === msg.surfaceId);
    if (!surf || surf.color === undefined) return send(player.ws, { t: 'error', msg: 'Invalid surface' });
    color = surf.color;
  } else {
    color = P.floorColorAt(map, x, z);
  }
  player.paint[msg.region] = color;
  broadcast(room, { t: 'paint_broadcast', playerId: player.id, region: msg.region, color });
}

function handleLockPose(room, player, msg, map) {
  if (player.role !== 'hider') return;
  if (room.phase !== 'prep' && room.phase !== 'hunt') return;
  player.locked = !!msg.locked;
  if (player.locked) {
    player.stick = null;
    player.moving = false;
    // Capture the reference surface color for the whole Hunt phase.
    player.reference = P.referenceColorAt(map, player);
  } else {
    player.reference = null;
  }
}

function handleMessage(ws, raw) {
  let msg;
  try {
    msg = JSON.parse(raw.toString());
  } catch (_) {
    return;
  }
  if (!msg || typeof msg.t !== 'string' || raw.length > 2048) return;

  const now = Date.now();
  const room = roomFor(ws);
  const player = room && ws.playerId ? room.players.get(ws.playerId) : null;

  if (!ws.rate) ws.rate = { windowStart: now, count: 0, paintCount: 0 };
  if (now - ws.rate.windowStart >= 1000) {
    ws.rate.windowStart = now;
    ws.rate.count = 0;
    ws.rate.paintCount = 0;
  }
  ws.rate.count++;
  if (ws.rate.count > MAX_MSG_PER_SEC) return;

  switch (msg.t) {
    case 'create_room':
      return handleCreateRoom(ws, msg, ws.rate);
    case 'join_room':
      if (room) return;
      return handleJoinRoom(ws, msg);
    case 'list_rooms':
      return handleListRooms(ws);
    case 'leave_room':
      if (room && player) {
        ws.roomCode = null;
        ws.playerId = null;
        removePlayer(room, player, 'left');
      }
      return;
    case 'set_settings':
      if (room && player) return handleSettings(ws, room, player, msg.settings);
      return;
    case 'start_game':
      if (room && player) return handleStart(ws, room, player);
      return;
    case 'end_results':
      if (room && player && player.id === room.hostId && room.phase === 'results') {
        room.phaseEndsAt = Date.now();
      }
      return;
    case 'ready':
      if (room && player) return handleReady(room, player, msg);
      return;
    case 'kick':
      if (room && player) return handleKick(ws, room, player, msg.playerId);
      return;
    case 'input':
      if (room && player) {
        ws.rate.count++;
        return handleInput(room, player, msg);
      }
      return;
    case 'stick':
      if (room && player) return handleStick(room, player, msg, getMap(room.settings.mapId));
      return;
    case 'paint':
      if (room && player) {
        ws.rate.paintCount++;
        if (ws.rate.paintCount > MAX_PAINT_PER_SEC) return;
        return handlePaint(room, player, msg, getMap(room.settings.mapId));
      }
      return;
    case 'lock_pose':
      if (room && player) return handleLockPose(room, player, msg, getMap(room.settings.mapId));
      return;
    default:
      return;
  }
}

// ---------------------------------------------------------------------------
// HTTP: static files + vendored three.js + shared physics
// ---------------------------------------------------------------------------
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const THREE_BUILD = path.join(__dirname, '..', 'node_modules', 'three', 'build');
const SHARED_DIR = path.join(__dirname, '..', 'shared');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  let baseDir = PUBLIC_DIR;
  if (urlPath.startsWith('/vendor/')) {
    baseDir = THREE_BUILD;
    urlPath = urlPath.slice('/vendor/'.length) || '/three.module.js';
  } else if (urlPath.startsWith('/shared/')) {
    baseDir = SHARED_DIR;
    urlPath = urlPath.slice('/shared/'.length);
  } else if (urlPath === '/') {
    urlPath = '/index.html';
  }
  const filePath = path.normalize(path.join(baseDir, urlPath));
  if (!filePath.startsWith(baseDir)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    try {
      handleMessage(ws, raw);
    } catch (err) {
      console.error('message error:', err);
    }
  });
  ws.on('close', () => {
    const room = roomFor(ws);
    const player = room && ws.playerId ? room.players.get(ws.playerId) : null;
    if (room && player && player.ws === ws) {
      player.ws = null;
      player.disconnectedAt = Date.now();
      player.input = { dx: 0, dy: 0 };
      player.moving = false;
      broadcast(room, { t: 'player_disconnected', id: player.id, name: player.name });
      broadcastRoomState(room);
      if (connectedCount(room) === 0) room.emptyAt = Date.now();
    }
  });
  ws.on('error', () => {});
});

// The tick interval targets 20 Hz, but under CPU load ticks fire late.
// Game time always advances by REAL elapsed time (capped) so phase timers
// and movement stay true to the wall clock no matter the tick rate.
let lastTickAt = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.max(0, Math.min(0.25, (now - lastTickAt) / 1000));
  lastTickAt = now;
  for (const room of [...rooms.values()]) {
    try {
      tickRoom(room, now, dt);
    } catch (err) {
      console.error('tick error:', err);
    }
  }
}, TICK_MS);

const BASE_PORT = Number.parseInt(process.env.PORT, 10) || 3000;
let portTries = 0;
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE' && portTries < 10) {
    portTries++;
    console.log(`Port ${BASE_PORT + portTries - 1} is busy, trying ${BASE_PORT + portTries}…`);
    server.listen(BASE_PORT + portTries);
  } else {
    throw err;
  }
});
server.listen(BASE_PORT, () => {
  console.log(`Chameleon Hide 3D server running at http://localhost:${server.address().port}`);
});
