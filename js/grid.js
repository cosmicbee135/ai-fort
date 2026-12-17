// Pure grid math (no Three/Rapier imports) so it can be tested on its own.
import { GRID } from './config.js';

export const cellIndex = (value, size) => Math.floor(value / size);

// Cardinal directions, index = quarter turns of yaw (yaw 0 looks toward -Z).
export const DIRS = [
  { x: 0, z: -1 }, // north
  { x: -1, z: 0 }, // west
  { x: 0, z: 1 },  // south
  { x: 1, z: 0 },  // east
];
export const facingFromYaw = (yaw) => ((Math.round(yaw / (Math.PI / 2)) % 4) + 4) % 4;

/**
 * Pick the grid slot for a build piece.
 * @param type  'wall' | 'floor' | 'ramp' | 'roof'
 * @param feet  player feet position
 * @param yaw   camera yaw
 * @param pitch camera pitch (positive = up)
 * @param aim   point under the crosshair (ray hit, or a point along the look direction)
 * @param turn  extra ramp quarter turns (R key)
 * @returns { key, position: {x,y,z}, rotationY }
 */
export function getSlot(type, feet, yaw, pitch, aim, turn = 0, has = () => false) {
  const facing = facingFromYaw(yaw);
  const dir = DIRS[facing];
  const own = { i: cellIndex(feet.x, GRID.x), j: cellIndex(feet.z, GRID.z) };

  // The half-storey bias moves to the next storey once you are about halfway up a ramp.
  let level = Math.max(0, cellIndex(feet.y + GRID.y / 2 + 0.05, GRID.y));
  if (pitch > 0.45) level += 1;                         // looking up: build one storey higher
  else if (pitch < -0.9 && level > 0) level -= 1;       // looking steeply down: one lower

  if (type === 'wall') {
    // Nearest cell edge in front of the player.
    if (dir.x !== 0) {
      const line = own.i + (dir.x > 0 ? 1 : 0);
      return {
        key: `wx:${line}:${own.j}:${level}`,
        position: { x: line * GRID.x, y: level * GRID.y + GRID.y / 2, z: (own.j + 0.5) * GRID.z },
        rotationY: Math.PI / 2,
      };
    }
    const line = own.j + (dir.z > 0 ? 1 : 0);
    return {
      key: `wz:${own.i}:${line}:${level}`,
      position: { x: (own.i + 0.5) * GRID.x, y: level * GRID.y + GRID.y / 2, z: line * GRID.z },
      rotationY: 0,
    };
  }

  // Floor / ramp / roof: your own cell or the neighbour in front, chosen by the aim point.
  const along = (aim.x - (own.i + 0.5) * GRID.x) * dir.x + (aim.z - (own.j + 0.5) * GRID.z) * dir.z;
  let forward = along > GRID.x / 2 || (type === 'ramp' && pitch > -0.9);
  if (forward) {
    // A wall on the edge in front of you blocks the move: build on your side of it, never behind it.
    const edge = dir.x !== 0
      ? `wx:${own.i + (dir.x > 0 ? 1 : 0)}:${own.j}:${level}`
      : `wz:${own.i}:${own.j + (dir.z > 0 ? 1 : 0)}:${level}`;
    if (has(edge)) forward = false;
  }
  const i = own.i + (forward ? dir.x : 0);
  const j = own.j + (forward ? dir.z : 0);
  return {
    // Ramps and roofs share one "contents" slot per cell; floors have their own.
    key: type === 'floor' ? `f:${i}:${j}:${level}` : `c:${i}:${j}:${level}`,
    position: { x: (i + 0.5) * GRID.x, y: level * GRID.y, z: (j + 0.5) * GRID.z },
    rotationY: type === 'ramp' ? ((facing + turn) % 4) * (Math.PI / 2) : 0,
  };
}

/** Fixed 10-pellet pattern as unit-cone offsets: 1 centre, 3 inner, 6 outer. */
export const SHOTGUN_PATTERN = [
  [0, 0],
  ...[0, 1, 2].map((k) => [0.45 * Math.cos((k * 2 * Math.PI) / 3), 0.45 * Math.sin((k * 2 * Math.PI) / 3)]),
  ...[0, 1, 2, 3, 4, 5].map((k) => [Math.cos((k * Math.PI) / 3 + 0.5), Math.sin((k * Math.PI) / 3 + 0.5)]),
];

/**
 * Is a piece with this slot key held up by the ground or by something already built?
 * has(key) tells whether a slot is taken; rampDir(i, j, level) gives the {x,z} direction a ramp rises toward, or null.
 */
export function isSupported(key, has, rampDir) {
  const [t, a, b, l] = key.split(':').map((v, i) => (i === 0 ? v : Number(v)));
  if (l === 0) return true;
  const lo = l - 1;
  const rampInto = (i, j) => [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => {
    const d = rampDir(i - dx, j - dz, lo);
    return d && d.x === dx && d.z === dz;
  });
  if (t === 'f' || t === 'c') {
    const near = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => has(`f:${a + dx}:${b + dz}:${l}`));
    const walls = has(`wx:${a}:${b}:${lo}`) || has(`wx:${a + 1}:${b}:${lo}`)
      || has(`wz:${a}:${b}:${lo}`) || has(`wz:${a}:${b + 1}:${lo}`);
    if (near || walls || rampInto(a, b) || (t === 'f' && rampDir(a, b, lo) !== null)) return true;
    if (t === 'c') {
      // Ramps and roofs are also held up by walls on their own edges at the same level, and by a
      // ramp or roof in a neighbouring cell at the same level.
      const sideWalls = has(`wx:${a}:${b}:${l}`) || has(`wx:${a + 1}:${b}:${l}`)
        || has(`wz:${a}:${b}:${l}`) || has(`wz:${a}:${b + 1}:${l}`);
      const sideNeighbour = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => has(`c:${a + dx}:${b + dz}:${l}`));
      return sideWalls || sideNeighbour;
    }
    return false;
  }
  // Walls: on a wall below, beside a floor at the same level, joined to a wall at the same level,
  // or at the top edge of a ramp.
  const x = t === 'wx';
  const cells = x ? [[a - 1, b], [a, b]] : [[a, b - 1], [a, b]];
  if (has(key.replace(/:\d+$/, `:${lo}`))) return true;
  // A wall that shares an end point with this one (in line with it, or meeting it at a corner) holds it up.
  const joined = x
    ? [`wx:${a}:${b - 1}:${l}`, `wx:${a}:${b + 1}:${l}`,
      `wz:${a - 1}:${b}:${l}`, `wz:${a}:${b}:${l}`, `wz:${a - 1}:${b + 1}:${l}`, `wz:${a}:${b + 1}:${l}`]
    : [`wz:${a - 1}:${b}:${l}`, `wz:${a + 1}:${b}:${l}`,
      `wx:${a}:${b - 1}:${l}`, `wx:${a}:${b}:${l}`, `wx:${a + 1}:${b - 1}:${l}`, `wx:${a + 1}:${b}:${l}`];
  if (joined.some((k) => has(k))) return true;
  if (cells.some(([i, j]) => has(`f:${i}:${j}:${l}`))) return true;
  const [p, q] = cells;
  const up = rampDir(p[0], p[1], lo), down = rampDir(q[0], q[1], lo);
  return (x ? up && up.x === 1 : up && up.z === 1) || (x ? down && down.x === -1 : down && down.z === -1);
}

/**
 * Structural check: which of these slot keys are NOT connected to the ground through a chain of supports?
 * Starts from every ground-level piece and keeps adding pieces that the stable set holds up, so two pieces
 * that only support each other still count as floating.
 * rampDir(i, j, level) gives the direction a ramp in that cell rises toward, or null if it has no ramp.
 */
export function unstableKeys(keys, rampDir) {
  const stable = new Set();
  let waiting = [];
  for (const key of keys) {
    if (Number(key.split(':')[3]) === 0) stable.add(key);
    else waiting.push(key);
  }
  const has = (k) => stable.has(k);
  const stableRamp = (i, j, l) => (stable.has(`c:${i}:${j}:${l}`) ? rampDir(i, j, l) : null);
  for (let changed = true; changed;) {
    changed = false;
    const next = [];
    for (const key of waiting) {
      if (isSupported(key, has, stableRamp)) { stable.add(key); changed = true; } else next.push(key);
    }
    waiting = next;
  }
  return waiting;
}
