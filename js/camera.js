import * as THREE from 'three';

const DEG2RAD = Math.PI / 180;

// All camera tuning lives here so it is easy to tweak or extend later.
export const CAMERA_CONFIG = {
  // Hip-fire over-the-shoulder offsets, measured from the player's feet in camera-local space.
  hip: { side: 1.1, height: 1.8, distance: 3.8 },
  // Aim-down-sights offsets: closer, slightly lower, tighter to the shoulder.
  ads: { side: 0.8, height: 1.65, distance: 1.8 },
  // Crouching lowers the eye from 1.6m to 1.0m, so the camera pivot drops by the same 0.6m.
  crouchDrop: 0.6,
  fovBase: 75,
  fovAds: 50,
  pitchLimit: 80 * DEG2RAD, // Pitch clamped to [-80°, +80°]
  sensitivity: 0.0022, // Radians of rotation per pixel of mouse movement
  adsSensitivityScale: 0.6, // Slower look while aiming for precision
  collisionPadding: 0.2, // Keep the camera this far in front of any surface it would clip
  minDistance: 0.15, // Never pull the camera closer than this to the pivot
  blendSpeed: 12, // Exponential smoothing rate for ADS/crouch offset blending
  fovSpeed: 10, // Exponential smoothing rate for FOV changes
  recoverSpeed: 6, // How fast the camera eases back out after an obstruction clears
};

/**
 * Third-person over-the-shoulder camera rig.
 * - Pointer-lock mouse look (yaw/pitch)
 * - Smooth hip <-> ADS blending of offset and FOV
 * - Sprint FOV widening
 * - Rapier raycast collision so the camera never clips through terrain or builds
 */
export class ThirdPersonCamera {
  constructor(camera, domElement, world, RAPIER) {
    this.camera = camera;
    this.domElement = domElement;
    this.world = world;
    this.RAPIER = RAPIER;

    // Yaw = rotation around world Y. yaw 0 looks down -Z (Three.js convention).
    this.yaw = 0;
    // Pitch = rotation around camera-local X. Positive pitch looks up.
    this.pitch = -0.1;

    // 0 = hip, 1 = fully aimed. Smoothed every frame toward the target state.
    this.aimBlend = 0;
    // 0 = standing, 1 = fully crouched. Smoothed so the camera does not pop.
    this.crouchBlend = 0;

    // Current (possibly collision-shortened) distance from pivot to camera.
    this.currentLength = CAMERA_CONFIG.hip.distance;
    // Exposed so the game can hide the player mesh when the camera is pushed inside it.
    this.distanceToPivot = this.currentLength;

    // The player's own collider must be ignored by the collision ray.
    this.excludedCollider = null;

    // Pre-allocated scratch objects (avoid per-frame garbage collection).
    this.pivot = new THREE.Vector3();
    this._offset = new THREE.Vector3();
    this._direction = new THREE.Vector3();
    this._euler = new THREE.Euler(0, 0, 0, 'YXZ'); // YXZ: yaw first, then pitch, no roll
    this._quaternion = new THREE.Quaternion();
    this._ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });

    this._onMouseMove = this._onMouseMove.bind(this);
    document.addEventListener('mousemove', this._onMouseMove);
  }

  /** Tell the camera which collider belongs to the player so rays skip it. */
  setExcludedCollider(collider) {
    this.excludedCollider = collider;
  }

  /** Mouse look: only active while the pointer is locked to the game canvas. */
  _onMouseMove(event) {
    if (document.pointerLockElement !== this.domElement) return;

    // Blend sensitivity down while aiming so fine adjustments are easier.
    const sensScale = 1 - (1 - CAMERA_CONFIG.adsSensitivityScale) * this.aimBlend;
    const sens = CAMERA_CONFIG.sensitivity * sensScale;

    // Moving the mouse right (positive movementX) should turn right, which is negative yaw.
    this.yaw -= event.movementX * sens;
    // Moving the mouse down (positive movementY) should look down, which is negative pitch.
    this.pitch -= event.movementY * sens;

    // Clamp pitch so the camera can never flip over the top or bottom.
    const limit = CAMERA_CONFIG.pitchLimit;
    this.pitch = Math.max(-limit, Math.min(limit, this.pitch));

    // Keep yaw in [-PI, PI] so it never grows without bound.
    this.yaw = Math.atan2(Math.sin(this.yaw), Math.cos(this.yaw));
  }

  /** Horizontal (XZ-plane) forward vector of the camera, used for camera-relative movement. */
  getHorizontalForward(out) {
    return out.set(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
  }

  /** Horizontal right vector of the camera (forward rotated -90° around Y). */
  getHorizontalRight(out) {
    return out.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
  }

  /**
   * Per-frame camera update (runs at display refresh rate, after physics interpolation).
   * @param {number} dt - frame delta in seconds
   * @param {THREE.Vector3} feetPosition - interpolated player feet position
   * @param {{aiming:boolean, crouched:boolean}} state
   */
  update(dt, feetPosition, state) {
    const cfg = CAMERA_CONFIG;

    // Frame-rate independent exponential smoothing factor: 1 - e^(-k*dt).
    const blendK = 1 - Math.exp(-cfg.blendSpeed * dt);
    this.aimBlend += ((state.aiming ? 1 : 0) - this.aimBlend) * blendK;
    this.crouchBlend += ((state.crouched ? 1 : 0) - this.crouchBlend) * blendK;

    // Linearly interpolate every offset component between hip and ADS presets.
    const a = this.aimBlend;
    const side = THREE.MathUtils.lerp(cfg.hip.side, cfg.ads.side, a);
    const height = THREE.MathUtils.lerp(cfg.hip.height, cfg.ads.height, a) - cfg.crouchDrop * this.crouchBlend;
    const distance = THREE.MathUtils.lerp(cfg.hip.distance, cfg.ads.distance, a);

    // Pivot ("shoulder" anchor) sits directly above the player's feet at camera height.
    // Using the player's centerline guarantees the collision ray starts inside the player capsule,
    // so a wall right next to the player's shoulder is still detected.
    this.pivot.set(feetPosition.x, feetPosition.y + height, feetPosition.z);

    // Build the camera orientation from yaw and pitch (YXZ order => no roll, FPS-style).
    this._euler.set(this.pitch, this.yaw, 0, 'YXZ');
    this._quaternion.setFromEuler(this._euler);

    // Desired offset in camera-local space: +X is right, +Z is behind the camera.
    // Rotating it by the camera quaternion makes the camera orbit around the pivot as we look.
    this._offset.set(side, 0, distance).applyQuaternion(this._quaternion);
    const desiredLength = this._offset.length();
    this._direction.copy(this._offset).divideScalar(desiredLength);

    // --- Camera collision ---
    // Cast a ray from the pivot toward the desired camera position. If terrain or a build piece
    // is in the way, shorten the boom so the camera stays in front of the obstruction.
    this._ray.origin.x = this.pivot.x;
    this._ray.origin.y = this.pivot.y;
    this._ray.origin.z = this.pivot.z;
    this._ray.dir.x = this._direction.x;
    this._ray.dir.y = this._direction.y;
    this._ray.dir.z = this._direction.z;

    const hit = this.world.castRay(
      this._ray,
      desiredLength + cfg.collisionPadding, // look slightly past the camera so the near plane never clips
      true, // solid: a ray starting inside a shape reports a hit at t=0
      undefined,
      undefined,
      this.excludedCollider // ignore the player's own capsule
    );

    let allowedLength = desiredLength;
    if (hit) {
      // Rapier renamed `toi` to `timeOfImpact`; support both versions.
      const toi = hit.timeOfImpact ?? hit.toi;
      allowedLength = Math.max(cfg.minDistance, Math.min(desiredLength, toi - cfg.collisionPadding));
    }

    // Snap inward instantly (never show a clipped frame), but ease back outward smoothly.
    if (allowedLength < this.currentLength) {
      this.currentLength = allowedLength;
    } else {
      this.currentLength += (allowedLength - this.currentLength) * (1 - Math.exp(-cfg.recoverSpeed * dt));
    }
    this.distanceToPivot = this.currentLength;

    // Final camera transform: pivot + direction * collision-safe length.
    this.camera.position.copy(this.pivot).addScaledVector(this._direction, this.currentLength);
    this.camera.quaternion.copy(this._quaternion);

    // --- FOV ---
    // ADS narrows the FOV (50°), otherwise it stays at the base (75°).
    let targetFov = cfg.fovBase;
    // Blend toward the ADS FOV using the same aim blend so offset and zoom move together.
    targetFov = THREE.MathUtils.lerp(targetFov, cfg.fovAds, this.aimBlend);

    const fovK = 1 - Math.exp(-cfg.fovSpeed * dt);
    const newFov = this.camera.fov + (targetFov - this.camera.fov) * fovK;
    // Only rebuild the projection matrix when the FOV actually changes noticeably.
    if (Math.abs(newFov - this.camera.fov) > 0.001) {
      this.camera.fov = newFov;
      this.camera.updateProjectionMatrix();
    }
  }

  dispose() {
    document.removeEventListener('mousemove', this._onMouseMove);
  }
}
