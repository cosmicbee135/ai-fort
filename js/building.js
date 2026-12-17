import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { GRID, PLAYER, EDIT } from './config.js';
import { getSlot, isSupported, unstableKeys } from './grid.js';
import { buildShape, defaultState, statesEqual, THICK, ROOF_HEIGHT } from './shapes.js';

// Grid metrics, re-exported for anything that still imports them from here.
export const GRID_SIZE = GRID.x;
export const GRID_HEIGHT = GRID.y;
export const PIECE_THICKNESS = THICK;
export const PIECE_TYPES = ['wall', 'floor', 'ramp', 'roof'];

const KEYS = { KeyZ: 'wall', KeyX: 'floor', KeyC: 'ramp', KeyV: 'roof' };
const PIECE_HEALTH = { wall: 150, floor: 140, ramp: 140, roof: 140 };
const COLORS = { wall: 0xb98a55, floor: 0x9d7a4e, ramp: 0xa9824f, roof: 0x8f5b45 }; // particle colours
const TINTS = { wall: 0xffffff, floor: 0xe6d2b5, ramp: 0xf2dcc0, roof: 0xd99a6a };  // material tints over the plank texture
const BLUEPRINT_VALID_COLOR = 0x3fa9ff;
const BLUEPRINT_BLOCKED_COLOR = 0xff4a4a;
const IDENTITY = { x: 0, y: 0, z: 0, w: 1 };
const handleOf = (hit) => hit.collider?.handle ?? hit.colliderHandle;

/** Small deterministic PRNG (LCG) so procedural textures look identical every load. */
function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * Procedural wood-plank texture drawn on a canvas (no image files needed).
 * Horizontal planks with tone variation, grain streaks, seams, butt joints and a frame border.
 */
function createPlankTexture(baseColor, seamColor, seed) {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const rand = seededRandom(seed);

  ctx.fillStyle = baseColor;
  ctx.fillRect(0, 0, size, size);

  const plankCount = 4;
  const plankHeight = size / plankCount;
  for (let p = 0; p < plankCount; p++) {
    const y = p * plankHeight;

    // Slightly darken each plank by a random amount so they read as separate boards.
    ctx.fillStyle = `rgba(0, 0, 0, ${0.04 + rand() * 0.12})`;
    ctx.fillRect(0, y, size, plankHeight);

    // Wavy grain streaks drawn with bezier curves.
    for (let g = 0; g < 18; g++) {
      ctx.strokeStyle = `rgba(60, 30, 10, ${0.05 + rand() * 0.12})`;
      ctx.lineWidth = 1 + rand() * 1.5;
      const gy = y + rand() * plankHeight;
      ctx.beginPath();
      ctx.moveTo(0, gy);
      ctx.bezierCurveTo(
        size * 0.33,
        gy + (rand() - 0.5) * 6,
        size * 0.66,
        gy + (rand() - 0.5) * 6,
        size,
        gy + (rand() - 0.5) * 4
      );
      ctx.stroke();
    }

    // Seam line between planks and one vertical butt joint per plank.
    ctx.fillStyle = seamColor;
    ctx.fillRect(0, y, size, 3);
    ctx.fillRect(Math.floor(rand() * (size - 3)), y, 3, plankHeight);
  }

  // Thick frame border so piece edges are visible even when pieces are adjacent.
  ctx.strokeStyle = seamColor;
  ctx.lineWidth = 8;
  ctx.strokeRect(0, 0, size, size);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = 4;
  return texture;
}

// ---- conversion helpers: pure shape data -> Three.js / Rapier objects ----
function toGeometry(shape) {
  const pos = shape.positions;
  const uv = new Float32Array((pos.length / 3) * 2);
  // Box-style UVs so the plank texture follows each face: project along the face's dominant axis,
  // one texture tile per 4 m, centred so tile borders land on the piece edges.
  for (let i = 0; i < pos.length; i += 9) {
    const ux = pos[i + 3] - pos[i], uy = pos[i + 4] - pos[i + 1], uz = pos[i + 5] - pos[i + 2];
    const vx = pos[i + 6] - pos[i], vy = pos[i + 7] - pos[i + 1], vz = pos[i + 8] - pos[i + 2];
    const nx = Math.abs(uy * vz - uz * vy), ny = Math.abs(uz * vx - ux * vz), nz = Math.abs(ux * vy - uy * vx);
    for (let k = 0; k < 3; k++) {
      const x = pos[i + k * 3], y = pos[i + k * 3 + 1], z = pos[i + k * 3 + 2];
      let u, w;
      if (ny >= nx && ny >= nz) { u = x; w = z; } else if (nx >= nz) { u = z; w = y; } else { u = x; w = y; }
      const j = (i / 3 + k) * 2;
      uv[j] = u / GRID.x + 0.5;
      uv[j + 1] = w / GRID.x + 0.5;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.computeVertexNormals(); // non-indexed, so every triangle is flat shaded
  return g;
}
const toFaces = (faces) => faces.map((f) => ({
  points: f.points.map((p) => new THREE.Vector3(...p)), normal: new THREE.Vector3(...f.normal),
}));
function colliderDescs(shape) {
  const out = [];
  for (const c of shape.colliders) {
    let desc;
    if (c.kind === 'cuboid') {
      desc = RAPIER.ColliderDesc.cuboid(...c.half).setTranslation(...c.pos);
      if (c.quat) desc.setRotation({ x: c.quat[0], y: c.quat[1], z: c.quat[2], w: c.quat[3] });
    } else desc = RAPIER.ColliderDesc.convexHull(c.points);
    if (desc) out.push(desc);
  }
  return out;
}

export class BuildingSystem {
  constructor(scene, world, player, view, effects) {
    Object.assign(this, { scene, world, player, view, effects });
    this.active = false;
    this.type = 'wall';
    this.turn = 0;
    this.cooldown = 0;

    this.pieces = new Map();   // collider handle -> piece (every collider of a piece points at it)
    this.slots = new Map();    // grid key -> piece
    this.flashing = new Set(); // pieces playing the white edit pulse
    this.collapsing = new Map(); // piece -> seconds until an unsupported piece breaks

    // Shared geometry, faces and materials, one set per piece type.
    const plankTexture = createPlankTexture('#b07a45', '#5a3a1c', 1337);
    this.defs = {};
    for (const type of PIECE_TYPES) {
      const shape = buildShape(type, defaultState(type));
      const geometry = toGeometry(shape);
      this.defs[type] = {
        type, shape, geometry, faces: toFaces(shape.faces),
        color: COLORS[type], tint: TINTS[type],
        material: new THREE.MeshStandardMaterial({
          map: plankTexture, color: TINTS[type], roughness: 0.88, side: THREE.DoubleSide, // double sided: roofs are hollow
        }),
      };
    }

    this.preview = new THREE.Mesh(this.defs.wall.geometry, new THREE.MeshBasicMaterial({
      color: BLUEPRINT_VALID_COLOR, transparent: true, opacity: 0.35, depthWrite: false, side: THREE.DoubleSide,
    }));
    this.preview.renderOrder = 10;
    this.preview.visible = false;
    scene.add(this.preview);
  }

  get selectedType() { return this.type; }

  get rotationDegrees() { return this.turn * 90; }

  setActive(on) {
    this.active = on;
    this.preview.visible = false;
    this.cooldown = 0;
  }

  /** Ray from the middle of the screen, started level with the player so nothing behind them is hit. */
  aimRay() {
    const { camera } = this.view;
    const dir = camera.getWorldDirection(new THREE.Vector3());
    const start = Math.max(0, this.player.eyePosition().sub(camera.position).dot(dir));
    return { origin: camera.position.clone().addScaledVector(dir, start), dir };
  }

  /** The slot the player is currently looking at. */
  currentSlot() {
    const { yaw, pitch } = this.view;
    const { origin, dir } = this.aimRay();
    const hit = this.world.castRay(new RAPIER.Ray(origin, dir), 7, true, undefined, undefined, this.player.collider);
    const reach = hit ? Math.max(0, (hit.timeOfImpact ?? hit.toi) - 0.1) : 5;
    const aim = origin.addScaledVector(dir, reach);
    return getSlot(this.type, this.player.feet, yaw, pitch, aim, this.turn, (k) => this.slots.has(k));
  }

  /** The built piece under the crosshair within `range` metres, or null. */
  pickPiece(range) {
    const { origin, dir } = this.aimRay();
    const hit = this.world.castRayAndGetNormal(
      new RAPIER.Ray(origin, dir), range, true, undefined, undefined, this.player.collider,
    );
    return (hit && this.pieces.get(handleOf(hit))) || null;
  }

  /** Z/X/C/V pick a piece. Returns true if one was pressed (the caller then enters build mode). */
  handleSelectKeys(input) {
    let picked = false;
    for (const [code, type] of Object.entries(KEYS)) {
      if (input.consume(code)) { this.type = type; picked = true; }
    }
    return picked;
  }

  /** Fixed step while in build mode. */
  step(input, dt) {
    if (input.consume('KeyR')) this.turn = (this.turn + 1) % 4;

    const slot = this.currentSlot();
    this.preview.geometry = this.defs[this.type].geometry;
    this.preview.position.copy(slot.position);
    this.preview.rotation.y = slot.rotationY;
    const free = !this.slots.has(slot.key);
    const supported = this.isSupported(slot.key);
    this.preview.visible = free;
    this.preview.material.color.setHex(supported ? BLUEPRINT_VALID_COLOR : BLUEPRINT_BLOCKED_COLOR); // red = nothing to build on

    this.cooldown -= dt;
    if (input.down('Mouse0') && this.cooldown <= 0 && free && supported) {
      if (this.place(this.type, slot)) this.cooldown = 0.05;
    }
  }

  /** Direction the ramp in this cell rises toward, or null if there is no ramp. */
  rampDir(i, j, level) {
    const piece = this.slots.get(`c:${i}:${j}:${level}`);
    if (!piece || piece.type !== 'ramp') return null;
    const k = ((Math.round(piece.rotationY / (Math.PI / 2)) % 4) + 4) % 4;
    return [{ x: 0, z: -1 }, { x: -1, z: 0 }, { x: 0, z: 1 }, { x: 1, z: 0 }][k];
  }

  /** Pieces above the ground must rest on something already built. */
  isSupported(key) {
    return isSupported(key, (k) => this.slots.has(k), (i, j, l) => this.rampDir(i, j, l));
  }

  /** Height of a piece surface above its base at the player's position. */
  surfaceHeight(type, slot) {
    const dx = this.player.feet.x - slot.position.x;
    const dz = this.player.feet.z - slot.position.z;
    if (type === 'floor') return THICK / 2;
    if (type === 'ramp') {
      const localZ = dx * Math.sin(slot.rotationY) + dz * Math.cos(slot.rotationY);
      return THREE.MathUtils.clamp(((GRID.z / 2 - localZ) / GRID.z) * GRID.y, 0, GRID.y);
    }
    return ROOF_HEIGHT * Math.max(0, 1 - Math.max(Math.abs(dx), Math.abs(dz)) / (GRID.x / 2));
  }

  /** True if the player's capsule (feet raised by `lift`) overlaps any of these colliders. */
  overlapsPlayer(colliders, lift = 0) {
    const p = this.player;
    const shape = new RAPIER.Capsule(p.height / 2 - PLAYER.radius, PLAYER.radius);
    const centre = { x: p.feet.x, y: p.feet.y + lift + p.height / 2, z: p.feet.z };
    return colliders.some((c) => c.intersectsShape(shape, centre, IDENTITY));
  }

  place(type, slot) {
    const def = this.defs[type];
    const yawQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), slot.rotationY);
    const body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setTranslation(slot.position.x, slot.position.y, slot.position.z)
        .setRotation(yawQuat),
    );
    const colliders = colliderDescs(def.shape).map((d) => this.world.createCollider(d, body));

    // Don't trap the player inside a new piece. Floors, ramps and roofs lift them instead.
    if (this.overlapsPlayer(colliders)) {
      const top = slot.position.y + this.surfaceHeight(type, slot) + 0.12;
      const lift = top - this.player.feet.y;
      if (type === 'wall' || lift < 0 || lift > ROOF_HEIGHT + 0.3) {
        this.world.removeRigidBody(body);
        return false;
      }
      this.player.teleportY(top);
    }

    const mesh = new THREE.Mesh(def.geometry, def.material);
    mesh.position.copy(slot.position);
    mesh.rotation.y = slot.rotationY;
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.updateMatrixWorld();
    this.scene.add(mesh);

    const piece = {
      type, key: slot.key, mesh, body, def, colliders,
      state: defaultState(type), rotationY: slot.rotationY, faces: def.faces,
      ownGeometry: null,
      maxHealth: PIECE_HEALTH[type], currentHealth: PIECE_HEALTH[type], material: null, flash: 0, dead: false,
    };
    colliders.forEach((c) => this.pieces.set(c.handle, piece));
    piece.base = mesh.position.clone();
    this.slots.set(slot.key, piece);
    this.checkSupport(); // a new piece can rescue pieces that were about to collapse
    return true;
  }

  /**
   * Rebuild a piece for a new edit state: new mesh geometry, new compound collider, same health.
   * Returns false (and changes nothing) if the player is wedged where the new shape would be.
   */
  applyEdit(piece, state, rotationY = piece.rotationY) {
    const isDefault = statesEqual(state, defaultState(piece.type));
    const shape = isDefault ? piece.def.shape : buildShape(piece.type, state);
    const oldRotation = piece.rotationY;

    if (rotationY !== oldRotation) {
      piece.body.setRotation(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rotationY), true);
    }
    const fresh = colliderDescs(shape).map((d) => this.world.createCollider(d, piece.body));
    this.world.updateSceneQueries?.();

    // If the new shape (a rotated ramp, a raised roof corner) overlaps the player, lift them onto it.
    if (this.overlapsPlayer(fresh)) {
      let lift = 0.1;
      while (lift <= 3.3 && this.overlapsPlayer(fresh, lift)) lift += 0.1;
      if (lift > 3.3) {
        fresh.forEach((c) => this.world.removeCollider(c, true));
        piece.body.setRotation(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), oldRotation), true);
        return false;
      }
      this.player.teleportY(this.player.feet.y + lift + 0.05);
    }

    // Swap colliders.
    piece.colliders.forEach((c) => { this.pieces.delete(c.handle); this.world.removeCollider(c, true); });
    piece.colliders = fresh;
    fresh.forEach((c) => this.pieces.set(c.handle, piece));

    // Swap the mesh geometry; shared default geometry is never disposed.
    piece.ownGeometry?.dispose();
    piece.ownGeometry = null;
    if (isDefault) {
      piece.mesh.geometry = piece.def.geometry;
      piece.faces = piece.def.faces;
    } else {
      piece.ownGeometry = piece.mesh.geometry = toGeometry(shape);
      piece.faces = toFaces(shape.faces);
    }
    piece.state = state;
    piece.rotationY = rotationY;
    piece.mesh.rotation.y = rotationY;
    piece.mesh.updateMatrixWorld(true);

    this.flashPiece(piece);
    this.onEdit?.(piece);
    return true;
  }

  flashPiece(piece) {
    if (!piece.material) piece.mesh.material = piece.material = piece.def.material.clone();
    piece.flash = EDIT.flash;
    this.flashing.add(piece);
  }

  /** Per-frame: fade the white edit pulse. */
  update(dt) {
    for (const piece of this.flashing) {
      piece.flash -= dt;
      piece.material.emissive.setScalar(Math.max(0, piece.flash / EDIT.flash));
      if (piece.flash <= 0) this.flashing.delete(piece);
    }
    // Unsupported pieces shake for a moment, then break.
    for (const [piece, left] of this.collapsing) {
      if (piece.dead) { this.collapsing.delete(piece); continue; }
      if (left - dt <= 0) { this.collapsing.delete(piece); this.destroy(piece); continue; }
      this.collapsing.set(piece, left - dt);
      piece.mesh.position.set(
        piece.base.x + (Math.random() - 0.5) * 0.07, piece.base.y, piece.base.z + (Math.random() - 0.5) * 0.07,
      );
    }
  }

  /**
   * Find every piece that is no longer connected to the ground and schedule it to break.
   * Pieces that were scheduled but are supported again (something new was built) are rescued.
   */
  checkSupport() {
    const unstable = new Set(
      unstableKeys([...this.slots.keys()], (i, j, l) => this.rampDir(i, j, l)).map((k) => this.slots.get(k)),
    );
    for (const piece of [...this.collapsing.keys()]) {
      if (unstable.has(piece)) continue;
      this.collapsing.delete(piece);
      piece.mesh.position.copy(piece.base);
    }
    for (const piece of unstable) {
      if (!this.collapsing.has(piece)) this.collapsing.set(piece, 0.25 + Math.random() * 0.35);
    }
  }

  /** Apply damage to the piece with this collider handle. Returns true if it was destroyed. */
  damage(handle, amount, point) {
    const piece = this.pieces.get(handle);
    if (!piece) return false;
    piece.currentHealth -= amount;
    this.effects.burst(point, piece.def.color, 6);
    if (piece.currentHealth <= 0) {
      this.destroy(piece);
      return true;
    }
    // Clone the shared material only once a piece is first damaged.
    if (!piece.material) piece.mesh.material = piece.material = piece.def.material.clone();
    const health = piece.currentHealth / piece.maxHealth;
    piece.material.color.setHex(piece.def.tint).multiplyScalar(0.25 + 0.75 * health);
    return false;
  }

  destroy(piece) {
    this.effects.burst(piece.mesh.position.clone().setY(piece.mesh.position.y + 1), piece.def.color, 30);
    piece.dead = true;
    this.onDestroy?.(piece);
    this.scene.remove(piece.mesh);
    this.flashing.delete(piece);
    this.collapsing.delete(piece);
    piece.material?.dispose(); // base geometry and material are shared, so they stay
    piece.ownGeometry?.dispose();
    piece.colliders.forEach((c) => this.pieces.delete(c.handle));
    this.world.removeRigidBody(piece.body); // also removes every collider
    this.slots.delete(piece.key);
    this.checkSupport(); // whatever rested on this piece may now be floating
  }
}
