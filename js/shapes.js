// Pure shape maths for editable build pieces. No Three.js / Rapier imports, so it can be tested alone.
//
// Every piece has an edit grid. The tiles the player highlights are the tiles that get CUT OUT
// (wall, floor), RAISED (roof) or used to pick the incline (ramp).
//   wall  3x3  (row 0 = top)   state { removed: bool[9] }   columns 1.4 / 1.2 / 1.4 m, rows 1 m each
//   floor 2x2                  state { removed: bool[4] }
//   roof  2x2                  state { raised:  bool[4] }   raised corners go up to 3.0 m
//   ramp  3x3                  state { lat: [a, b] }        lateral extent of the ramp across its width
// Local space: x right, y up, z toward the front of the piece. All coordinates are metres.
import { GRID } from './config.js';

const HX = GRID.x / 2, HZ = GRID.z / 2;
export const THICK = 0.15;
export const ROOF_HEIGHT = GRID.y / 2;  // pyramid peak
export const RAISED_HEIGHT = GRID.y;    // raised roof corners reach the top of the storey
export const RAMP_ANGLE = Math.atan2(GRID.y, GRID.z);
export const RAMP_LENGTH = Math.hypot(GRID.y, GRID.z);
const SLOPE = GRID.y / GRID.z;
const RAMP_BOUNDS = [-HX, -HX / 2, HX / 2, HX]; // lane edges across a ramp: 1/4, 1/2, 1/4 of the width

export const GRIDS = {
  wall: { rows: 3, cols: 3, colW: [0.35 * GRID.x, 0.3 * GRID.x, 0.35 * GRID.x], rowH: [GRID.y / 3, GRID.y / 3, GRID.y / 3] }, // middle column = door
  floor: { rows: 2, cols: 2, colW: [HX, HX], rowH: [HZ, HZ] },
  roof: { rows: 2, cols: 2, colW: [HX, HX], rowH: [HZ, HZ] },
  ramp: { rows: 3, cols: 3, colW: [GRID.x / 4, GRID.x / 2, GRID.x / 4], rowH: [GRID.z / 4, GRID.z / 2, GRID.z / 4] },
};
// Roof tile index -> perimeter corner index (corners run around the square).
const ROOF_CORNERS = [[-HX, -HZ], [HX, -HZ], [HX, HZ], [-HX, HZ]];
const TILE_CORNER = [0, 1, 3, 2];

export const tileCount = (type) => GRIDS[type].rows * GRIDS[type].cols;
export function defaultState(type) {
  const n = tileCount(type);
  if (type === 'ramp') return { lat: [-HX, HX] };
  return type === 'roof' ? { raised: Array(n).fill(false) } : { removed: Array(n).fill(false) };
}
export const statesEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------- small vector helpers ----------
const key = (n) => Math.round(n * 1e4);
const cum = (arr) => arr.reduce((o, v) => (o.push(o[o.length - 1] + v), o), [0]);
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (v) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l); };
const orient = (ring, hint) => (dot(cross(sub(ring[1], ring[0]), sub(ring[2], ring[0])), hint) < 0 ? ring.slice().reverse() : ring);
function pushFan(out, ring, hint) {
  const r = orient(ring, hint);
  for (let i = 1; i < r.length - 1; i++) out.push(...r[0], ...r[i], ...r[i + 1]);
  return r;
}

// ---------- tile selection helpers ----------
function mergeRects(solid, rows, cols) {
  const used = Array(rows * cols).fill(false);
  const free = (r, c) => solid[r * cols + c] && !used[r * cols + c];
  const rects = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (!free(r, c)) continue;
      let c1 = c;
      while (c1 + 1 < cols && free(r, c1 + 1)) c1++;
      let r1 = r;
      grow: while (r1 + 1 < rows) {
        for (let k = c; k <= c1; k++) if (!free(r1 + 1, k)) break grow;
        r1++;
      }
      for (let rr = r; rr <= r1; rr++) for (let cc = c; cc <= c1; cc++) used[rr * cols + cc] = true;
      rects.push({ r0: r, r1, c0: c, c1 });
    }
  }
  return rects;
}

export function connected(solid, rows, cols) {
  const start = solid.indexOf(true);
  if (start < 0) return false;
  const seen = new Set([start]);
  const stack = [start];
  while (stack.length) {
    const i = stack.pop();
    const r = Math.floor(i / cols), c = i % cols;
    for (const [dr, dc] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const rr = r + dr, cc = c + dc, j = rr * cols + cc;
      if (rr < 0 || cc < 0 || rr >= rows || cc >= cols || !solid[j] || seen.has(j)) continue;
      seen.add(j);
      stack.push(j);
    }
  }
  return seen.size === solid.filter(Boolean).length;
}

// ---------- extrusion ----------
// polys: [{ pts: [[u,v]...], rect: {u0,u1,v0,v1} | null }]  plane 'xy' (thickness along z) or 'xz' (along y).
function extrude(polys, plane, T) {
  const h = T / 2;
  const P = (u, v, w) => (plane === 'xy' ? [u, v, w] : [u, w, v]);
  const rings = polys.map(({ pts }) => {
    let area = 0;
    pts.forEach((a, i) => { const b = pts[(i + 1) % pts.length]; area += a[0] * b[1] - b[0] * a[1]; });
    return area < 0 ? pts.slice().reverse() : pts;
  });
  const edgeKey = (a, b) => `${key(a[0])},${key(a[1])}>${key(b[0])},${key(b[1])}`;
  const edges = new Set();
  rings.forEach((pts) => pts.forEach((a, i) => edges.add(edgeKey(a, pts[(i + 1) % pts.length]))));

  const tris = [], faces = [], hulls = [];
  rings.forEach((pts) => {
    const hull = [];
    for (const s of [1, -1]) {
      const hint = P(0, 0, s);
      const ring = pushFan(tris, pts.map(([u, v]) => P(u, v, s * h)), hint);
      faces.push({ points: ring, normal: hint });
      ring.forEach((p) => hull.push(...p));
    }
    pts.forEach((a, i) => {
      const b = pts[(i + 1) % pts.length];
      if (edges.has(edgeKey(b, a))) return; // shared with a neighbouring piece of the same shape: hidden
      pushFan(tris, [P(a[0], a[1], -h), P(b[0], b[1], -h), P(b[0], b[1], h), P(a[0], a[1], h)],
        P(b[1] - a[1], -(b[0] - a[0]), 0));
    });
    hulls.push(new Float32Array(hull));
  });
  return { tris, faces, hulls };
}

function colliderFor(poly, hull, plane, T) {
  if (!poly.rect) return { kind: 'hull', points: hull };
  const { u0, u1, v0, v1 } = poly.rect;
  const uc = (u0 + u1) / 2, vc = (v0 + v1) / 2, du = (u1 - u0) / 2, dv = (v1 - v0) / 2;
  return plane === 'xy'
    ? { kind: 'cuboid', half: [du, dv, T / 2], pos: [uc, vc, 0], quat: null }
    : { kind: 'cuboid', half: [du, T / 2, dv], pos: [uc, 0, vc], quat: null };
}

const rectPoly = (u0, u1, v0, v1) => ({ pts: [[u0, v0], [u1, v0], [u1, v1], [u0, v1]], rect: { u0, u1, v0, v1 } });

// ---------- wall ----------
// A diagonal corner wall: 3 or 6 tiles removed from one corner give a true slanted edge.
function detectDiagonal(removed) {
  const W = GRID.x, H = GRID.y;
  const c2 = GRIDS.wall.colW[0] + GRIDS.wall.colW[1];
  const patterns = [
    { cells: [[0, 0], [0, 1], [1, 0]], poly: [[0, 0], [W, 0], [W, H], [c2, H], [0, H - GRIDS.wall.rowH[0] - GRIDS.wall.rowH[1]]] },
    { cells: [[0, 0], [0, 1], [0, 2], [1, 0], [1, 1], [2, 0]], poly: [[0, 0], [W, 0], [W, H]] },
  ];
  for (const fx of [false, true]) {
    for (const fy of [false, true]) {
      for (const { cells, poly } of patterns) {
        const want = Array(9).fill(false);
        cells.forEach(([r, c]) => { want[(fy ? 2 - r : r) * 3 + (fx ? 2 - c : c)] = true; });
        if (want.every((v, i) => v === removed[i])) {
          let pts = poly.map(([x, y]) => [fx ? W - x : x, fy ? H - y : y]);
          if (fx !== fy) pts = pts.reverse();
          return pts.map(([x, y]) => [x - W / 2, y - H / 2]);
        }
      }
    }
  }
  return null;
}

function slabPolys(type, removed) {
  const g = GRIDS[type];
  const cc = cum(g.colW), cr = cum(g.rowH);
  const W = cc[cc.length - 1], H = cr[cr.length - 1];
  if (type === 'wall') {
    const diag = detectDiagonal(removed);
    if (diag) return [{ pts: diag, rect: null }];
  }
  return mergeRects(removed.map((x) => !x), g.rows, g.cols).map(({ r0, r1, c0, c1 }) => {
    const u0 = -W / 2 + cc[c0], u1 = -W / 2 + cc[c1 + 1];
    return type === 'wall'
      ? rectPoly(u0, u1, H / 2 - cr[r1 + 1], H / 2 - cr[r0])   // row 0 is the top
      : rectPoly(u0, u1, -H / 2 + cr[r0], -H / 2 + cr[r1 + 1]); // floor: row 0 is the north (-z) side
  });
}

function slabShape(type, removed) {
  const plane = type === 'wall' ? 'xy' : 'xz';
  const polys = slabPolys(type, removed);
  const { tris, faces, hulls } = extrude(polys, plane, THICK);
  return {
    positions: new Float32Array(tris),
    faces,
    colliders: polys.map((p, i) => colliderFor(p, hulls[i], plane, THICK)),
  };
}

// ---------- roof ----------
// A hollow shell: four thin slabs following the top surface, open underneath so you can stand inside.
const ROOF_SHELL = 0.2; // vertical thickness of the shell
function roofShape(raised) {
  const T = ROOF_CORNERS.map(([x, z], i) => [x, raised[TILE_CORNER.indexOf(i)] ? RAISED_HEIGHT : 0, z]);
  const A = [0, ROOF_HEIGHT, 0];
  const down = (p) => [p[0], p[1] - ROOF_SHELL, p[2]];
  const tris = [], faces = [], colliders = [];
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    const top = pushFan(tris, [T[i], T[j], A], [0, 1, 0]);
    faces.push({ points: top, normal: unit(cross(sub(top[1], top[0]), sub(top[2], top[0]))) });
    pushFan(tris, [down(T[i]), down(T[j]), down(A)], [0, -1, 0]);
    // Rim along the base edge. The edges meeting at the apex are shared with the next slab and stay hidden.
    const mid = [(ROOF_CORNERS[i][0] + ROOF_CORNERS[j][0]) / 2, 0, (ROOF_CORNERS[i][1] + ROOF_CORNERS[j][1]) / 2];
    pushFan(tris, [T[i], T[j], down(T[j]), down(T[i])], mid);
    const hull = [];
    [T[i], T[j], A, down(T[i]), down(T[j]), down(A)].forEach((p) => hull.push(...p));
    colliders.push({ kind: 'hull', points: new Float32Array(hull) });
  }
  return { positions: new Float32Array(tris), faces, colliders };
}

// ---------- ramp ----------
function rampShape([a, b]) {
  const L = RAMP_LENGTH, c = Math.cos(RAMP_ANGLE), s = Math.sin(RAMP_ANGLE);
  const shift = [0, GRID.y / 2 - (THICK / 2) * c, -(THICK / 2) * s];
  const rot = (p) => [p[0], p[1] * c - p[2] * s, p[1] * s + p[2] * c];
  const place = (p) => { const q = rot(p); return [q[0] + shift[0], q[1] + shift[1], q[2] + shift[2]]; };
  const poly = [rectPoly(a, b, -L / 2, L / 2)];
  const { tris, faces } = extrude(poly, 'xz', THICK);
  const out = [];
  for (let i = 0; i < tris.length; i += 3) out.push(...place(tris.slice(i, i + 3)));
  return {
    positions: new Float32Array(out),
    faces: faces.map((f) => ({ points: f.points.map(place), normal: rot(f.normal) })),
    colliders: [{
      kind: 'cuboid', half: [(b - a) / 2, THICK / 2, L / 2],
      pos: [(a + b) / 2, shift[1], shift[2]], quat: [Math.sin(RAMP_ANGLE / 2), 0, 0, Math.cos(RAMP_ANGLE / 2)],
    }],
  };
}

/** Geometry, damageable faces and collider descriptions for a piece in a given edit state. */
export function buildShape(type, state) {
  if (type === 'roof') return roofShape(state.raised);
  if (type === 'ramp') return rampShape(state.lat);
  return slabShape(type, state.removed);
}

// ---------- selection <-> state ----------
export function selectionFromState(type, state) {
  const n = tileCount(type);
  if (type === 'ramp') {
    const [a, b] = state.lat;
    const selected = Array(n).fill(false), order = [];
    for (let c = 0; c < 3; c++) {
      if (RAMP_BOUNDS[c] < a - 1e-6 || RAMP_BOUNDS[c + 1] > b + 1e-6) continue;
      for (let r = 2; r >= 0; r--) { selected[r * 3 + c] = true; order.push(r * 3 + c); } // drawn bottom to top
    }
    return { selected, order };
  }
  const list = type === 'roof' ? state.raised : state.removed;
  return { selected: list.slice(), order: list.map((v, i) => (v ? i : -1)).filter((i) => i >= 0) };
}

/** Works out which way a dragged ramp selection points and how wide it is. */
export function resolveRamp(selected, order) {
  if (order.length === 0) return { valid: true, empty: true };
  if (order.length < 2) return { valid: false, reason: 'Drag across the ramp' };
  const lanes = (byCol) => {
    const idx = [];
    for (let k = 0; k < 3; k++) {
      const cells = [0, 1, 2].map((m) => (byCol ? selected[m * 3 + k] : selected[k * 3 + m]));
      const n = cells.filter(Boolean).length;
      if (n !== 0 && n !== 3) return null;
      if (n === 3) idx.push(k);
    }
    return idx.length && idx[idx.length - 1] - idx[0] === idx.length - 1 ? idx : null;
  };
  const cols = lanes(true), rows = lanes(false);
  const first = order[0], second = order[1];
  const stepV = Math.abs(Math.floor(second / 3) - Math.floor(first / 3)) >= Math.abs((second % 3) - (first % 3));
  const vertical = cols && rows ? stepV : !!cols;
  const idx = vertical ? cols : rows;
  if (!idx) return { valid: false, reason: 'Drag edge to edge' };
  const laneOf = (t) => (vertical ? t % 3 : Math.floor(t / 3));
  const alongOf = (t) => (vertical ? Math.floor(t / 3) : t % 3);
  const lane = order.filter((t) => laneOf(t) === laneOf(first));
  const sign = Math.sign(alongOf(lane[lane.length - 1]) - alongOf(lane[0])) || 1;
  return {
    valid: true, empty: false, vertical,
    dr: vertical ? sign : 0, dc: vertical ? 0 : sign,
    lat0: [RAMP_BOUNDS[idx[0]], RAMP_BOUNDS[idx[idx.length - 1] + 1]],
  };
}

export function validateSelection(type, selected, order) {
  if (type === 'ramp') { const r = resolveRamp(selected, order); return { valid: r.valid, reason: r.reason }; }
  const g = GRIDS[type];
  if (type === 'roof') {
    const t = selected.map((v, i) => (v ? i : -1)).filter((i) => i >= 0);
    if (t.length > 2) return { valid: false, reason: 'Raise at most 2 corners' };
    if (t.length === 2) {
      const d = Math.abs(TILE_CORNER[t[0]] - TILE_CORNER[t[1]]);
      if (d !== 1 && d !== 3) return { valid: false, reason: 'Corners must be adjacent' };
    }
    return { valid: true };
  }
  const solid = selected.map((v) => !v);
  if (!solid.some(Boolean)) return { valid: false, reason: 'Cannot remove everything' };
  if (!connected(solid, g.rows, g.cols)) return { valid: false, reason: 'Shape would split apart' };
  return { valid: true };
}

const norm = (x) => Math.round(x * 1e6) / 1e6;
/** New piece state (and ramp rotation) for a confirmed selection. */
export function stateFromSelection(type, selected, order, rotationY = 0) {
  if (type === 'roof') return { state: { raised: selected.slice() }, rotationY };
  if (type !== 'ramp') return { state: { removed: selected.slice() }, rotationY };
  const r = resolveRamp(selected, order);
  if (r.empty) return { state: { lat: [-HX, HX] }, rotationY };
  // Rotate so the drag direction becomes the new rise direction (-z of the piece).
  const psi = Math.atan2(r.dc, -r.dr);
  const quarter = Math.PI / 2;
  const turns = ((Math.round((rotationY - psi) / quarter) % 4) + 4) % 4;
  const lateral = (u) => (r.vertical ? u * Math.cos(psi) : u * Math.sin(psi)); // x of the lane edge in the new frame
  const [e0, e1] = r.lat0.map(lateral).map(norm);
  return { state: { lat: [Math.min(e0, e1), Math.max(e0, e1)] }, rotationY: turns * quarter };
}

// ---------- overlay tiles ----------
/** Per tile, a list of triangles (each three [x,y,z]) lying on the piece surface, in piece space. */
export function tileTriangles(type, state) {
  const g = GRIDS[type];
  const cc = cum(g.colW), cr = cum(g.rowH);
  const W = cc[cc.length - 1], H = cr[cr.length - 1];
  const quad = (a, b, c, d) => [[a, b, c], [a, c, d]];
  const out = [];
  if (type === 'roof') {
    const h = ROOF_CORNERS.map((_, i) => (state.raised[TILE_CORNER.indexOf(i)] ? RAISED_HEIGHT : 0));
    const apex = [0, ROOF_HEIGHT, 0];
    for (let t = 0; t < 4; t++) {
      const i = TILE_CORNER[t], next = (i + 1) % 4, prev = (i + 3) % 4;
      const pt = (k) => [ROOF_CORNERS[k][0], h[k], ROOF_CORNERS[k][1]];
      const mid = (k) => [(ROOF_CORNERS[i][0] + ROOF_CORNERS[k][0]) / 2, (h[i] + h[k]) / 2, (ROOF_CORNERS[i][1] + ROOF_CORNERS[k][1]) / 2];
      out.push([[pt(i), mid(next), apex], [pt(i), apex, mid(prev)]]);
    }
    return out;
  }
  for (let r = 0; r < g.rows; r++) {
    for (let c = 0; c < g.cols; c++) {
      const x0 = -W / 2 + cc[c], x1 = -W / 2 + cc[c + 1];
      if (type === 'wall') {
        const y1 = H / 2 - cr[r], y0 = H / 2 - cr[r + 1];
        out.push(quad([x0, y0, 0], [x1, y0, 0], [x1, y1, 0], [x0, y1, 0]));
      } else {
        const z0 = -H / 2 + cr[r], z1 = -H / 2 + cr[r + 1];
        if (type === 'floor') out.push(quad([x0, 0, z0], [x1, 0, z0], [x1, 0, z1], [x0, 0, z1]));
        else {
          const lift = 0.05, cs = Math.cos(RAMP_ANGLE), sn = Math.sin(RAMP_ANGLE);
          const pt = (x, z) => [x, GRID.y / 2 - SLOPE * z + lift * cs, z + lift * sn];
          out.push(quad(pt(x0, z0), pt(x1, z0), pt(x1, z1), pt(x0, z1)));
        }
      }
    }
  }
  return out;
}
