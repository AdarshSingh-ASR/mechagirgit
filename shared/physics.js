'use strict';

/*
 * UMD: Node gets module.exports (server authority), browsers get
 * window.CHPhysics (client prediction) � same code, same results.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CHPhysics = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
'use strict';

/*
 * Chameleon Hide — shared 3D physics/geometry module.
 * Loaded by BOTH the server (authoritative simulation + detection)
 * and the browser client (prediction), so both agree exactly.
 *
 * Conventions:
 *   XZ ground plane, Y up. yaw: forward = (sin(yaw), 0, cos(yaw)).
 *   Surfaces are AABBs: { id, x, z, hw, hd, y0, h, color, collide, sample }.
 *   The player is a vertical capsule: radius PLAYER_R, y range [0, 1.8].
 */

const CONST = {
  SPEED: 3.2, // m/s, constant single speed
  PLAYER_R: 0.42,
  PLAYER_TOP: 1.8,
  EYE_H: 1.55,
  CHEST_H: 1.05,
  FEET_H: 0.25,
  HEAD_H: 1.55,
  STICK_RANGE: 0.85, // wall-stick reach (with coyote margin)
  SAMPLE_R: 2.4, // eyedropper max distance
  VISION_RANGE: 16, // m
  VISION_HALF_ANGLE: (35 * Math.PI) / 180,
  SUS_DECAY: 0.35, // per second when unseen
  CATCH_SUS: 1.0,
};

function clamp(v, a, b) {
  return v < a ? a : v > b ? b : v;
}

// --- Collision -------------------------------------------------------------

function surfacesCollidingAtPlayerY(s) {
  if (s.collide === false) return false;
  return s.y0 < CONST.PLAYER_TOP - 0.05 && s.y0 + s.h > 0.05;
}

function circleHitsSurface(s, x, z, r) {
  const cx = clamp(x, s.x - s.hw, s.x + s.hw);
  const cz = clamp(z, s.z - s.hd, s.z + s.hd);
  const dx = x - cx;
  const dz = z - cz;
  return dx * dx + dz * dz < r * r;
}

function circleHitsWorld(map, x, z, r) {
  if (x < r || z < r || x > map.w - r || z > map.d - r) return true;
  for (const s of map.surfaces) {
    if (!surfacesCollidingAtPlayerY(s)) continue;
    if (circleHitsSurface(s, x, z, r)) return true;
  }
  return false;
}

// --- 2D XZ raycast against surface footprint (for wall-stick) ---------------
// Returns nearest hit: { id, nx, nz, dist, px, pz, s } or null.
function raycastXZ(map, ox, oz, dirX, dirZ, maxDist, r) {
  let best = null;
  for (const s of map.surfaces) {
    if (!surfacesCollidingAtPlayerY(s) && s.sample === undefined) continue;
    if (s.collide === false && s.sample === false) continue;
    // Origin already inside the radius-expanded box (touching the surface):
    // stick to it immediately with the face normal pointing at the player.
    const ex0 = s.x - s.hw - r;
    const ex1 = s.x + s.hw + r;
    const ez0 = s.z - s.hd - r;
    const ez1 = s.z + s.hd + r;
    if (ox >= ex0 - 0.05 && ox <= ex1 + 0.05 && oz >= ez0 - 0.05 && oz <= ez1 + 0.05) {
      const cx = clamp(ox, s.x - s.hw, s.x + s.hw);
      const cz = clamp(oz, s.z - s.hd, s.z + s.hd);
      const ddx = ox - cx;
      const ddz = oz - cz;
      let nx = 0;
      let nz = 0;
      if (Math.abs(ddx) >= Math.abs(ddz)) nx = ddx >= 0 ? 1 : -1;
      else nz = ddz >= 0 ? 1 : -1;
      if (!best || best.dist > 0) {
        best = { id: s.id, s, dist: 0.0001, nx, nz, px: ox, pz: oz };
      }
      continue;
    }
    // Slab test against the AABB expanded by the capsule radius.
    const x0 = s.x - s.hw - r;
    const x1 = s.x + s.hw + r;
    const z0 = s.z - s.hd - r;
    const z1 = s.z + s.hd + r;
    let tmin = 0;
    let tmax = maxDist;
    let axis = 0;
    let sign = 0;
    // X slabs
    if (Math.abs(dirX) < 1e-9) {
      if (ox < x0 || ox > x1) continue;
    } else {
      let t1 = (x0 - ox) / dirX;
      let t2 = (x1 - ox) / dirX;
      let sgn = -1;
      if (t1 > t2) {
        const tt = t1;
        t1 = t2;
        t2 = tt;
        sgn = 1;
      }
      if (t1 > tmin) {
        tmin = t1;
        axis = 0;
        sign = sgn;
      }
      tmax = Math.min(tmax, t2);
      if (tmin > tmax) continue;
    }
    // Z slabs
    if (Math.abs(dirZ) < 1e-9) {
      if (oz < z0 || oz > z1) continue;
    } else {
      let t1 = (z0 - oz) / dirZ;
      let t2 = (z1 - oz) / dirZ;
      let sgn = -1;
      if (t1 > t2) {
        const tt = t1;
        t1 = t2;
        t2 = tt;
        sgn = 1;
      }
      if (t1 > tmin) {
        tmin = t1;
        axis = 1;
        sign = sgn;
      }
      tmax = Math.min(tmax, t2);
      if (tmin > tmax) continue;
    }
    if (tmin < -0.01 || tmin > maxDist) continue;
    if (tmin < 0) tmin = 0;
    if (!best || tmin < best.dist) {
      best = {
        id: s.id,
        s,
        dist: tmin,
        nx: axis === 0 ? sign : 0,
        nz: axis === 1 ? sign : 0,
        px: ox + dirX * tmin,
        pz: oz + dirZ * tmin,
      };
    }
  }
  if (best) {
    // Normal must point from the wall toward the ray origin side.
    if (best.nx !== 0) best.nx = best.px < best.s.x ? -1 : 1;
    if (best.nz !== 0) best.nz = best.pz < best.s.z ? -1 : 1;
  }
  return best;
}

// Wall-stick acquisition: 3 rays (forward ±20°), coyote margin included.
function findStickSurface(map, x, z, yaw) {
  const dirs = [0, 0.35, -0.35];
  let best = null;
  for (const off of dirs) {
    const a = yaw + off;
    const hit = raycastXZ(map, x, z, Math.sin(a), Math.cos(a), CONST.STICK_RANGE + 0.15, CONST.PLAYER_R);
    if (hit && (!best || hit.dist < best.dist)) best = hit;
  }
  return best;
}

// --- 3D segment vs AABB (occlusion raycasts) --------------------------------
function segmentBlockedBySurface(s, x1, y1, z1, x2, y2, z2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dz = z2 - z1;
  let tmin = 0;
  let tmax = 1;
  const p = [x1, y1, z1];
  const d = [dx, dy, dz];
  const lo = [s.x - s.hw, s.y0, s.z - s.hd];
  const hi = [s.x + s.hw, s.y0 + s.h, s.z + s.hd];
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-9) {
      if (p[i] < lo[i] || p[i] > hi[i]) return false;
    } else {
      let t1 = (lo[i] - p[i]) / d[i];
      let t2 = (hi[i] - p[i]) / d[i];
      if (t1 > t2) {
        const tt = t1;
        t1 = t2;
        t2 = tt;
      }
      tmin = Math.max(tmin, t1);
      tmax = Math.min(tmax, t2);
      if (tmin > tmax) return false;
    }
  }
  return tmax > 0.001 && tmin < 0.999; // intersects the segment interior
}

function hasLineOfSight(map, x1, y1, z1, x2, y2, z2) {
  for (const s of map.surfaces) {
    if (s.collide === false) continue;
    if (segmentBlockedBySurface(s, x1, y1, z1, x2, y2, z2)) return false;
  }
  return true;
}

// --- Authoritative movement step --------------------------------------------
// p: { x, z, yaw, moving, locked, stick: {id, nx, nz} | null, input: {dx, dy} }
// input: dx = strafe (-1..1), dy = forward (-1..1), camera-relative via p.yaw.
function stepPlayer(map, p, dt) {
  const inp = p.input || { dx: 0, dy: 0 };
  let dx = clamp(Number(inp.dx) || 0, -1, 1);
  let dy = clamp(Number(inp.dy) || 0, -1, 1);
  if (p.locked) {
    p.moving = false;
    return;
  }

  // World-space desired direction (camera-relative -> world via yaw).
  const sy = Math.sin(p.yaw);
  const cy = Math.cos(p.yaw);
  // Strafe must follow screen-right: facing +Z means right is -X.
  let wx = dy * sy - dx * cy;
  let wz = dy * cy + dx * sy;
  const mag = Math.hypot(wx, wz);
  p.moving = mag > 0.01;

  if (p.stick) {
    const s = map.surfaceById
      ? map.surfaceById(p.stick.id)
      : map.surfaces.find((x) => x.id === p.stick.id);
    if (!s) {
      p.stick = null;
      return;
    }
    // Normal pointing from wall toward the player.
    let nx = p.stick.nx;
    let nz = p.stick.nz;
    // Facing away from the wall.
    p.yaw = Math.atan2(nx, nz);
    // Release when input pushes away from the wall (beyond a small threshold).
    const away = wx * nx + wz * nz;
    if (mag > 0.01 && away > 0.55) {
      p.stick = null;
      // small push-off
      const push = CONST.SPEED * dt * 0.6;
      tryMove(map, p, (nx * push) / (mag || 1), (nz * push) / (mag || 1));
      return;
    }
    // Slide along tangent, clamped to the surface's extent (plus margin).
    const tx = nz;
    const tz = -nx;
    const along = clamp((wx * tx + wz * tz) / (mag > 1 ? mag : 1), -1, 1);
    if (Math.abs(along) > 0.01) {
      const step = along * CONST.SPEED * dt;
      const nxp = p.x + tx * step;
      const nzp = p.z + tz * step;
      const cx = clamp(p.x, s.x - s.hw, s.x + s.hw);
      const cz = clamp(p.z, s.z - s.hd, s.z + s.hd);
      const extX = s.hw + CONST.PLAYER_R + 0.05;
      const extZ = s.hd + CONST.PLAYER_R + 0.05;
      if (Math.abs(nxp - cx) <= extX && Math.abs(nzp - cz) <= extZ) {
        tryMove(map, p, tx * step, tz * step);
      }
    }
    // Snap flush to the wall (recompute normal side from current position).
    p.x = clamp(p.x, s.x - s.hw - CONST.PLAYER_R - 0.02, s.x + s.hw + CONST.PLAYER_R + 0.02);
    p.z = clamp(p.z, s.z - s.hd - CONST.PLAYER_R - 0.02, s.z + s.hd + CONST.PLAYER_R + 0.02);
    depenetrate(map, p);
    return;
  }

  if (p.moving) {
    if (mag > 1) {
      wx /= mag;
      wz /= mag;
    }
    tryMove(map, p, wx * CONST.SPEED * dt, wz * CONST.SPEED * dt);
  }
  depenetrate(map, p);
}

// Push a wedged player out of any surface they are penetrating (standoff
// rescue: diagonal approaches can leave the center inside the collision
// band, which blocks all axis moves). Chooses the minimum-escape direction.
function depenetrate(map, p) {
  for (const s of map.surfaces) {
    if (!surfacesCollidingAtPlayerY(s)) continue;
    const cx = clamp(p.x, s.x - s.hw, s.x + s.hw);
    const cz = clamp(p.z, s.z - s.hd, s.z + s.hd);
    let dx = p.x - cx;
    let dz = p.z - cz;
    let d = Math.hypot(dx, dz);
    if (d >= CONST.PLAYER_R) continue;
    if (d < 1e-6) {
      // Center inside the AABB: escape along the nearest face.
      const escapes = [
        { d: p.x - (s.x - s.hw) + CONST.PLAYER_R, x: -(s.x - s.hw) , z: 0 },
        { d: (s.x + s.hw) - p.x + CONST.PLAYER_R, x: (s.x + s.hw), z: 0 },
        { d: p.z - (s.z - s.hd) + CONST.PLAYER_R, x: 0, z: -(s.z - s.hd) },
        { d: (s.z + s.hd) - p.z + CONST.PLAYER_R, x: 0, z: (s.z + s.hd) },
      ];
      escapes.sort((a, b) => a.d - b.d);
      p.x = clamp(escapes[0].x, CONST.PLAYER_R, map.w - CONST.PLAYER_R);
      p.z = clamp(escapes[0].z, CONST.PLAYER_R, map.d - CONST.PLAYER_R);
      continue;
    }
    const push = (CONST.PLAYER_R - d) / d;
    p.x = clamp(p.x + dx * push, CONST.PLAYER_R, map.w - CONST.PLAYER_R);
    p.z = clamp(p.z + dz * push, CONST.PLAYER_R, map.d - CONST.PLAYER_R);
  }
}

function tryMove(map, p, mx, mz) {
  const nx = p.x + mx;
  const nz = p.z + mz;
  if (!circleHitsWorld(map, nx, p.z, CONST.PLAYER_R)) p.x = nx;
  if (!circleHitsWorld(map, p.x, nz, CONST.PLAYER_R)) p.z = nz;
  p.x = clamp(p.x, CONST.PLAYER_R, map.w - CONST.PLAYER_R);
  p.z = clamp(p.z, CONST.PLAYER_R, map.d - CONST.PLAYER_R);
}

// --- Floor color ground truth ------------------------------------------------
function floorColorAt(map, x, z) {
  let color = map.floorBase;
  for (const zone of map.floorZones || []) {
    if (zone.type === 'checker') {
      if (x >= zone.x && x <= zone.x + zone.w && z >= zone.z && z <= zone.z + zone.d) {
        const cx = Math.floor((x - zone.x) / zone.size);
        const cz = Math.floor((z - zone.z) / zone.size);
        color = (cx + cz) % 2 === 0 ? zone.c1 : zone.c2;
      }
    } else if (x >= zone.x && x <= zone.x + zone.w && z >= zone.z && z <= zone.z + zone.d) {
      color = zone.color;
    }
  }
  return color;
}

// Reference surface color for a hider: the wall directly behind them, or the
// floor beneath. Called server-side on lock_pose (and client-side for hints).
function referenceColorAt(map, p) {
  const backYaw = p.yaw + Math.PI;
  const hit = raycastXZ(map, p.x, p.z, Math.sin(backYaw), Math.cos(backYaw), 1.8, 0.05);
  if (hit && hit.s && hit.s.color) return hit.s.color;
  return floorColorAt(map, p.x, p.z);
}

// --- Lighting zones ----------------------------------------------------------
function lightIntensityAt(map, x, z) {
  const def = (map.light && map.light.defaultIntensity) != null ? map.light.defaultIntensity : 1;
  let v = def;
  for (const zone of map.lightZones || []) {
    if (
      x >= zone.x - zone.hw && x <= zone.x + zone.hw &&
      z >= zone.z - zone.hd && z <= zone.z + zone.hd
    ) {
      v = zone.intensity;
      break;
    }
  }
  return v;
}

// Spawns that don't collide with anything.
function findSpawns(map, count) {
  const out = [];
  let attempts = 0;
  while (out.length < count && attempts < 800) {
    attempts++;
    const x = 1.5 + Math.random() * (map.w - 3);
    const z = 1.5 + Math.random() * (map.d - 3);
    if (!circleHitsWorld(map, x, z, CONST.PLAYER_R + 0.25)) out.push({ x, z });
  }
  while (out.length < count) out.push({ x: map.w / 2, z: map.d / 2 });
  return out;
}
  return {
    CONST,
    clamp,
    circleHitsWorld,
    raycastXZ,
    findStickSurface,
    hasLineOfSight,
    segmentBlockedBySurface,
    stepPlayer,
    floorColorAt,
    referenceColorAt,
    lightIntensityAt,
    findSpawns,
  };
});