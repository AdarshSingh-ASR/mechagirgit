'use strict';

/*
 * Chameleon Hide 3D client — Three.js renderer + input layer.
 * The server remains the single source of truth; this client predicts own
 * movement with the SAME shared physics module and reconciles to snapshots.
 */

import * as THREE from '/vendor/three.module.js';
import { buildScene, createCharacter, makeConeMesh, sampleHitColor } from '/world.js';

const P = window.CHPhysics;
const C = P.CONST;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const S = {
  ws: null,
  screen: 'menu',
  youId: null,
  token: null,
  name: localStorage.getItem('ch_name') || '',
  code: null,
  hostId: null,
  phase: 'lobby',
  remaining: 0,
  role: null,
  mode: 'normal',
  map: null,
  players: [],
  render: new Map(), // id -> {x, z, yaw}
  chars: new Map(), // id -> character
  cones: new Map(), // id -> cone group
  local: null, // {x, z, yaw, pitch, locked, stick, input}
  camYaw: 0,
  camPitch: 0.45,
  keys: {},
  stickSent: false,
  panelOpen: false,
  selectedRegion: 'torso',
  lockConfirm: 0,
  palette: [], // recent samples {color, x, z, surfaceId}
  tension: 0,
  caught: false,
  eliminated: false,
  results: null,
  reconnectTries: 0,
  reconnectDeadline: 0,
  // three.js
  renderer: null,
  scene: null,
  camera: null,
  mapGroup: null,
  playersGroup: null,
  ownSpotlight: null,
};

const $ = (id) => document.getElementById(id);
const canvas = $('stage');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
let toastTimer = null;
function toast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

function show(screen) {
  S.screen = screen;
  for (const s of ['menu', 'lobby', 'game']) {
    $(`screen-${s}`).classList.toggle('hidden', s !== screen);
  }
  document.body.classList.toggle('theme-hider', screen === 'game' && S.role === 'hider');
  document.body.classList.toggle('theme-seeker', screen === 'game' && S.role === 'seeker');
}

function send(obj) {
  if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(obj));
}

function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  S.ws = new WebSocket(`${proto}//${location.host}`);
  S.ws.onmessage = (ev) => {
    try {
      handleMessage(JSON.parse(ev.data));
    } catch (_) {}
  };
  S.ws.onclose = () => {
    if (S.code) startReconnect();
    else {
      toast('Disconnected from server');
      show('menu');
    }
  };
}

function startReconnect() {
  if (S.reconnectTries >= 6) {
    toast('Could not reconnect to the room');
    resetToMenu();
    return;
  }
  S.reconnectTries++;
  $('overlay-reconnect').classList.remove('hidden');
  S.reconnectDeadline = Date.now() + 20000;
  const tick = setInterval(() => {
    const left = Math.max(0, Math.ceil((S.reconnectDeadline - Date.now()) / 1000));
    $('reconnect-count').textContent = left;
    if (left <= 0) clearInterval(tick);
  }, 250);
  setTimeout(() => {
    connect();
    S.ws.onopen = () => send({ t: 'join_room', code: S.code, name: S.name, token: S.token });
  }, 800 * S.reconnectTries);
}

// ---------------------------------------------------------------------------
// Message dispatch
// ---------------------------------------------------------------------------
function handleMessage(msg) {
  switch (msg.t) {
    case 'joined':
      S.youId = msg.youId;
      S.token = msg.token;
      S.code = msg.code;
      S.reconnectTries = 0;
      S.ws.onopen = null;
      $('overlay-reconnect').classList.add('hidden');
      if (msg.map) setMap(msg.map);
      if (msg.settings) S.mode = msg.settings.mode;
      break;

    case 'room_state': {
      S.youId = msg.youId;
      S.hostId = msg.hostId;
      S.code = msg.code;
      S.phase = msg.phase;
      if (msg.settings) {
        S.mode = msg.settings.mode;
        applySettings(msg.settings);
      }
      if (S.screen === 'menu' || S.screen === 'lobby') {
        if (msg.phase === 'lobby' || msg.phase === 'results') {
          show('lobby');
          renderLobby(msg.players);
        } else {
          enterGame();
        }
      } else if (msg.phase === 'lobby') {
        show('lobby');
        renderLobby(msg.players);
      }
      break;
    }

    case 'rooms_list':
      renderRoomList(msg.rooms);
      break;

    case 'map_changed':
      if (msg.map) setMap(msg.map);
      break;

    case 'phase_change':
      S.phase = msg.phase;
      S.remaining = msg.remaining;
      onPhaseChange(msg.phase);
      break;

    case 'your_role':
      S.role = msg.role;
      if (msg.mode) S.mode = msg.mode;
      showRoleCard(msg.role);
      updateRoleChip();
      break;

    case 'state':
      S.lastStateAt = Date.now();
      S._msgLog = (S._msgLog || []).slice(-4).concat([
        `${msg.t} ph=${msg.phase} rem=${msg.remaining != null ? msg.remaining.toFixed(1) : '?'} players=${msg.players ? msg.players.length : '?'}`,
      ]);
      S.remaining = msg.remaining;
      S.phase = msg.phase;
      if (msg.tension != null) {
        S.tension = msg.tension;
        $('vignette').style.opacity = Math.min(1, S.tension);
        $('vignette').classList.toggle('hidden', S.tension <= 0.01);
      }
      applySnapshot(msg.players);
      break;

    case 'paint_broadcast':
      if (msg.playerId === S.youId) {
        renderPaintPanelSwatches();
        updateCamoHint(true);
      }
      break;

    case 'player_caught':
      if (msg.tagged) {
        if (msg.hiderId === S.youId) toast(`👋 Tagged by ${msg.seekerName}! Relocated — keep earning risk points.`);
        else toast(`⚡ ${msg.hiderName} was tagged by ${msg.seekerName}`);
        break;
      }
      if (msg.hiderId === S.youId) {
        S.caught = true;
        $('caught-by').textContent = msg.seekerName;
        $('overlay-caught').classList.remove('hidden');
        $('overlay-spectate').classList.remove('hidden');
        setTimeout(() => $('overlay-caught').classList.add('hidden'), 3200);
        updateRoleChip();
      } else {
        toast(`${msg.hiderName} was spotted by ${msg.seekerName}!`);
      }
      break;

    case 'role_change':
      if (msg.id === S.youId) {
        S.role = msg.role;
        S.caught = false;
        S.eliminated = false;
        $('overlay-caught').classList.add('hidden');
        $('overlay-spectate').classList.add('hidden');
        toast('🦎 You rose again — you are now a SEEKER!');
        rebuildOwnCharacter();
      } else {
        toast(`${playerNameById(msg.id)} became a SEEKER!`);
      }
      updateRoleChip();
      break;

    case 'player_out':
      if (msg.id === S.youId) {
        S.eliminated = true;
        toast('You were dropped too long — eliminated this round');
        $('overlay-spectate').classList.remove('hidden');
        updateRoleChip();
      }
      break;

    case 'round_results':
      S.results = msg.rows;
      showResults(msg.rows);
      break;

    case 'kicked':
      toast('You were kicked from the room');
      resetToMenu();
      break;

    case 'error':
      toast(msg.msg || 'Error');
      if (/not found/i.test(msg.msg || '') && S.screen !== 'menu') resetToMenu();
      break;

    case 'host_changed':
      S.hostId = msg.hostId;
      if (S.screen === 'lobby') toast('New host assigned');
      break;
  }
}

function ownBodyHidden() {
  return S.role === 'seeker' && S.phase === 'hunt' && !S.caught && !S.eliminated;
}

function playerNameById(id) {
  const p = S.players.find((x) => x.id === id);
  return p ? p.name : 'Someone';
}

// ---------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------
function bindMenu() {
  $('m-name').value = S.name;
  $('j-name').value = S.name;

  $('btn-create').onclick = () => {
    S.name = $('m-name').value.trim() || 'Player';
    localStorage.setItem('ch_name', S.name);
    send({
      t: 'create_room',
      name: S.name,
      settings: {
        mapId: $('m-map').value,
        mode: $('m-mode').value,
        prepTime: parseInt($('m-prep').value, 10),
        huntTime: parseInt($('m-hunt').value, 10),
        seekerCount: parseInt($('m-seekers').value, 10),
        isPublic: $('m-public').checked,
        password: $('m-password').value,
      },
    });
  };

  $('btn-join').onclick = () => {
    S.name = $('j-name').value.trim() || 'Player';
    localStorage.setItem('ch_name', S.name);
    send({
      t: 'join_room',
      code: $('j-code').value.trim().toUpperCase(),
      name: S.name,
      password: $('j-password').value,
    });
  };
}

function renderRoomList(rooms) {
  const el = $('room-list');
  if (!rooms.length) {
    el.innerHTML = '<em>No public rooms yet — create one!</em>';
    return;
  }
  el.innerHTML = '';
  for (const r of rooms) {
    const div = document.createElement('div');
    div.className = 'room-item';
    div.innerHTML = `<span><b>${r.code}</b> · ${r.map} · ${r.mode === 'normal' ? '' : r.mode + ' · '}${r.hasPassword ? '🔒' : ''}</span>
      <span>${r.players}/${r.capacity} 👤</span>`;
    div.title = `Host: ${r.name}`;
    div.onclick = () => {
      const pass = r.hasPassword ? prompt('Room password:') || '' : '';
      S.name = $('j-name').value.trim() || $('m-name').value.trim() || 'Player';
      localStorage.setItem('ch_name', S.name);
      send({ t: 'join_room', code: r.code, name: S.name, password: pass });
    };
    el.appendChild(div);
  }
}

setInterval(() => {
  if (S.screen === 'menu' && S.ws && S.ws.readyState === 1) send({ t: 'list_rooms' });
}, 3000);

// ---------------------------------------------------------------------------
// Lobby
// ---------------------------------------------------------------------------
let lobbySettingsCache = null;
let amReady = false;

function applySettings(settings) {
  if (!settings) return;
  lobbySettingsCache = settings;
  if (S.screen === 'lobby') renderLobbySettings();
}

function renderLobbySettings() {
  const s = lobbySettingsCache;
  if (!s) return;
  const isHost = S.youId === S.hostId;
  const el = $('l-settings');
  el.innerHTML = '';
  const mk = (label, value) => {
    const d = document.createElement('div');
    d.innerHTML = `<label>${label}<input value="${value}" ${isHost ? '' : 'disabled'} /></label>`;
    return d;
  };
  const mapSel = document.createElement('div');
  mapSel.innerHTML = `<label>Stage<select id="s-map" ${isHost ? '' : 'disabled'}>
    <option value="manor">Manor House (easy)</option>
    <option value="barn">Barn &amp; Farmstead (easy)</option>
    <option value="sewer">Underground Sewer (dim)</option>
    <option value="backrooms">The Backrooms (hard)</option>
    <option value="frost">Frost Hotel (medium)</option>
  </select></label>`;
  el.appendChild(mapSel);
  const modeSel = document.createElement('div');
  modeSel.innerHTML = `<label>Mode<select id="s-mode" ${isHost ? '' : 'disabled'}>
    <option value="normal">Normal — survive the timer</option>
    <option value="increasing_oni">Increasing Oni — caught become Seekers</option>
    <option value="score_attack">Score Attack — tags, no elimination</option>
  </select></label>`;
  el.appendChild(modeSel);
  el.appendChild(mk('Prep seconds', s.prepTime));
  el.appendChild(mk('Hunt seconds', s.huntTime));
  el.appendChild(mk('Seekers', s.seekerCount));
  el.appendChild(mk('Password', s.password || ''));

  if (isHost) {
    const apply = () => {
      send({
        t: 'set_settings',
        settings: {
          mapId: $('s-map').value,
          mode: $('s-mode').value,
          prepTime: el.children[2].querySelector('input').value,
          huntTime: el.children[3].querySelector('input').value,
          seekerCount: el.children[4].querySelector('input').value,
          password: el.children[5].querySelector('input').value,
          isPublic: s.isPublic,
        },
      });
    };
    $('s-map').onchange = apply;
    $('s-mode').onchange = apply;
    for (const child of el.children) {
      const inp = child.querySelector('input');
      if (inp) inp.onchange = apply;
    }
  }
  $('s-map').value = s.mapId;
  $('s-mode').value = s.mode;
}

function renderLobby(players) {
  $('l-code').textContent = S.code || '----';
  $('l-count').textContent = players.length;
  const ul = $('l-players');
  ul.innerHTML = '';
  for (const p of players) {
    const li = document.createElement('li');
    const host = p.host ? ' <span class="tag">HOST</span>' : '';
    const rdy = p.ready ? ' <span class="rdy">✔ ready</span>' : '';
    const off = p.connected ? '' : ' <span class="off">(reconnecting…)</span>';
    const score = p.score ? ` <span style="color:var(--muted)">${p.score.points} pts</span>` : '';
    li.innerHTML = `<span>${escapeHtml(p.name)}${host}${rdy}${off}</span><span>${score}</span>`;
    if (!p.host && p.id !== S.youId && S.youId === S.hostId) {
      const kick = document.createElement('button');
      kick.className = 'kick';
      kick.textContent = 'Kick';
      kick.onclick = () => send({ t: 'kick', playerId: p.id });
      li.appendChild(kick);
    }
    ul.appendChild(li);
  }
  const isHost = S.youId === S.hostId;
  $('btn-start').style.display = isHost ? '' : 'none';
  $('btn-ready').style.display = isHost ? 'none' : '';
  $('btn-ready').classList.toggle('on', amReady);
  $('btn-start').disabled = players.filter((p) => p.connected).length < 2;
  $('btn-start').textContent =
    players.filter((p) => p.connected).length < 2 ? 'Need 2+ players' : 'Start Round';
  renderLobbySettings();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function bindLobby() {
  $('btn-start').onclick = () => send({ t: 'start_game' });
  $('btn-ready').onclick = () => {
    amReady = !amReady;
    send({ t: 'ready', v: amReady });
    $('btn-ready').classList.toggle('on', amReady);
  };
  $('btn-leave').onclick = () => {
    send({ t: 'leave_room' });
    resetToMenu();
  };
}

function resetToMenu() {
  S.code = null;
  S.token = null;
  S.youId = null;
  S.role = null;
  S.results = null;
  S.caught = false;
  S.eliminated = false;
  S.panelOpen = false;
  S.reconnectTries = 0;
  amReady = false;
  $('overlay-reconnect').classList.add('hidden');
  show('menu');
  send({ t: 'list_rooms' });
}

// ---------------------------------------------------------------------------
// Three.js world
// ---------------------------------------------------------------------------
function setMap(map) {
  S.map = map;
  if (S.screen !== 'game') return;
  buildWorld();
}

function buildWorld() {
  if (!S.map) return;
  if (!S.renderer) {
    S.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    S.renderer.setPixelRatio(1); // render budget: two tabs must not starve the CPU
    S.renderer.shadowMap.enabled = true;
    S.renderer.shadowMap.type = THREE.PCFShadowMap;
    S.renderer.outputColorSpace = THREE.SRGBColorSpace;
  }
  // Clear previous scene objects.
  S.chars.clear();
  S.cones.clear();
  S.ownSpotlight = null;
  const { scene, mapGroup } = buildScene(S.map);
  S.scene = scene;
  S.mapGroup = mapGroup;
  S.playersGroup = new THREE.Group();
  scene.add(S.playersGroup);
  S.camera = new THREE.PerspectiveCamera(72, 16 / 9, 0.08, 140);
  onResize();
}

function onResize() {
  if (!S.renderer || S.screen !== 'game') return;
  const holder = canvas.parentElement;
  const w = holder.clientWidth;
  const h = holder.clientHeight;
  S.renderer.setSize(w, h, false);
  if (S.camera) {
    S.camera.aspect = w / h;
    S.camera.updateProjectionMatrix();
  }
}
window.addEventListener('resize', onResize);

function ensureCharacter(p) {
  let ch = S.chars.get(p.id);
  if (!ch) {
    ch = createCharacter(!!p.color);
    S.playersGroup.add(ch.group);
    S.chars.set(p.id, ch);
    S.render.set(p.id, { x: p.x, z: p.z, yaw: p.yaw });
    if (p.color) {
      // Remote seeker: add their vision cone.
      const cone = makeConeMesh(C.VISION_RANGE, C.VISION_HALF_ANGLE);
      const g = new THREE.Group();
      g.position.set(p.x, C.EYE_H, p.z);
      g.add(cone);
      S.playersGroup.add(g);
      S.cones.set(p.id, g);
    }
  }
  return ch;
}

function rebuildOwnCharacter() {
  const ch = S.chars.get(S.youId);
  if (ch) {
    S.playersGroup.remove(ch.group);
    S.chars.delete(S.youId);
  }
  const cone = S.cones.get(S.youId);
  if (cone) {
    S.playersGroup.remove(cone);
    S.cones.delete(S.youId);
  }
  const me = S.players.find((p) => p.id === S.youId);
  if (me) ensureCharacter(me);
}

// ---------------------------------------------------------------------------
// Snapshot -> world state
// ---------------------------------------------------------------------------
function applySnapshot(players) {
  S.players = players;
  const me = players.find((p) => p.id === S.youId);
  if (me) {
    if (!S.local) {
      S.local = { x: me.x, z: me.z, yaw: me.yaw, pitch: 0, locked: false, stick: null, input: { dx: 0, dy: 0 } };
      S.camYaw = me.yaw;
    }
    const d = Math.hypot(me.x - S.local.x, me.z - S.local.z);
    if (d > 2.5) {
      S.local.x = me.x;
      S.local.z = me.z;
    } else {
      S.local.x += (me.x - S.local.x) * 0.2;
      S.local.z += (me.z - S.local.z) * 0.2;
    }
    if (me.stuck || me.locked) {
      S.local.yaw = me.yaw;
      if (me.stuck && !S.prevStuck) S.camYaw = me.yaw + Math.PI;
    }
    S.prevStuck = !!me.stuck;
    S.local.locked = !!me.locked;
    $('btn-lock').textContent = me.locked ? '🔒 Locked for this round' : 'Lock Pose (Enter)';
    $('btn-lock').disabled = !!me.locked;
    $('g-locked-ind').classList.toggle('hidden', !me.locked);
  }

  const seen = new Set();
  for (const p of players) {
    seen.add(p.id);
    const ch = ensureCharacter(p);
    // Paint sync (flat region fills validated by the server).
    if (p.paint) {
      const json = JSON.stringify(p.paint);
      if (json !== ch._paintJson) {
        for (const region of Object.keys(p.paint)) ch.setRegion(region, p.paint[region]);
        ch._paintJson = json;
        if (p.id === S.youId) renderPaintPanelSwatches();
      }
    }
    // Interpolate remotes.
    let r = S.render.get(p.id);
    if (!r) {
      r = { x: p.x, z: p.z, yaw: p.yaw };
      S.render.set(p.id, r);
    }
    const dd = Math.hypot(p.x - r.x, p.z - r.z);
    if (dd > 3) {
      r.x = p.x;
      r.z = p.z;
    } else {
      r.x += (p.x - r.x) * 0.28;
      r.z += (p.z - r.z) * 0.28;
    }
    let dyaw = p.yaw - r.yaw;
    while (dyaw > Math.PI) dyaw -= Math.PI * 2;
    while (dyaw < -Math.PI) dyaw += Math.PI * 2;
    r.yaw += dyaw * 0.3;
    // Self-visibility follows the camera mode even without a render frame
    // (background tabs throttle rAF but keep receiving snapshots).
    ch.group.visible = !(p.id === S.youId && ownBodyHidden());
    const cone = S.cones.get(p.id);
    if (cone) {
      cone.visible = true;
      cone.position.set(r.x, C.EYE_H, r.z);
      const pit = p.pitch != null ? p.pitch : 0;
      const cp = Math.cos(pit);
      const dir = new THREE.Vector3(cp * Math.sin(p.yaw), Math.sin(pit), cp * Math.cos(p.yaw));
      cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir.normalize());
    }
  }
  // Hide characters not in this viewer's snapshot (anti-cheat filtering).
  for (const [id, ch] of S.chars) {
    if (!seen.has(id)) ch.group.visible = false;
  }
  for (const [id, cone] of S.cones) {
    if (!seen.has(id)) cone.visible = false;
  }
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------
function inputVector() {
  const k = S.keys;
  return {
    dx: (k['d'] ? 1 : 0) + (k['a'] ? -1 : 0),
    dy: (k['w'] ? 1 : 0) + (k['s'] ? -1 : 0),
  };
}

function iCanMove() {
  if (S.screen !== 'game' || !S.local) return false;
  if (S.caught || S.eliminated || S.local.locked) return false;
  if (S.phase === 'prep' && S.role === 'seeker') return false;
  return S.phase === 'lobby' || S.phase === 'prep' || S.phase === 'hunt';
}

setInterval(() => {
  if (S.screen !== 'game' || !S.ws || S.ws.readyState !== 1 || !S.local) return;
  const { dx, dy } = inputVector();
  send({ t: 'input', dx, dy, yaw: S.local.yaw, pitch: S.local.pitch || 0 });
}, 50);

document.addEventListener('keydown', (e) => {
  const key = e.key.toLowerCase();
  S.keys[key] = true;
  if (S.screen !== 'game') return;

  if (key === 'f') {
    if (S.phase === 'prep' && S.role === 'hider' && !S.caught && !S.eliminated) {
      togglePanel();
    }
    e.preventDefault();
  } else if (key === 'escape') {
    if (S.panelOpen) togglePanel(false);
  } else if (key === 'enter') {
    if (S.role === 'hider' && (S.phase === 'prep' || S.phase === 'hunt') && !S.caught && !S.eliminated && S.local && !S.local.locked) {
      if (Date.now() - S.lockConfirm < 3000) {
        send({ t: 'lock_pose', locked: true });
        S.lockConfirm = 0;
        togglePanel(false);
      } else {
        S.lockConfirm = Date.now();
        $('btn-lock').textContent = 'Confirm Lock? (Enter again)';
        toast('Locking is irreversible this round — press Enter again to confirm');
      }
    }
  } else if (key === ' ') {
    if (iCanMove()) {
      if (S.stickSent) {
        // Toggle off.
        S.stickSent = false;
        S.local.stick = null;
        send({ t: 'stick', on: false });
      } else {
        const hit = P.findStickSurface(S.map, S.local.x, S.local.z, S.local.yaw);
        if (hit) {
          S.stickSent = true;
          S.local.stick = { id: hit.id, nx: hit.nx, nz: hit.nz };
          S.local.x = hit.px;
          S.local.z = hit.pz;
          S.local.yaw = Math.atan2(hit.nx, hit.nz);
          S.camYaw = S.local.yaw + Math.PI; // camera in front: see your own back
          S.camPitch = Math.max(S.camPitch, 0.18);
          send({ t: 'stick', on: true });
        } else {
          toast('No wall in reach', 1200);
        }
      }
    }
    e.preventDefault();
  } else if (key === 'shift') {
    if (S.stickSent) {
      S.stickSent = false;
      S.local.stick = null;
      send({ t: 'stick', on: false });
    }
  } else if (key === 'g') {
    if (S.panelOpen && S.phase === 'prep' && S.role === 'hider') quickSampleBehind();
  }
});

document.addEventListener('keyup', (e) => {
  S.keys[e.key.toLowerCase()] = false;
  // Space is a TOGGLE: the stick persists until Shift, walking away, or
  // another Space press releases it (per the control spec).
});

// Pointer lock + mouse look
canvas.addEventListener('click', (e) => {
  if (S.screen !== 'game') return;
  if (S.panelOpen && S.phase === 'prep' && S.role === 'hider') {
    eyedropClick(e);
    return;
  }
  if (document.pointerLockElement !== canvas && !S.caught && !S.eliminated) {
    try { canvas.requestPointerLock(); } catch (_) {}
  }
});

document.addEventListener('pointerlockchange', () => {
  $('click-hint').classList.toggle('hidden', document.pointerLockElement === canvas || S.screen !== 'game');
});

document.addEventListener('mousemove', (e) => {
  if (document.pointerLockElement !== canvas) return;
  const k = 0.0026;
  if (S.role === 'seeker' && S.phase === 'hunt') {
    S.local.yaw -= e.movementX * k;
    S.local.pitch = Math.max(-1.2, Math.min(1.2, S.local.pitch - e.movementY * k));
  } else {
    S.camYaw -= e.movementX * k;
    S.camPitch = Math.max(-0.1, Math.min(1.25, S.camPitch + e.movementY * k));
  }
});

// ---------------------------------------------------------------------------
// Paint panel
// ---------------------------------------------------------------------------
function togglePanel(force) {
  S.panelOpen = force != null ? force : !S.panelOpen;
  $('paint-panel').classList.toggle('hidden', !S.panelOpen);
  if (S.panelOpen) {
    if (document.pointerLockElement === canvas) document.exitPointerLock();
    renderPaintPanelSwatches();
  } else if (!S.caught && !S.eliminated && S.phase !== 'results') {
    try { canvas.requestPointerLock(); } catch (_) {}
  }
}

function buildPaintPanel() {
  const el = $('paint-regions');
  el.innerHTML = '';
  for (const [id, label] of Object.entries({
    head: 'Head', torso: 'Torso', armL: 'Arm L', armR: 'Arm R', legL: 'Leg L', legR: 'Leg R',
  })) {
    const d = document.createElement('div');
    d.className = 'region';
    d.dataset.region = id;
    d.textContent = label;
    d.onclick = () => {
      S.selectedRegion = id;
      renderPaintPanelSwatches();
    };
    el.appendChild(d);
  }
  renderPaintPanelSwatches();
}

function renderPaintPanelSwatches() {
  const me = S.players.find((p) => p.id === S.youId);
  for (const d of document.querySelectorAll('#paint-regions .region')) {
    const region = d.dataset.region;
    const color = (me && me.paint && me.paint[region]) || '#f5f5f5';
    d.style.background = color;
    d.classList.toggle('selected', region === S.selectedRegion);
  }
  const pal = $('paint-palette');
  pal.innerHTML = '';
  for (const s of S.palette) {
    const sw = document.createElement('div');
    sw.className = 'swatch';
    sw.style.background = s.color;
    sw.title = 'Re-apply this sampled color';
    sw.onclick = () => {
      send({ t: 'paint', region: S.selectedRegion, x: s.x, z: s.z, surfaceId: s.surfaceId });
    };
    pal.appendChild(sw);
  }
}

function rememberSample(color, x, z, surfaceId) {
  S.palette = [{ color, x, z, surfaceId }, ...S.palette.filter((s) => s.color !== color)].slice(0, 8);
  renderPaintPanelSwatches();
}

const raycaster = new THREE.Raycaster();
function eyedropClick(e) {
  if (!S.camera) return;
  const rect = canvas.getBoundingClientRect();
  const ndc = new THREE.Vector2(
    ((e.clientX - rect.left) / rect.width) * 2 - 1,
    -((e.clientY - rect.top) / rect.height) * 2 + 1
  );
  raycaster.setFromCamera(ndc, S.camera);
  const hits = raycaster.intersectObjects(S.mapGroup.children, false);
  if (!hits.length) return;
  const hit = hits[0];
  const color = sampleHitColor(hit);
  if (!color) return;
  const surfaceId = hit.object.userData.sample && hit.object.userData.sample.surfaceId;
  const px = +hit.point.x.toFixed(2);
  const pz = +hit.point.z.toFixed(2);
  send({ t: 'paint', region: S.selectedRegion, x: px, z: pz, surfaceId });
  rememberSample(color, px, pz, surfaceId);
  // Optimistic local apply (the server broadcast confirms for everyone).
  const me = S.players.find((p) => p.id === S.youId);
  if (me && me.paint) {
    me.paint[S.selectedRegion] = color;
    const ch = S.chars.get(S.youId);
    if (ch) ch.setRegion(S.selectedRegion, color);
    renderPaintPanelSwatches();
    updateCamoHint(true);
  }
}

function quickSampleBehind() {
  if (!S.local || !S.map) return;
  const backYaw = S.local.yaw + Math.PI;
  const hit = P.raycastXZ(S.map, S.local.x, S.local.z, Math.sin(backYaw), Math.cos(backYaw), C.SAMPLE_R, 0.05);
  if (hit && hit.s && hit.s.color) {
    const px = +hit.px.toFixed(2);
    const pz = +hit.pz.toFixed(2);
    send({ t: 'paint', region: S.selectedRegion, x: px, z: pz, surfaceId: hit.id });
    rememberSample(hit.s.color, px, pz, hit.id);
    const me = S.players.find((p) => p.id === S.youId);
    if (me && me.paint) {
      me.paint[S.selectedRegion] = hit.s.color;
      const ch = S.chars.get(S.youId);
      if (ch) ch.setRegion(S.selectedRegion, hit.s.color);
      renderPaintPanelSwatches();
      updateCamoHint(true);
    }
  } else {
    toast('Nothing to sample behind you', 1200);
  }
}

// Camouflage quality hint (hider practice feedback; purely local).
let lastCamoUpdate = 0;
function updateCamoHint(force) {
  if (S.role !== 'hider' || !S.local || !S.map) return;
  const t = Date.now();
  if (!force && t - lastCamoUpdate < 400) return;
  lastCamoUpdate = t;
  const me = S.players.find((p) => p.id === S.youId);
  if (!me || !me.paint) return;
  const ref = P.referenceColorAt(S.map, S.local);
  const refRgb = hexToRgb(ref);
  let r = 0, g = 0, b = 0;
  const keys = Object.keys(me.paint);
  for (const region of keys) {
    const c = hexToRgb(me.paint[region]);
    r += c[0]; g += c[1]; b += c[2];
  }
  const n = keys.length || 1;
  const mismatch = Math.hypot(r / n - refRgb[0], g / n - refRgb[1], b / n - refRgb[2]) / 441.67;
  const hue = Math.max(0, 120 * (1 - mismatch * 1.6));
  const hint = $('camo-hint');
  hint.classList.remove('hidden');
  hint.style.background = `hsl(${hue}, 70%, 45%)`;
}

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

$('btn-lock').onclick = () => {
  if (S.role !== 'hider' || !S.local || S.local.locked) return;
  send({ t: 'lock_pose', locked: true });
  togglePanel(false);
};
$('btn-results-lobby').onclick = () => send({ t: 'end_results' });
$('btn-leave-game').onclick = () => {
  send({ t: 'leave_room' });
  resetToMenu();
};

// ---------------------------------------------------------------------------
// Phase / role UI
// ---------------------------------------------------------------------------
function enterGame() {
  show('game');
  if (!S.scene) buildWorld();
  onResize();
  buildPaintPanel();
  updateRoleChip();
  $('overlay-results').classList.add('hidden');
  $('btn-results-lobby').classList.add('hidden');
  S.results = null;
  $('click-hint').classList.toggle('hidden', document.pointerLockElement === canvas);
}

function updateRoleChip() {
  const chip = $('g-role');
  const spectator = S.caught || S.eliminated;
  chip.className = 'role-chip ' + (spectator ? 'spectator' : S.role || '');
  chip.textContent = spectator ? 'SPECTATING' : (S.role || '—').toUpperCase();
  $('g-code').textContent = S.code || '----';
  document.body.classList.toggle('theme-hider', S.role === 'hider');
  document.body.classList.toggle('theme-seeker', S.role === 'seeker');
}

function onPhaseChange(phase) {
  if (phase === 'prep') {
    $('overlay-eyes').classList.toggle('hidden', S.role !== 'seeker');
    $('overlay-caught').classList.add('hidden');
    $('overlay-results').classList.add('hidden');
    $('btn-results-lobby').classList.add('hidden');
    S.results = null;
    if (S.role === 'hider') {
      S.panelOpen = false;
      $('paint-panel').classList.add('hidden');
      renderPaintPanelSwatches();
      updateCamoHint(true);
    }
  } else if (phase === 'hunt') {
    $('overlay-eyes').classList.add('hidden');
    $('paint-panel').classList.add('hidden');
    S.panelOpen = false;
    S.lockConfirm = 0;
  } else if (phase === 'results') {
    $('paint-panel').classList.add('hidden');
    $('overlay-eyes').classList.add('hidden');
  } else if (phase === 'lobby') {
    S.role = null;
    S.caught = false;
    S.eliminated = false;
    S.results = null;
    S.tension = 0;
    $('vignette').classList.add('hidden');
    for (const id of ['overlay-role', 'overlay-caught', 'overlay-results', 'overlay-eyes', 'overlay-spectate', 'paint-panel', 'camo-hint']) {
      $(id).classList.add('hidden');
    }
  }
  updateRoleChip();
}

function showRoleCard(role) {
  $('role-title').textContent = role === 'seeker' ? 'SEEKER' : 'HIDER';
  $('role-title').className = 'role-title ' + role;
  $('role-desc').textContent =
    role === 'seeker'
      ? 'Eyes closed during Prep. Then first-person hunt — your spotlight is the detection cone.'
      : 'Find a spot, wall-stick (Space), paint yourself to match (F), lock your pose (Enter), and survive.';
  $('overlay-role').classList.remove('hidden');
  setTimeout(() => $('overlay-role').classList.add('hidden'), 2600);
}

function showResults(rows) {
  const table = $('results-table');
  let html = '<tr><th>Player</th><th>Role</th><th>Detail</th><th>Round</th><th>Total</th></tr>';
  for (const r of rows) {
    html += `<tr>
      <td>${escapeHtml(r.name)}${r.id === S.youId ? ' (you)' : ''}</td>
      <td style="color:${r.role === 'seeker' ? 'var(--accent2)' : 'var(--accent)'}">${r.role}</td>
      <td style="color:var(--muted);font-size:0.8rem">${escapeHtml(r.detail)}</td>
      <td class="num">+${r.points}</td>
      <td class="num"><b>${r.total}</b></td>
    </tr>`;
  }
  table.innerHTML = html;
  $('results-next').textContent = 'Back to lobby in a moment…';
  $('btn-results-lobby').classList.toggle('hidden', S.youId !== S.hostId);
  $('overlay-results').classList.remove('hidden');
}

// ---------------------------------------------------------------------------
// Render loop
// ---------------------------------------------------------------------------
let lastFrame = performance.now();
let frameGate = 0;
function draw(nowMs) {
  requestAnimationFrame(draw);
  // Cap the render loop at ~33fps — prediction stays smooth while leaving
  // CPU headroom (the authoritative server shares this machine).
  if (nowMs - frameGate < 30) return;
  frameGate = nowMs;
  const dt = Math.min(0.1, (nowMs - lastFrame) / 1000);
  lastFrame = nowMs;
  if (S.screen !== 'game' || !S.scene || !S.local) return;

  // Own prediction with the shared physics (identical to server authority).
  // The hider's body/input basis follows the orbit camera (unless wall-stuck,
  // where the shared module owns yaw).
  if (!S.local.stick) S.local.yaw = S.camYaw;
  if (iCanMove()) {
    const { dx, dy } = inputVector();
    S.local.input.dx = dx;
    S.local.input.dy = dy;
    P.stepPlayer(S.map, S.local, dt);
  }

  // Own character transform.
  const ownCh = S.chars.get(S.youId);
  if (ownCh) {
    ownCh.group.position.set(S.local.x, 0, S.local.z);
    ownCh.group.rotation.y = S.local.yaw;
    ownCh.group.visible = !ownBodyHidden();
  }

  // Remote characters.
  for (const [id, r] of S.render) {
    if (id === S.youId) continue;
    const ch = S.chars.get(id);
    if (ch && ch.group.visible) {
      ch.group.position.set(r.x, 0, r.z);
      ch.group.rotation.y = r.yaw;
    }
  }

  updateCamera();
  updateHud();
  S.renderer.render(S.scene, S.camera);
}

function updateCamera() {
  const cam = S.camera;
  const spectating = S.caught || S.eliminated;

  if (S.role === 'seeker' && S.phase === 'hunt' && !spectating) {
    // First-person + flashlight.
    cam.position.set(S.local.x, C.EYE_H, S.local.z);
    cam.rotation.order = 'YXZ';
    cam.rotation.y = S.local.yaw + Math.PI;
    cam.rotation.x = S.local.pitch || 0;
    if (!S.ownSpotlight) {
      const spot = new THREE.SpotLight(0xfff2d9, 260, C.VISION_RANGE, C.VISION_HALF_ANGLE, 0.35, 1.4);
      spot.position.set(0, 0, 0);
      const target = new THREE.Object3D();
      target.position.set(0, 0, -1);
      cam.add(spot, target);
      spot.target = target;
      S.scene.add(cam); // camera must be in the scene for its light to work
      S.ownSpotlight = spot;
    }
    return;
  }

  if (S.ownSpotlight) {
    S.ownSpotlight = null;
    if (S.camera.parent === S.scene) S.scene.remove(S.camera);
  }

  if (spectating) {
    // Slow orbit around the map center with full visibility.
    const t = performance.now() / 1000;
    const rad = Math.min(S.map.w, S.map.d) * 0.45;
    const cx = S.map.w / 2 + Math.cos(t * 0.15) * rad;
    const cz = S.map.d / 2 + Math.sin(t * 0.15) * rad;
    cam.position.set(cx, 13, cz);
    cam.lookAt(S.map.w / 2, 0, S.map.d / 2);
    return;
  }

  // Hider third-person orbit (posed close-up while locked in prep).
  let dist = 3.6;
  let yaw = S.camYaw;
  let pitch = S.camPitch;
  if (S.local.locked && S.phase === 'prep') {
    dist = 2.4;
    yaw = S.local.yaw + Math.PI * 0.75;
    pitch = 0.3;
  }
  if (S.local.stick) dist = Math.min(dist, 2.7);

  const fx = Math.sin(yaw);
  const fz = Math.cos(yaw);
  const horiz = Math.cos(pitch) * dist;
  let cx = S.local.x - fx * horiz;
  let cz = S.local.z - fz * horiz;
  const cy = 1.2 + Math.sin(pitch) * dist;

  // Camera collision pull-in (keep the camera out of walls).
  let d = dist;
  while (d > 0.9 && P.circleHitsWorld(S.map, cx, cz, 0.3)) {
    d -= 0.25;
    cx = S.local.x - fx * Math.cos(pitch) * d;
    cz = S.local.z - fz * Math.cos(pitch) * d;
  }

  cam.position.set(cx, Math.max(0.4, cy), cz);
  cam.lookAt(S.local.x, 1.15, S.local.z);
}

function fmtTime(s) {
  const t = Math.max(0, Math.ceil(s));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}

let lastHintKey = '';
function updateHud() {
  const timerEl = $('g-timer');
  timerEl.textContent = S.phase === 'lobby' ? '—' : fmtTime(S.remaining);
  timerEl.classList.toggle('urgent', S.phase === 'prep' && S.remaining <= 5.5);
  const labels = {
    lobby: 'LOBBY', role_assign: 'ROLES…', prep: 'PREP — PAINT & HIDE', hunt: 'HUNT', results: 'RESULTS',
  };
  $('g-phase').textContent = labels[S.phase] || S.phase.toUpperCase();

  const key = S.phase + '|' + S.role + '|' + (S.caught || S.eliminated);
  if (key !== lastHintKey) {
    lastHintKey = key;
    const h = $('g-hint');
    if (S.caught || S.eliminated) h.textContent = '👻 Spectating — watch how the round ends.';
    else if (S.phase === 'prep' && S.role === 'hider')
      h.textContent = 'WASD move · Space wall-stick · F paint panel · click scenery to sample · G sample behind · Enter lock pose';
    else if (S.phase === 'prep' && S.role === 'seeker') h.textContent = '🙈 Eyes closed while hiders paint and hide…';
    else if (S.phase === 'hunt' && S.role === 'hider') h.textContent = 'Stay blended! Moving is detected ~3× faster. Bright spots are dangerous.';
    else if (S.phase === 'hunt' && S.role === 'seeker') h.textContent = 'Sweep your cone — mismatch + light + movement fills their suspicion meter.';
    else if (S.phase === 'results') h.textContent = 'Round over.';
    else h.textContent = '';
    renderPaintPanelSwatches();
  }
  if (S.role === 'hider') updateCamoHint(false);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
bindMenu();
bindLobby();
connect();
requestAnimationFrame(draw);

// Silent-socket watchdog: if we are in a room but hear nothing for 6s
// (half-open TCP), force a close so the reconnect flow takes over.
setInterval(() => {
  if (!S.code || !S.ws || S.ws.readyState !== 1) return;
  if (S.lastStateAt && Date.now() - S.lastStateAt > 6000) {
    console.warn('chameleon: silent socket, forcing reconnect');
    try {
      S.ws.close();
    } catch (_) {}
  }
}, 2000);

// Debug/test handle (the module scope hides S from page.evaluate).
window.S = S;
