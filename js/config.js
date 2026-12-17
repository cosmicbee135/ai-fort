// Shared constants for the build, edit and combat modules. 1 unit = 1 metre.
export const GRID = { x: 4, y: 3, z: 4 }; // one build cell is 4 m wide, 3 m high, 4 m deep
export const PLAYER = { radius: 0.4 };

// Edit mode tuning.
export const EDIT = {
  reach: 5.0,        // m: how far away a build can be picked with G
  maxDistance: 14,   // m: walking farther than this cancels the edit
  maxPick: 12,       // m: how far the crosshair can select tiles
  flash: 0.15,       // s: white pulse after a confirmed edit
};
