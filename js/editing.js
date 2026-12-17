import * as THREE from 'three';
import { EDIT } from './config.js';
import {
  tileTriangles, selectionFromState, validateSelection, stateFromSelection, statesEqual,
} from './shapes.js';

const glow = (color, opacity) => new THREE.MeshBasicMaterial({
  color, transparent: true, opacity, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
});

/**
 * Edit mode (G). Looking at a build within reach and pressing G freezes the blueprint, draws a glowing
 * tile grid on that piece and lets you paint tiles with Left-Click. Highlighted tiles are the ones that
 * get cut out (wall, floor), raised (roof) or used to aim the incline (ramp).
 */
export class EditSystem {
  constructor(scene, world, player, view, building, weapons) {
    Object.assign(this, { scene, world, player, view, building, weapons });
    this.active = false;
    this.piece = null;
    this.message = '';
    this.messageTime = 0;
    this.valid = true;
    this.reason = '';
    this.mats = {
      idle: glow(0x7fe8ff, 0.1), hover: glow(0xbff6ff, 0.32), selected: glow(0x3da5ff, 0.6), invalid: glow(0xff3b3b, 0.6),
    };
    this.ray = new THREE.Ray();
    this.inverse = new THREE.Matrix4();
    this.hit = new THREE.Vector3();
  }

  say(text) { this.message = text; this.messageTime = 1.8; }

  /** G pressed while not editing. */
  begin() {
    if (this.active) return false;
    const piece = this.building.pickPiece(EDIT.reach);
    if (!piece) { this.say('Look at a build within 5 m and press G'); return false; }
    this.piece = piece;
    this.active = true;
    this.weapons.clearWeakPoint();
    this.building.preview.visible = false; // freeze the blueprint while editing
    const { selected, order } = selectionFromState(piece.type, piece.state);
    this.selected = selected;
    this.order = order;
    this.dragging = false;
    this.touched = false;
    this.mode = 'add';
    this.hover = -1;
    this.buildOverlay();
    this.revalidate();
    this.refresh();
    return true;
  }

  buildOverlay() {
    const { piece } = this;
    this.group = new THREE.Group();
    this.tiles = tileTriangles(piece.type, piece.state).map((list) => {
      // Shrink each tile a little toward its centre so the grid lines show between tiles.
      const points = list.flat();
      const centre = points.reduce((s, p) => s.add(new THREE.Vector3(...p)), new THREE.Vector3()).divideScalar(points.length);
      const verts = [];
      points.forEach((p) => {
        const v = new THREE.Vector3(...p).sub(centre).multiplyScalar(0.94).add(centre);
        verts.push(v.x, v.y, v.z);
      });
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      const mesh = new THREE.Mesh(geometry, this.mats.idle);
      mesh.renderOrder = 20;
      this.group.add(mesh);
      return { mesh, tris: list.map((t) => t.map((p) => new THREE.Vector3(...p))) };
    });
    piece.mesh.add(this.group);
  }

  clearOverlay() {
    if (!this.group) return;
    this.group.removeFromParent();
    this.tiles.forEach((t) => t.mesh.geometry.dispose());
    this.group = null;
    this.tiles = [];
  }

  revalidate() {
    const { valid, reason } = validateSelection(this.piece.type, this.selected, this.order);
    this.valid = valid;
    this.reason = reason || '';
  }

  /** Tile under the crosshair, or -1. Rays are tested in the piece's own space. */
  pickTile() {
    const { camera } = this.view;
    camera.updateMatrixWorld();
    this.piece.mesh.updateMatrixWorld(true);
    this.inverse.copy(this.piece.mesh.matrixWorld).invert();
    this.ray.origin.copy(camera.position).applyMatrix4(this.inverse);
    camera.getWorldDirection(this.ray.direction).transformDirection(this.inverse);
    let best = -1, bestT = EDIT.maxPick;
    this.tiles.forEach((tile, i) => {
      for (const [a, b, c] of tile.tris) {
        const p = this.ray.intersectTriangle(a, b, c, false, this.hit);
        if (!p) continue;
        const t = p.distanceTo(this.ray.origin);
        if (t < bestT) { bestT = t; best = i; }
      }
    });
    return best;
  }

  paint(i) {
    if (i < 0) return;
    const want = this.mode === 'add';
    if (this.selected[i] === want) return;
    this.selected[i] = want;
    this.order = want ? [...this.order, i] : this.order.filter((t) => t !== i);
    this.touched = true;
    this.revalidate();
  }

  reset() {
    this.selected.fill(false);
    this.order = [];
    this.touched = false;
    this.revalidate();
    this.say('Selection reset');
  }

  /** Fixed step while editing. */
  step(input) {
    if (!input.locked || this.piece.dead
      || this.player.position.distanceTo(this.piece.mesh.position) > EDIT.maxDistance) {
      this.cancel();
      return;
    }
    this.hover = this.pickTile();
    if (input.consume('Mouse2')) this.reset();

    const down = input.down('Mouse0');
    if (input.consume('Mouse0')) {
      // The first tile decides whether this stroke paints or erases.
      this.dragging = true;
      this.touched = false;
      this.mode = this.hover >= 0 && this.selected[this.hover] ? 'remove' : 'add';
      this.paint(this.hover);
    } else if (down && this.dragging) this.paint(this.hover);

    if (!down && this.dragging) {
      this.dragging = false;
      if (this.touched) this.release();
    }
    if (this.active) this.refresh();
  }

  /** Left-click let go after painting: apply the shape, or put the tiles back so you can retry. */
  release() {
    this.touched = false;
    if (!this.valid) { this.restore(`Invalid shape${this.reason ? `: ${this.reason}` : ''}. Try again`); return; }
    if (!this.confirm() && this.active) this.restore('Something is in the way. Try again');
  }

  /** Back to the piece's current shape, still in edit mode. */
  restore(message) {
    const { selected, order } = selectionFromState(this.piece.type, this.piece.state);
    this.selected = selected;
    this.order = order;
    this.revalidate();
    this.say(message);
  }

  refresh() {
    const { mats } = this;
    this.tiles.forEach((tile, i) => {
      tile.mesh.material = this.selected[i] ? (this.valid ? mats.selected : mats.invalid)
        : i === this.hover ? mats.hover : mats.idle;
    });
  }

  /** G pressed again (or left-click released with "confirm on release"). */
  confirm() {
    if (!this.active) return false;
    if (!this.valid) { this.say(`Invalid shape${this.reason ? `: ${this.reason}` : ''}`); return false; }
    const { piece } = this;
    const { state, rotationY } = stateFromSelection(piece.type, this.selected, this.order, piece.rotationY);
    const changed = !statesEqual(state, piece.state) || rotationY !== piece.rotationY;
    if (changed && !this.building.applyEdit(piece, state, rotationY)) {
      this.say('Something is in the way');
      return false;
    }
    this.exit();
    return true;
  }

  cancel() { if (this.active) this.exit(); }

  /** Back to whatever was equipped: the build blueprint or the weapon simply carry on. */
  exit() {
    this.clearOverlay();
    this.active = false;
    this.piece = null;
    this.dragging = false;
    this.building.cooldown = 0.25;
    this.weapons.cooldown = Math.max(this.weapons.cooldown, 0.25);
  }

  /** Per-frame cosmetics. */
  render(dt) {
    this.messageTime = Math.max(0, this.messageTime - dt);
    const pulse = Math.sin(performance.now() / 160);
    this.mats.selected.opacity = 0.55 + 0.12 * pulse;
    this.mats.invalid.opacity = 0.55 + 0.12 * pulse;
  }

  /** Text for the HUD. */
  get status() {
    if (this.messageTime > 0) return this.message;
    if (!this.active) return '';
    return this.valid
      ? 'EDIT · drag over tiles, release to apply · right-click reset · G confirm'
      : `INVALID: ${this.reason}`;
  }
}
