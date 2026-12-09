'use strict';

/*
 * Chameleon Hide — 3D stage ground truth (server-owned, mirrored to clients
 * for rendering only). All paint validation + detection math uses THIS data.
 *
 * Surface: { id, x, z, hw, hd, y0, h, color, shape?, collide?, sample? }
 *   - shape 'cyl' renders as a cylinder (radius hw) but collides as its AABB.
 *   - collide:false = decorative/samplable only (paintings, graffiti, signs).
 * Floor zones + lightZones follow the same XZ rect convention.
 */

let sid = 0;
const S = (x, z, hw, hd, h, color, opts) =>
  Object.assign({ id: 's' + sid++, x, z, hw, hd, y0: 0, h, color, collide: true, sample: true }, opts || {});

function perimeter(map, t, h, color) {
  const out = [];
  out.push(S(map.w / 2, t / 2, map.w / 2, t / 2, h, color));            // north (z=0)
  out.push(S(map.w / 2, map.d - t / 2, map.w / 2, t / 2, h, color));    // south
  out.push(S(t / 2, map.d / 2, t / 2, map.d / 2, h, color));            // west
  out.push(S(map.w - t / 2, map.d / 2, t / 2, map.d / 2, h, color));    // east
  return out;
}

// ---------------------------------------------------------------------------
// 1. Manor House (easy, teaching map)
// ---------------------------------------------------------------------------
function manor() {
  const m = {
    id: 'manor', name: 'Manor House', w: 40, d: 30,
    floorBase: '#b08d5f',
    floorZones: [
      { x: 27, z: 16, w: 13, d: 14, color: '#cfd6cf' }, // kitchen tile
      { x: 27, z: 0, w: 13, d: 8, color: '#bcd4e6' },   // bathroom tile
      { x: 1, z: 12, w: 14, d: 7, color: '#7d3f3f' },   // hall runner
      { x: 2, z: 21, w: 10, d: 8, color: '#5c6b4f' },   // library rug
    ],
    surfaces: [],
    lightZones: [
      { x: 33, z: 23, hw: 6, hd: 6, intensity: 1.0 },
      { x: 7, z: 24, hw: 5, hd: 4, intensity: 0.65 },
    ],
    light: { ambient: 0x8a7a66, ambientI: 0.55, dirI: 0.85, dirColor: 0xfff1dd, defaultIntensity: 0.85 },
    points: [
      { x: 33, y: 3.1, z: 23, color: 0xffe8c0, i: 40, dist: 14 },
      { x: 7, y: 3.1, z: 4, color: 0xffd9a0, i: 26, dist: 12 },
      { x: 14, y: 3.1, z: 15, color: 0xffe8c0, i: 30, dist: 14 },
      { x: 33, y: 3.1, z: 4, color: 0xdce9f5, i: 26, dist: 10 },
    ],
    ceiling: { y: 3.5, color: '#e8e0d0' },
  };
  const s = m.surfaces;
  s.push(...perimeter(m, 0.4, 3.4, '#e8e0d0'));
  // Interior walls (with door gaps)
  s.push(S(26, 5, 0.2, 3.2, 3.4, '#ddd5c4'));   // x=26 wall south segment (bath)
  s.push(S(26, 12.5, 0.2, 1.7, 3.4, '#ddd5c4')); // gap = door to kitchen
  s.push(S(26, 24, 0.2, 5.5, 3.4, '#ddd5c4'));
  s.push(S(19, 16, 6.5, 0.2, 3.4, '#ddd5c4'));  // z=16 wall (hall/kitchen) w/ gap at x=26
  s.push(S(6, 19.5, 5.5, 0.2, 3.4, '#ddd5c4')); // z=19.5 (hall/library)
  // Library bookshelves (west wall)
  const shelfColors = ['#6b4a2f', '#7d5a3a', '#5c3d24', '#8a6a45', '#6b4a2f', '#54381f'];
  for (let i = 0; i < 6; i++) s.push(S(1.6, 20.6 + i * 1.55, 0.55, 0.65, 2.8, shelfColors[i]));
  // Kitchen counters + island
  s.push(S(33, 29, 6, 0.55, 1.0, '#9aa5a1'));
  s.push(S(39.4, 21.5, 0.55, 3.4, 1.0, '#9aa5a1'));
  s.push(S(33, 20, 2.2, 1.0, 1.0, '#8b968f'));
  // Bathroom counter + tub
  s.push(S(38.6, 4, 0.8, 2.6, 1.0, '#d7e3ea'));
  s.push(S(29.5, 1.6, 2.4, 0.8, 0.7, '#e8f2f8'));
  // Main hall pillars
  for (const [px, pz] of [[8, 5], [14, 5], [8, 10.5], [14, 10.5]]) {
    s.push(S(px, pz, 0.5, 0.5, 3.4, '#b5aa98', { shape: 'cyl' }));
  }
  // Hallway paintings (sample-only, no collision)
  const art = ['#3d405b', '#7a3b3b', '#3b6b4a', '#b5893b', '#5b4a6b'];
  for (let i = 0; i < 5; i++) {
    s.push(S(0.62, 2.5 + i * 2.2, 0.06, 0.8, 1.1, art[i], { y0: 1.25, collide: false }));
  }
  // Grand table in hall
  s.push(S(11, 7.5, 2.2, 1.0, 0.95, '#7a5230'));
  return m;
}

// ---------------------------------------------------------------------------
// 2. Barn & Farmstead (easy)
// ---------------------------------------------------------------------------
function barn() {
  const m = {
    id: 'barn', name: 'Barn & Farmstead', w: 42, d: 30,
    floorBase: '#a58a5a',
    floorZones: [
      { x: 4, z: 3, w: 12, d: 10, color: '#d9b45a' },   // straw
      { x: 28, z: 18, w: 12, d: 10, color: '#9c7b4f' }, // animal pen
      { x: 16, z: 12, w: 8, d: 6, color: '#8f7448' },   // packed dirt
    ],
    surfaces: [],
    lightZones: [{ x: 12, z: 8, hw: 7, hd: 6, intensity: 1.0 }],
    light: { ambient: 0xfff2d9, ambientI: 0.7, dirI: 1.05, dirColor: 0xfff6e0, defaultIntensity: 0.95 },
    points: [{ x: 21, y: 4.5, z: 15, color: 0xffffff, i: 30, dist: 22 }],
    ceiling: { y: 5.0, color: '#eef2f5' },
  };
  const s = m.surfaces;
  // Teal + wood perimeter panels (alternating)
  for (let i = 0; i < 7; i++) {
    const c = i % 2 === 0 ? '#2e8b8b' : '#7a5230';
    s.push(S(3 + i * 6, 0.2, 3, 0.2, 3.6, c));
    s.push(S(3 + i * 6, 29.8, 3, 0.2, 3.6, c));
  }
  for (let i = 0; i < 5; i++) {
    const c = i % 2 === 0 ? '#7a5230' : '#2e8b8b';
    s.push(S(0.2, 3 + i * 6, 0.2, 3, 3.6, c));
    s.push(S(41.8, 3 + i * 6, 0.2, 3, 3.6, c));
  }
  // Hay bale clusters
  const hay = [[6, 22], [7.5, 22.4], [6.6, 23.6], [34, 5], [35.4, 5.6], [34.6, 6.9], [20, 25], [21.4, 25.5]];
  for (const [hx, hz] of hay) s.push(S(hx, hz, 0.75, 0.75, 1.25, '#d9a93f'));
  // Crates + stacks
  const crates = [[12, 5], [13.2, 5.4], [29, 26], [30.2, 25.6], [24, 8]];
  for (const [cx, cz] of crates) s.push(S(cx, cz, 0.5, 0.5, 1.0, '#8a5a33'));
  s.push(S(12, 5, 0.45, 0.45, 0.9, '#7a4e2c', { y0: 1.0, collide: false }));
  s.push(S(30.2, 25.6, 0.45, 0.45, 0.9, '#7a4e2c', { y0: 1.0, collide: false }));
  // Cardboard animal standees (thin)
  s.push(S(30, 21, 0.55, 0.08, 1.8, '#e5e0d0'));
  s.push(S(32, 21.5, 0.55, 0.08, 1.8, '#d97b4f'));
  s.push(S(28.2, 21.4, 0.55, 0.08, 1.8, '#5f8a5f'));
  // Tractor-ish prop
  s.push(S(36, 24, 1.6, 1.0, 1.3, '#3f6b4f'));
  s.push(S(37.8, 24, 0.7, 0.9, 2.0, '#35593f'));
  // Feed troughs
  s.push(S(10, 28.5, 2.4, 0.5, 0.7, '#6b4a2f'));
  s.push(S(18, 1.5, 2.4, 0.5, 0.7, '#6b4a2f'));
  return m;
}

// ---------------------------------------------------------------------------
// 3. Underground Sewer (medium-hard, dim)
// ---------------------------------------------------------------------------
function sewer() {
  const m = {
    id: 'sewer', name: 'Underground Sewer', w: 36, d: 28,
    floorBase: '#565b54',
    floorZones: [
      { x: 12, z: 10, w: 10, d: 8, color: '#49584a' }, // sludge
      { x: 26, z: 2, w: 8, d: 8, color: '#6b4a3a' },   // rust stain
      { x: 2, z: 20, w: 8, d: 6, color: '#5f665c' },   // wet concrete
    ],
    surfaces: [],
    lightZones: [
      { x: 18, z: 14, hw: 4, hd: 4, intensity: 0.9 },
      { x: 5, z: 5, hw: 3, hd: 3, intensity: 0.85 },
      { x: 30, z: 23, hw: 3, hd: 3, intensity: 0.85 },
    ],
    light: { ambient: 0x9fb5c0, ambientI: 0.22, dirI: 0.15, dirColor: 0xaebfc9, defaultIntensity: 0.4 },
    points: [
      { x: 18, y: 2.7, z: 14, color: 0xd8e6c0, i: 22, dist: 11 },
      { x: 5, y: 2.7, z: 5, color: 0xd8e6c0, i: 16, dist: 9 },
      { x: 30, y: 2.7, z: 23, color: 0xd8e6c0, i: 16, dist: 9 },
    ],
    ceiling: { y: 3.0, color: '#4a4f48' },
  };
  const s = m.surfaces;
  s.push(...perimeter(m, 0.4, 3.0, '#5a5f58'));
  // Tunnel maze walls (concrete)
  const walls = [
    [9, 7, 0.3, 6], [18, 4, 5, 0.3], [27, 9, 0.3, 8], [12, 14, 4, 0.3],
    [24, 18, 0.3, 6], [8, 20, 5, 0.3], [15, 24, 0.3, 5], [30, 14, 4, 0.3], [20, 24, 4, 0.3],
  ];
  for (const [wx, wz, hw, hd] of walls) s.push(S(wx, wz, hw, hd, 3.0, '#6d7268'));
  // Overhead pipes (above head, visual + samplable)
  const pipes = [[6, 12, 0.15, 7], [22, 6, 6, 0.15], [31, 20, 0.15, 6], [14, 27, 5, 0.15]];
  for (const [px, pz, hw, hd] of pipes) s.push(S(px, pz, hw, hd, 0.35, '#6d7a70', { y0: 2.3, shape: 'cyl' }));
  // Oil barrels
  const barrels = [[4, 15], [5, 16.2], [26, 21], [27.2, 20.4], [33, 3], [19, 18.5]];
  const bColors = ['#556b2f', '#7a4a2f', '#4f5d6b'];
  barrels.forEach(([bx, bz], i) => s.push(S(bx, bz, 0.42, 0.42, 1.1, bColors[i % 3], { shape: 'cyl' })));
  // Graffiti patches (sample-only)
  const graf = ['#b54f4f', '#4f7ab5', '#c9c04f', '#8a4fb5', '#4fb584'];
  const spots = [[0.62, 8], [0.62, 12], [35.38, 18], [35.38, 24], [12, 0.62], [24, 27.38]];
  spots.forEach(([gx, gz], i) => {
    s.push(S(gx, gz, gx < 1 || gx > 35 ? 0.06 : 1.1, gz < 1 || gz > 27 ? 0.06 : 1.1, 1.2, graf[i % graf.length], { y0: 0.8, collide: false }));
  });
  // Junction boxes
  s.push(S(10, 2, 0.6, 0.35, 1.6, '#77807a'));
  s.push(S(33, 26, 0.6, 0.35, 1.6, '#77807a'));
  return m;
}

// ---------------------------------------------------------------------------
// 4. The Backrooms (hard — monotone maze, harsh even light)
// ---------------------------------------------------------------------------
function backrooms() {
  const m = {
    id: 'backrooms', name: 'The Backrooms', w: 44, d: 30,
    floorBase: '#c9b85a',
    floorZones: [
      { x: 0, z: 0, w: 44, d: 30, type: 'checker', size: 3.7, c1: '#c9b85a', c2: '#bfae52' },
    ],
    surfaces: [],
    lightZones: [],
    light: { ambient: 0xfff3b0, ambientI: 0.95, dirI: 0.5, dirColor: 0xfff8d9, defaultIntensity: 1.0 },
    points: [
      { x: 11, y: 2.8, z: 8, color: 0xfff3b0, i: 26, dist: 14 },
      { x: 33, y: 2.8, z: 8, color: 0xfff3b0, i: 26, dist: 14 },
      { x: 11, y: 2.8, z: 22, color: 0xfff3b0, i: 26, dist: 14 },
      { x: 33, y: 2.8, z: 22, color: 0xfff3b0, i: 26, dist: 14 },
    ],
    ceiling: { y: 3.0, color: '#d8c76a' },
  };
  const s = m.surfaces;
  s.push(...perimeter(m, 0.4, 3.0, '#d8c76a'));
  // Mono-yellow maze: repeating wall segments with gaps, deterministic.
  for (let gx = 0; gx < 5; gx++) {
    for (let gz = 0; gz < 3; gz++) {
      const wx = 8 + gx * 7;
      const wz = 6 + gz * 9;
      if ((gx + gz) % 2 === 0) {
        s.push(S(wx, wz, 2.4, 0.32, 3.0, '#d8c76a'));
        if ((gx * 3 + gz) % 4 !== 0) s.push(S(wx + 1.2, wz + 4.5, 0.32, 2.2, 3.0, '#d2c163'));
      } else {
        s.push(S(wx, wz, 0.32, 2.4, 3.0, '#d2c163'));
        if ((gx + gz * 2) % 4 !== 0) s.push(S(wx + 3.5, wz + 1.0, 1.6, 0.32, 3.0, '#d8c76a'));
      }
    }
  }
  // Wall-mounted bikes (thin dark frames)
  s.push(S(0.62, 15, 0.08, 0.9, 1.1, '#5a5a5a', { y0: 0.5, collide: false }));
  s.push(S(43.38, 9, 0.08, 0.9, 1.1, '#5a5a5a', { y0: 0.5, collide: false }));
  // Stacked chairs
  s.push(S(22, 15, 0.55, 0.55, 1.3, '#8a7a4a'));
  s.push(S(23.2, 15.3, 0.55, 0.55, 1.1, '#93835a'));
  // Exit signs (green, high up, sample-only)
  s.push(S(22, 0.62, 0.7, 0.08, 0.32, '#2f9e44', { y0: 2.4, collide: false }));
  s.push(S(22, 29.38, 0.7, 0.08, 0.32, '#2f9e44', { y0: 2.4, collide: false }));
  // Scattered single pillars
  s.push(S(16, 12, 0.4, 0.4, 3.0, '#cfc067'));
  s.push(S(28, 20, 0.4, 0.4, 3.0, '#cfc067'));
  return m;
}

// ---------------------------------------------------------------------------
// 5. Frost Hotel (medium, visual showpiece — repeating doors gimmick)
// ---------------------------------------------------------------------------
function frost() {
  const m = {
    id: 'frost', name: 'Frost Hotel', w: 40, d: 30,
    floorBase: '#dfe9f2',
    floorZones: [
      { x: 2, z: 2, w: 16, d: 12, color: '#c2d4e4' },  // lobby marble
      { x: 12, z: 22, w: 16, d: 6, color: '#a9c3d9' }, // corridor runner
      { x: 30, z: 4, w: 8, d: 10, color: '#d0e0ee' },
    ],
    surfaces: [],
    lightZones: [
      { x: 10, z: 8, hw: 9, hd: 7, intensity: 1.0 },
      { x: 20, z: 25, hw: 10, hd: 4, intensity: 0.7 },
    ],
    light: { ambient: 0xcfe4f5, ambientI: 0.6, dirI: 0.8, dirColor: 0xeaf4ff, defaultIntensity: 0.85 },
    points: [
      { x: 10, y: 3.3, z: 8, color: 0xeaf4ff, i: 40, dist: 16 },
      { x: 20, y: 3.3, z: 25, color: 0xd5e8fa, i: 24, dist: 12 },
      { x: 34, y: 3.3, z: 22, color: 0xd5e8fa, i: 20, dist: 10 },
    ],
    ceiling: { y: 3.6, color: '#eef4fa' },
  };
  const s = m.surfaces;
  s.push(...perimeter(m, 0.4, 3.6, '#eef4fa'));
  // Guest-room door corridor along the north wall: identical doors between wall segments
  for (let i = 0; i < 8; i++) {
    s.push(S(6 + i * 4, 0.62, 0.75, 0.14, 2.3, '#7fb3d5')); // the door
    s.push(S(8 + i * 4, 0.62, 1.2, 0.14, 3.6, '#e6eef5'));  // wall between
  }
  // Reception counter (L)
  s.push(S(10, 12, 4.5, 0.6, 1.15, '#9fc5e8'));
  s.push(S(5.6, 9, 0.6, 3.2, 1.15, '#8fb8dd'));
  // Plants in pots
  for (const [px, pz] of [[15, 10.5], [3.5, 26], [37, 4]]) {
    s.push(S(px, pz, 0.42, 0.42, 0.55, '#8a6a4a', { shape: 'cyl' }));
    s.push(S(px, pz, 0.5, 0.5, 1.1, '#3f7a4f', { y0: 0.55, shape: 'cyl' }));
  }
  // Suitcases (small, colorful)
  const cases = [[18, 18, '#b5654f'], [19.1, 18.4, '#5f7a8a'], [18.5, 19.2, '#c9b04f'], [30, 12, '#b5654f'], [31.1, 12.5, '#5f7a8a'], [8, 20, '#5f7a8a']];
  for (const [cx, cz, cc] of cases) s.push(S(cx, cz, 0.34, 0.22, 0.42, cc));
  s.push(S(18.5, 18.8, 0.34, 0.22, 0.4, '#a05540', { y0: 0.42, collide: false }));
  // Luggage carts
  s.push(S(26, 18, 0.9, 0.55, 0.5, '#7a8a96'));
  s.push(S(25, 18, 0.9, 0.05, 0.9, '#6a7a86', { y0: 0.5 }));
  // Lounge sofas
  s.push(S(8, 17, 1.6, 0.65, 0.75, '#bcd2e8'));
  s.push(S(12.5, 17, 1.6, 0.65, 0.75, '#bcd2e8'));
  // Central ice sculpture (showpiece)
  s.push(S(20, 8, 0.55, 0.55, 1.9, '#bfe0f5', { shape: 'cyl' }));
  return m;
}

const MAPS = [manor(), barn(), sewer(), backrooms(), frost()];

// Legacy 2D ids map onto the new stages so old clients/tests still join.
const LEGACY = { office: 'manor', kitchen: 'barn', gallery: 'sewer' };

function getMap(id) {
  const real = LEGACY[id] || id;
  return MAPS.find((m) => m.id === real) || MAPS[0];
}

module.exports = { MAPS, getMap, LEGACY };
