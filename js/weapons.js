import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { SHOTGUN_PATTERN } from './grid.js';

const DEG = Math.PI / 180;
const WEAK_RADIUS = 0.35;
const handleOf = (hit) => hit.collider?.handle ?? hit.colliderHandle;

/**
 * Combat on top of the Inventory: camera-centre hitscan with bullet tracers, weapon bloom,
 * the harvesting-tool swing with glowing weak-points, pullout times and damage to builds.
 * The Inventory still owns ammo, reloading and consumables.
 */
export class CombatSystem {
  constructor(scene, world, player, view, building, effects, inventory, health, crosshair) {
    Object.assign(this, { scene, world, player, view, building, effects, inventory, health, crosshair });
    this.cooldown = 0;       // seconds until the held item can act again (fire rate, pullout time)
    this.bloom = 0;          // 0..1, grows with sustained rifle fire
    this.spread = 0;         // current cone half-angle in radians (drives the crosshair)
    this.hitTimer = 0;
    this.lastSelected = inventory.selected;

    // One weak-point marker, shown on the piece last hit with the harvesting tool.
    this.weak = new THREE.Group();
    const material = new THREE.MeshBasicMaterial({ color: 0x6ff6ff, side: THREE.DoubleSide, toneMapped: false });
    this.weak.add(
      new THREE.Mesh(new THREE.RingGeometry(WEAK_RADIUS - 0.08, WEAK_RADIUS, 32), material),
      new THREE.Mesh(new THREE.CircleGeometry(0.09, 16), material),
    );
    this.weakPiece = null;
    building.onDestroy = (piece) => { if (piece === this.weakPiece) this.clearWeakPoint(); };
    building.onEdit = (piece) => { if (piece === this.weakPiece) this.clearWeakPoint(); };
  }

  /** Called when the held item is brought back from build mode: it has to be pulled out again. */
  onEquip() {
    const def = this.inventory.currentDef;
    this.cooldown = Math.max(this.cooldown, def?.draw ?? 0.15);
    this.bloom = 0;
  }

  clearWeakPoint() {
    this.weak.removeFromParent();
    this.weakPiece = null;
  }

  computeSpread(def, aiming) {
    if (!def || def.kind !== 'gun') return 0;
    const p = this.player;
    let deg = aiming ? def.adsSpread : def.hipSpread;
    if (Math.hypot(p.velocity.x, p.velocity.z) > 0.5) deg *= 1.5; // moving
    if (!p.grounded) deg *= 2;                                    // jumping or falling
    if (p.crouched) deg *= 0.6;                                   // crouching tightens it
    return (deg + this.bloom * def.bloomSpread) * DEG;
  }

  /** Per-frame combat update while in combat mode. */
  update(input, dt, aiming) {
    const inv = this.inventory;
    const def = inv.currentDef;
    this.cooldown = Math.max(this.cooldown - dt, -dt); // carry the remainder so fire rates stay accurate
    this.bloom *= Math.exp(-4 * dt);
    this.hitTimer = Math.max(0, this.hitTimer - dt);

    if (inv.selected !== this.lastSelected) { // switched item: pullout time
      this.lastSelected = inv.selected;
      this.cooldown = Math.max(this.cooldown, def?.draw ?? 0.15);
      this.bloom = 0;
      this.clearWeakPoint();
    }
    this.spread = this.computeSpread(def, aiming);

    if (input.consume('KeyR')) inv.startReload();
    if (!def) return;
    if (def.kind === 'gun' && !inv.reloading && inv.currentEntry.mag <= 0) inv.startReload();

    const clicked = input.consume('Mouse0'); // catches a click pressed and released between frames
    if (!clicked && !input.down('Mouse0')) return;
    if (def.kind === 'consumable') { if (clicked) inv.startChannel(this.health); return; }
    if (this.cooldown > 0 || inv.reloading) return;

    if (def.kind === 'melee') {
      this.cooldown += def.fireInterval;
      this.swingPickaxe(def);
    } else if (def.kind === 'gun' && inv.currentEntry.mag > 0) {
      this.cooldown += def.fireInterval;
      this.shoot(def, aiming);
    }
  }

  castRay(origin, dir, range) {
    const hit = this.world.castRayAndGetNormal(
      new RAPIER.Ray(origin, dir), range, true, undefined, undefined, this.player.collider,
    );
    if (!hit) return null;
    const distance = hit.timeOfImpact ?? hit.toi;
    return {
      handle: handleOf(hit),
      point: new THREE.Vector3().copy(origin).addScaledVector(dir, distance),
      normal: new THREE.Vector3().copy(hit.normal),
    };
  }

  /** World point under the crosshair for a ray deviated by (sx, sy) radians. */
  aimPoint(sx = 0, sy = 0, range = 400) {
    const camera = this.view.camera;
    const dir = new THREE.Vector3(Math.tan(sx), Math.tan(sy), -1).normalize().applyQuaternion(camera.quaternion);
    // Skip the stretch between the camera and the player.
    const start = Math.max(0, this.player.eyePosition().sub(camera.position).dot(dir));
    const origin = camera.position.clone().addScaledVector(dir, start);
    return this.castRay(origin, dir, range)?.point ?? origin.addScaledVector(dir, range);
  }

  /** Trace from the player's chest to the crosshair target, so cover really blocks shots. */
  traceTo(target, range) {
    const origin = this.player.eyePosition();
    origin.y -= 0.2;
    const dir = target.clone().sub(origin);
    const distance = dir.length();
    dir.normalize();
    const reach = Math.min(distance + 0.1, range);
    return this.castRay(origin, dir, reach)
      ?? { handle: null, point: origin.addScaledVector(dir, Math.min(distance, range)), normal: null };
  }

  shoot(def, aiming) {
    this.inventory.consumeRound();
    this.view.camera.updateMatrixWorld();
    const muzzle = this.player.getMuzzlePosition(new THREE.Vector3(), this.view.yaw);

    let offsets;
    if (def.pellets > 1) {
      // Fixed pellet pattern inside a cone: tighter when aiming.
      const cone = (aiming ? def.adsSpread : def.hipSpread) * DEG;
      offsets = SHOTGUN_PATTERN.slice(0, def.pellets).map(([x, y]) => [x * cone, y * cone]);
    } else {
      const angle = Math.random() * Math.PI * 2;
      const radius = Math.sqrt(Math.random()) * this.spread;
      offsets = [[Math.cos(angle) * radius, Math.sin(angle) * radius]];
      this.bloom = Math.min(1, this.bloom + def.bloomPerShot);
    }

    // Trace every pellet first, then apply damage, so one blast can't pass through a wall it breaks.
    const hits = offsets.map(([x, y]) => this.traceTo(this.aimPoint(x, y, def.range), def.range));
    const totals = new Map();
    for (const hit of hits) {
      this.effects.tracer(muzzle, hit.point);
      if (this.building.pieces.has(hit.handle)) {
        const total = totals.get(hit.handle) ?? { amount: 0, point: hit.point };
        total.amount += def.damage;
        totals.set(hit.handle, total);
      } else if (hit.handle !== null) {
        this.effects.burst(hit.point, 0x8c8c8c, 3);
      }
    }
    for (const [handle, { amount, point }] of totals) {
      this.building.damage(handle, amount, point);
      this.hitTimer = 0.12;
    }
  }

  swingPickaxe(def) {
    this.player.swing();
    this.view.camera.updateMatrixWorld();
    const hit = this.traceTo(this.aimPoint(0, 0, def.range), def.range);
    if (hit.handle === null) return;
    const piece = this.building.pieces.get(hit.handle);
    if (!piece) { this.effects.burst(hit.point, 0x8c8c8c, 4); return; }

    const critical = piece === this.weakPiece
      && this.weak.getWorldPosition(new THREE.Vector3()).distanceTo(hit.point) <= WEAK_RADIUS + 0.03;
    if (critical) this.effects.burst(hit.point, 0x6ff6ff, 14);

    const destroyed = this.building.damage(hit.handle, def.damage * (critical ? 2 : 1), hit.point);
    this.hitTimer = 0.12;
    // Spawn on first contact, move after a critical, otherwise leave it where it is.
    if (!destroyed && (critical || piece !== this.weakPiece)) this.placeWeakPoint(piece, hit);
  }

  /** Random spot on the face that was struck, kept close enough to reach. */
  placeWeakPoint(piece, hit) {
    const local = piece.mesh.worldToLocal(hit.point.clone());
    const normal = hit.normal.clone().applyQuaternion(piece.mesh.quaternion.clone().invert());
    const score = (f) => f.normal.dot(normal) - Math.abs(local.clone().sub(f.points[0]).dot(f.normal));
    const face = piece.faces.reduce((a, b) => (score(b) > score(a) ? b : a));

    const centre = face.points.reduce((s, p) => s.add(p), new THREE.Vector3()).divideScalar(face.points.length);
    const sample = () => {
      // Random point in one triangle of the face, then pulled in from the edges.
      const k = 1 + Math.floor(Math.random() * (face.points.length - 2));
      let a = Math.random(), b = Math.random();
      if (a + b > 1) { a = 1 - a; b = 1 - b; }
      const origin = face.points[0];
      return origin.clone()
        .addScaledVector(face.points[k].clone().sub(origin), a)
        .addScaledVector(face.points[k + 1].clone().sub(origin), b)
        .lerp(centre, 0.2);
    };
    let spot = sample();
    let best = Infinity;
    for (let i = 0; i < 30; i++) {
      const candidate = sample();
      const error = Math.abs(candidate.distanceTo(local) - 0.9);
      if (error < best) { best = error; spot = candidate; }
    }
    this.weak.position.copy(spot).addScaledVector(face.normal, 0.02);
    this.weak.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), face.normal);
    piece.mesh.add(this.weak);
    this.weakPiece = piece;
    this.weak.updateMatrixWorld(true);
  }

  /** Per-frame cosmetics: crosshair spread and hit marker, weak-point pulse. */
  render(dt, camera, buildOrEdit) {
    this.weak.scale.setScalar(1 + Math.sin(performance.now() / 120) * 0.05);
    if (!this.crosshair) return;
    const gap = 4 + (Math.tan(this.spread) / Math.tan((camera.fov * Math.PI) / 360)) * (innerHeight / 2);
    this.crosshair.style.setProperty('--spread', `${Math.max(6, gap).toFixed(1)}px`);
    this.crosshair.classList.toggle('hit', this.hitTimer > 0);
    this.crosshair.classList.toggle('dot-only', buildOrEdit);
  }
}
