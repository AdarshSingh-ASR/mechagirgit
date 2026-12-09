'use strict';

/*
 * Chameleon Hide 3D — Three.js world builder.
 * Builds a scene from server map data (mirrored ground truth), and creates
 * capsule-ish humanoid characters whose skin is a single UV-mapped
 * CanvasTexture (one region rectangle per body part), per the paint spec.
 */

import * as THREE from '/vendor/three.module.js';

// UV region rectangles on the shared 512x512 skin canvas (non-overlapping).
export const SKIN_SIZE = 512;
export const UV_REGIONS = {
  head: { x: 192, y: 16, w: 128, h: 128 },
  torso: { x: 160, y: 160, w: 192, h: 192 },
  armL: { x: 0, y: 160, w: 152, h: 152 },
  armR: { x: 360, y: 160, w: 152, h: 152 },
  legL: { x: 56, y: 368, w: 190, h: 140 },
  legR: { x: 264, y: 368, w: 190, h: 140 },
};

// ---------------------------------------------------------------------------
// Scene
// ---------------------------------------------------------------------------
export function buildScene(map) {
  const scene = new THREE.Scene();
  const L = map.light || {};
  scene.background = new THREE.Color(L.dirColor || 0x223);
  scene.fog = new THREE.Fog(new THREE.Color(L.dirColor || 0x223).multiplyScalar(0.9), 30, 80);

  scene.add(new THREE.AmbientLight(L.ambient || 0xffffff, L.ambientI != null ? L.ambientI : 0.5));
  scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 0.25));

  const dir = new THREE.DirectionalLight(L.dirColor || 0xffffff, L.dirI != null ? L.dirI : 0.8);
  dir.position.set(map.w * 0.4, 18, map.d * 0.2);
  dir.castShadow = true;
  dir.shadow.mapSize.set(2048, 2048);
  dir.shadow.camera.left = -map.w / 2;
  dir.shadow.camera.right = map.w / 2;
  dir.shadow.camera.top = map.d / 2;
  dir.shadow.camera.bottom = -map.d / 2;
  dir.shadow.camera.far = 60;
  scene.add(dir);

  for (const pt of map.points || []) {
    const pl = new THREE.PointLight(pt.color, pt.i, pt.dist, 1.6);
    pl.position.set(pt.x, pt.y, pt.z);
    scene.add(pl);
  }

  const mapGroup = new THREE.Group();
  scene.add(mapGroup);
  buildFloor(map, mapGroup);
  buildSurfaces(map, mapGroup);
  if (map.ceiling) {
    const ceil = new THREE.Mesh(
      new THREE.PlaneGeometry(map.w, map.d),
      new THREE.MeshStandardMaterial({ color: map.ceiling.color, roughness: 0.95 })
    );
    ceil.rotation.x = Math.PI / 2;
    ceil.position.set(map.w / 2, map.ceiling.y, map.d / 2);
    mapGroup.add(ceil);
  }
  return { scene, mapGroup };
}

function buildFloor(map, group) {
  // Base floor
  const base = new THREE.Mesh(
    new THREE.PlaneGeometry(map.w, map.d),
    new THREE.MeshStandardMaterial({ color: map.floorBase, roughness: 0.92 })
  );
  base.rotation.x = -Math.PI / 2;
  base.position.set(map.w / 2, 0, map.d / 2);
  base.receiveShadow = true;
  base.userData.sample = { type: 'flat', color: map.floorBase };
  group.add(base);

  // Floor zones (flat color overlays), checker becomes a canvas texture.
  let zi = 0;
  for (const zone of map.floorZones || []) {
    const y = 0.005 + zi * 0.002;
    zi++;
    let mesh;
    if (zone.type === 'checker') {
      const cvs = document.createElement('canvas');
      cvs.width = Math.ceil(zone.w / zone.size) * 8;
      cvs.height = Math.ceil(zone.d / zone.size) * 8;
      const c = cvs.getContext('2d');
      const cw = cvs.width / Math.ceil(zone.w / zone.size);
      const ch = cvs.height / Math.ceil(zone.d / zone.size);
      const nx = Math.ceil(zone.w / zone.size);
      const nz = Math.ceil(zone.d / zone.size);
      for (let ix = 0; ix < nx; ix++) {
        for (let iz = 0; iz < nz; iz++) {
          c.fillStyle = (ix + iz) % 2 === 0 ? zone.c1 : zone.c2;
          c.fillRect(ix * cw, iz * ch, cw + 1, ch + 1);
        }
      }
      const tex = new THREE.CanvasTexture(cvs);
      tex.colorSpace = THREE.SRGBColorSpace;
      mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(zone.w, zone.d),
        new THREE.MeshStandardMaterial({ map: tex, roughness: 0.9 })
      );
      mesh.userData.sample = { type: 'canvas', canvas: cvs };
    } else {
      mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(zone.w, zone.d),
        new THREE.MeshStandardMaterial({ color: zone.color, roughness: 0.9 })
      );
      mesh.userData.sample = { type: 'flat', color: zone.color };
    }
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(zone.x + zone.w / 2, y, zone.z + zone.d / 2);
    mesh.receiveShadow = true;
    group.add(mesh);
  }
}

function buildSurfaces(map, group) {
  for (const s of map.surfaces) {
    let geo;
    if (s.shape === 'cyl') {
      geo = new THREE.CylinderGeometry(s.hw, s.hw, s.h, 14);
    } else {
      geo = new THREE.BoxGeometry(s.hw * 2, s.h, s.hd * 2);
    }
    const mat = new THREE.MeshStandardMaterial({ color: s.color, roughness: 0.85 });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(s.x, s.y0 + s.h / 2, s.z);
    mesh.castShadow = s.collide !== false;
    mesh.receiveShadow = true;
    mesh.userData.sample = { type: 'flat', color: s.color, surfaceId: s.id };
    group.add(mesh);
  }
}

// ---------------------------------------------------------------------------
// Character: 6 box parts, one shared UV CanvasTexture
// ---------------------------------------------------------------------------
export function createCharacter(isSeeker) {
  const canvas = document.createElement('canvas');
  canvas.width = SKIN_SIZE;
  canvas.height = SKIN_SIZE;
  const ctx = canvas.getContext('2d');
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;

  const group = new THREE.Group();

  const mk = (w, h, d, region, x, y, z) => {
    const geo = new THREE.BoxGeometry(w, h, d);
    remapUV(geo, UV_REGIONS[region]);
    const mat = new THREE.MeshStandardMaterial({ map: texture, roughness: 0.7 });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    group.add(mesh);
    return mesh;
  };

  // Facing +Z (forward = (sin yaw, 0, cos yaw) with group.rotation.y = yaw).
  const head = mk(0.36, 0.34, 0.36, 'head', 0, 1.56, 0.04);
  const torso = mk(0.5, 0.6, 0.28, 'torso', 0, 1.06, 0);
  const armL = mk(0.13, 0.52, 0.15, 'armL', -0.33, 1.05, 0);
  const armR = mk(0.13, 0.52, 0.15, 'armR', 0.33, 1.05, 0);
  const legL = mk(0.17, 0.74, 0.19, 'legL', -0.13, 0.38, 0);
  const legR = mk(0.17, 0.74, 0.19, 'legR', 0.13, 0.38, 0);

  const character = {
    group,
    canvas,
    ctx,
    texture,
    setRegion(region, hex) {
      const r = UV_REGIONS[region];
      character.ctx.fillStyle = hex;
      character.ctx.fillRect(r.x, r.y, r.w, r.h);
      texture.needsUpdate = true;
    },
    setAll(hex) {
      for (const region of Object.keys(UV_REGIONS)) character.setRegion(region, hex);
    },
    head,
    torso,
  };
  character.setAll('#f5f5f5');
  if (isSeeker) character.setAll('#e63946');
  return character;
}

// Remap all UVs of a box into a region rectangle so the part samples the
// region rect of the shared skin canvas.
function remapUV(geo, r) {
  const uv = geo.attributes.uv;
  for (let i = 0; i < uv.count; i++) {
    const u = uv.getX(i);
    const v = uv.getY(i);
    uv.setXY(i, (r.x + u * r.w) / SKIN_SIZE, 1 - (r.y + (1 - v) * r.h) / SKIN_SIZE);
  }
  uv.needsUpdate = true;
}

// ---------------------------------------------------------------------------
// Vision cone mesh (apex at origin, extends +Z)
// ---------------------------------------------------------------------------
export function makeConeMesh(range, halfAngle) {
  const radius = Math.tan(halfAngle) * range;
  const geo = new THREE.ConeGeometry(radius, range, 32, 1, true);
  geo.translate(0, -range / 2, 0);
  geo.rotateX(-Math.PI / 2); // apex at origin, opens toward +Z
  const mat = new THREE.MeshBasicMaterial({
    color: 0xff5544,
    transparent: true,
    opacity: 0.1,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  return new THREE.Mesh(geo, mat);
}

// Sample a color from a map mesh hit (flat color or canvas texture pixel).
export function sampleHitColor(hit) {
  const sample = hit.object.userData.sample;
  if (!sample) return null;
  if (sample.type === 'flat') return sample.color;
  if (sample.type === 'canvas' && hit.uv) {
    const c = sample.canvas;
    const px = Math.floor(hit.uv.x * (c.width - 1));
    const py = Math.floor((1 - hit.uv.y) * (c.height - 1));
    const d = c.getContext('2d').getImageData(px, py, 1, 1).data;
    return (
      '#' +
      [d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, '0')).join('')
    );
  }
  return sample.color || null;
}
