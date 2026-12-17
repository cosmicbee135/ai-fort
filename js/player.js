import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const DEG2RAD = Math.PI / 180;

// Player tuning in metric units (1 unit = 1 meter).
export const PLAYER_CONFIG = {
  radius: 0.4, // Capsule radius (0.8m wide)
  standHeight: 1.8, // Full capsule height standing
  crouchHeight: 1.1, // Full capsule height crouching
  standEye: 1.6, // Eye height standing
  crouchEye: 1.0, // Eye height crouching
  walkSpeed: 5.5, // m/s
  crouchSpeed: 3.0, // m/s
  gravity: -22, // m/s², deliberately stronger than Earth for a snappy arc
  jumpHeight: 1.2, // Apex height of a jump in meters
  groundAccel: 18, // Exponential approach rate toward target speed while grounded
  airAccel: 4, // Reduced air control
  coyoteTime: 0.1, // Seconds after leaving a ledge during which a jump is still allowed
  jumpBufferTime: 0.12, // Seconds a jump press is remembered before landing
  maxFallSpeed: 50, // Terminal velocity clamp
  respawnY: -15, // Falling below this height (into the sea) respawns the player
};

/**
 * Kinematic capsule player driven by Rapier's KinematicCharacterController.
 * The rigid body origin is at the player's FEET; the capsule collider is offset upward
 * so crouching only changes the collider's height/offset, never the feet position.
 */
export class Player {
  constructor(scene, world, RAPIER, spawnPoint) {
    this.world = world;
    this.RAPIER = RAPIER;
    this.spawnPoint = spawnPoint.clone();

    // Physics state (authoritative, updated at the fixed timestep).
    this.position = spawnPoint.clone(); // feet position
    this.prevPosition = spawnPoint.clone(); // feet position at the previous fixed step
    this.renderPosition = spawnPoint.clone(); // interpolated between prev and current for smooth rendering
    this.velocity = new THREE.Vector3();

    this.grounded = false;
    this.crouched = false;
    this.coyoteTimer = 0;
    this.jumpBufferTimer = 0;

    // Events read (and cleared) by main.js after the physics steps.
    this.pendingLandingSpeed = 0; // downward speed at the moment of the hardest landing this frame
    this.fellOut = false; // true after falling into the sea and being respawned

    // Visual state (updated at display rate).
    this.facingYaw = 0;
    this.visualHeight = PLAYER_CONFIG.standHeight;
    this.heldKind = 'rifle'; // which placeholder item mesh is visible
    this.swingTimer = 0; // > 0 while a harvesting-tool swing animation plays
    this.gaitPhase = 0;
    this.gaitWeight = 0;

    // Solve v = sqrt(2 * g * h) so the jump apex lands exactly at jumpHeight under our gravity.
    // sqrt(2 * 22 * 1.2) ≈ 7.27 m/s initial upward velocity.
    this.jumpVelocity = Math.sqrt(2 * Math.abs(PLAYER_CONFIG.gravity) * PLAYER_CONFIG.jumpHeight);

    // Scratch objects reused every step.
    this._desired = { x: 0, y: 0, z: 0 };
    this._ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 });

    this._createPhysics();
    this._createMesh(scene);
  }

  // ---------- Helpers used by the build, edit and combat modules ----------

  /** Feet position (the same vector as `position`). */
  get feet() {
    return this.position;
  }

  eyePosition(target = new THREE.Vector3()) {
    return target.set(this.position.x, this.position.y + this.eyeHeight, this.position.z);
  }

  /** Move the player straight up onto a surface that was just built or edited under them. */
  teleportY(y) {
    this.liftTo(y);
  }

  // ---------- Derived dimensions ----------

  get radius() {
    return PLAYER_CONFIG.radius;
  }

  /** Current full collider height (1.8 standing, 1.1 crouched). */
  get height() {
    return this.crouched ? PLAYER_CONFIG.crouchHeight : PLAYER_CONFIG.standHeight;
  }

  /** Current eye height above the feet (1.6 standing, 1.0 crouched). */
  get eyeHeight() {
    return this.crouched ? PLAYER_CONFIG.crouchEye : PLAYER_CONFIG.standEye;
  }

  /**
   * Rapier capsules are defined by the half-height of the cylindrical middle section,
   * excluding the hemispherical caps: halfHeight = (totalHeight - 2 * radius) / 2.
   * Standing: (1.8 - 0.8) / 2 = 0.5. Crouching: (1.1 - 0.8) / 2 = 0.15.
   */
  _capsuleHalfHeight(totalHeight) {
    return (totalHeight - 2 * PLAYER_CONFIG.radius) / 2;
  }

  // ---------- Setup ----------

  _createPhysics() {
    const { RAPIER, world } = this;
    const cfg = PLAYER_CONFIG;

    // Kinematic position-based body: we compute its motion ourselves and Rapier resolves collisions.
    const bodyDesc = RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(
      this.position.x,
      this.position.y,
      this.position.z
    );
    this.body = world.createRigidBody(bodyDesc);

    // Capsule collider whose center sits at half the player height above the feet.
    const colliderDesc = RAPIER.ColliderDesc.capsule(this._capsuleHalfHeight(cfg.standHeight), cfg.radius)
      .setTranslation(0, cfg.standHeight / 2, 0)
      .setFriction(0);
    this.collider = world.createCollider(colliderDesc, this.body);

    // Character controller with a small skin offset (2cm) to avoid numerical jitter against surfaces.
    this.controller = world.createCharacterController(0.02);
    this.controller.setUp({ x: 0, y: 1, z: 0 });
    // Ramps are ~36.87°, so allow climbing up to 50° and only slide on steeper slopes.
    this.controller.setMaxSlopeClimbAngle(50 * DEG2RAD);
    this.controller.setMinSlopeSlideAngle(55 * DEG2RAD);
    // Autostep lets the player walk over floor edges and small ledges (up to 35cm) without jumping.
    this.controller.enableAutostep(0.35, 0.2, false);
    // Snap to ground keeps the player glued to ramps when walking down them at speed.
    this.controller.enableSnapToGround(0.4);
    this.controller.setSlideEnabled(true);
  }

  _createMesh(scene) {
    const cfg = PLAYER_CONFIG;

    // Root group positioned at the feet; rotated around Y to face movement or aim direction.
    this.group = new THREE.Group();
    // Pivot group scaled on Y when crouching so the whole body squashes down from the feet.
    this.bodyPivot = new THREE.Group();
    this.group.add(this.bodyPivot);
    this.characterModel = null;
    this._loadCharacterModel();

    const bodyMaterial = new THREE.MeshStandardMaterial({ color: 0xe0803a, roughness: 0.6, metalness: 0.05 });
    const darkMaterial = new THREE.MeshStandardMaterial({ color: 0x1d2630, roughness: 0.35, metalness: 0.3 });
    const packMaterial = new THREE.MeshStandardMaterial({ color: 0x3f6b4a, roughness: 0.8 });

    // Keep the placeholder torso compact so the animated arms and legs read clearly.
    const bodyMesh = new THREE.Mesh(
      new THREE.CapsuleGeometry(0.31, 0.42, 4, 12),
      bodyMaterial
    );
    bodyMesh.position.y = 1.17;
    bodyMesh.castShadow = true;

    const head = new THREE.Mesh(new THREE.SphereGeometry(0.22, 16, 12), bodyMaterial);
    head.position.y = 1.62;
    head.castShadow = true;

    // Visor on the -Z side marks the "front" of the character (Three.js forward is -Z).
    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.12, 0.08), darkMaterial);
    visor.position.set(0, 1.64, -0.19);
    visor.castShadow = true;

    // Backpack on the +Z side makes the facing direction readable from behind.
    const pack = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.5, 0.22), packMaterial);
    pack.position.set(0, 1.15, 0.32);
    pack.castShadow = true;

    const makeCapsule = (radius, length, material) => {
      const mesh = new THREE.Mesh(new THREE.CapsuleGeometry(radius, length, 4, 8), material);
      mesh.position.y = -(radius + length / 2);
      mesh.castShadow = true;
      return mesh;
    };

    // Articulated limbs are a temporary stand-in for the animated character asset.
    const makeLeg = (x) => {
      const hip = new THREE.Group();
      hip.position.set(x, 0.78, 0);
      hip.add(makeCapsule(0.12, 0.22, darkMaterial));

      const knee = new THREE.Group();
      knee.position.y = -0.42;
      knee.add(makeCapsule(0.08, 0.22, darkMaterial));
      const boot = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.1, 0.3), darkMaterial);
      boot.position.set(0, -0.34, -0.07);
      boot.castShadow = true;
      knee.add(boot);
      hip.add(knee);
      this.bodyPivot.add(hip);
      return { hip, knee };
    };

    const makeArm = (x) => {
      const shoulder = new THREE.Group();
      shoulder.position.set(x, 1.42, 0);
      shoulder.add(makeCapsule(0.09, 0.22, bodyMaterial));
      const elbow = new THREE.Group();
      elbow.position.y = -0.36;
      elbow.add(makeCapsule(0.07, 0.16, bodyMaterial));
      shoulder.add(elbow);
      this.bodyPivot.add(shoulder);
      return { shoulder, elbow };
    };

    this.leftLeg = makeLeg(-0.17);
    this.rightLeg = makeLeg(0.17);
    this.leftArm = makeArm(-0.34);
    this.rightArm = makeArm(0.34);

    bodyMesh.visible = false;
    head.visible = false;
    visor.visible = false;
    pack.visible = false;
    this.leftLeg.hip.visible = false;
    this.rightLeg.hip.visible = false;
    this.leftArm.shoulder.visible = false;
    this.rightArm.shoulder.visible = false;

    // --- Held items: one placeholder per item kind, only one visible at a time ---
    // Rifle: long thin box held at the right hip.
    const rifle = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.14, 0.7), darkMaterial);
    rifle.position.set(0.36, 1.2, -0.3);
    rifle.scale.setScalar(1.3);
    rifle.castShadow = true;

    // Shotgun: shorter, chunkier barrel plus a pump grip underneath.
    const shotgun = new THREE.Group();
    const shotgunBody = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.16, 0.6), darkMaterial);
    const pumpMaterial = new THREE.MeshStandardMaterial({ color: 0x7a4b2a, roughness: 0.8 });
    const pump = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.08, 0.2), pumpMaterial);
    pump.position.set(0, -0.11, -0.12);
    shotgun.add(shotgunBody, pump);
    shotgun.position.set(0.36, 1.2, -0.28);
    shotgun.scale.setScalar(1.3);
    shotgun.traverse((m) => (m.castShadow = true));

    // Harvesting tool: handle + head inside a pivot at the right hand so it can swing around the wrist.
    const pickaxe = new THREE.Group();
    const handleMaterial = new THREE.MeshStandardMaterial({ color: 0x8a5a33, roughness: 0.85 });
    const headMaterial = new THREE.MeshStandardMaterial({ color: 0xb8c2cc, roughness: 0.4, metalness: 0.6 });
    const handle = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.035, 0.8, 8), handleMaterial);
    handle.position.y = 0.35; // handle extends upward from the hand
    const pickaxeHead = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.08, 0.55), headMaterial);
    pickaxeHead.position.set(0, 0.72, -0.05);
    pickaxe.add(handle, pickaxeHead);
    pickaxe.position.set(0.03, -0.52, -0.08);
    pickaxe.rotation.x = -0.25; // resting pose: tilted slightly forward
    pickaxe.scale.setScalar(1.7); // the harvesting tool is the biggest item
    pickaxe.traverse((m) => (m.castShadow = true));

    // Consumable: small box held in front of the chest.
    const consumable = new THREE.Mesh(
      new THREE.BoxGeometry(0.22, 0.16, 0.14),
      new THREE.MeshStandardMaterial({ color: 0xf2f2f2, roughness: 0.5 })
    );
    consumable.position.set(0.2, 1.15, -0.4);
    consumable.castShadow = true;

    this.heldMeshes = { rifle, shotgun, pickaxe, consumable };
    this.pickaxePivot = pickaxe;

    this.rightArm.shoulder.add(pickaxe);
    this.bodyPivot.add(bodyMesh, head, visor, pack, rifle, shotgun, consumable);
    this.setHeldItem('rifle');
    this.group.position.copy(this.position);
    scene.add(this.group);
  }

  _loadCharacterModel() {
    const loader = new GLTFLoader();
    loader.load(
      `${import.meta.env.BASE_URL}skm_uefn_mannequin.glb`,
      (gltf) => {
        const model = gltf.scene;
        model.traverse((mesh) => {
          if (!mesh.isMesh) return;
          mesh.castShadow = true;
          mesh.receiveShadow = true;
        });

        model.updateMatrixWorld(true);
        model.rotation.y = Math.PI;

        model.updateMatrixWorld(true);
        const scaledBounds = new THREE.Box3().setFromObject(model);
        model.position.y -= scaledBounds.min.y;

        this.characterModel = model;
        this.bodyPivot.add(model);
      },
      undefined,
      (error) => {
        console.error('Failed to load replacement character model:', error);
      }
    );
  }

  /** Show only the mesh for the held item kind ('rifle' | 'shotgun' | 'pickaxe' | 'consumable' | 'none'). */
  setHeldItem(kind) {
    if (kind === this.heldKind && this._heldInitialized) return;
    this._heldInitialized = true;
    this.heldKind = kind;
    for (const key in this.heldMeshes) this.heldMeshes[key].visible = key === kind;
  }

  /** Start a harvesting-tool swing animation. */
  swing() {
    this.swingTimer = 0.35;
  }

  // ---------- Crouch handling ----------

  /** Resize the capsule collider. Because the body origin is at the feet, the feet never move. */
  _setCrouched(crouched) {
    const h = crouched ? PLAYER_CONFIG.crouchHeight : PLAYER_CONFIG.standHeight;
    this.collider.setHalfHeight(this._capsuleHalfHeight(h));
    // Re-center the capsule halfway up the new height so its bottom stays on the ground.
    this.collider.setTranslationWrtParent({ x: 0, y: h / 2, z: 0 });
    this.crouched = crouched;
  }

  /**
   * Before standing up, cast short rays upward from the top of the crouched capsule.
   * If anything is within the extra 0.7m needed to stand, stay crouched (prevents clipping into ceilings).
   */
  _hasHeadroom() {
    const cfg = PLAYER_CONFIG;
    const startY = this.position.y + cfg.crouchHeight - 0.05;
    const needed = cfg.standHeight - cfg.crouchHeight + 0.1;
    const r = cfg.radius * 0.75;
    // Center ray plus four rays around the rim of the capsule.
    const offsets = [
      [0, 0],
      [r, 0],
      [-r, 0],
      [0, r],
      [0, -r],
    ];
    this._ray.dir.x = 0;
    this._ray.dir.y = 1;
    this._ray.dir.z = 0;
    for (const [ox, oz] of offsets) {
      this._ray.origin.x = this.position.x + ox;
      this._ray.origin.y = startY;
      this._ray.origin.z = this.position.z + oz;
      const hit = this.world.castRay(this._ray, needed, true, undefined, undefined, this.collider);
      if (hit) return false;
    }
    return true;
  }

  // ---------- Fixed-timestep simulation ----------

  /**
   * Advance the player by exactly one fixed physics step.
   * Must be called BEFORE world.step() so the kinematic target is applied during that step.
   * @param {number} dt - fixed timestep (1/60 s)
   * @param {object} input - input state object from main.js
   * @param {number} cameraYaw - camera yaw in radians, used for camera-relative movement
   * @param {{aiming:boolean}} opts
   */
  fixedUpdate(dt, input, cameraYaw, opts) {
    const cfg = PLAYER_CONFIG;
    // Remember where we were so rendering can interpolate between the two most recent steps.
    this.prevPosition.copy(this.position);
    // Remember whether we started this step airborne, to detect the landing moment for fall damage.
    const wasGrounded = this.grounded;

    // --- Crouch state transitions ---
    if (input.crouch && !this.crouched) {
      this._setCrouched(true);
    } else if (!input.crouch && this.crouched && this._hasHeadroom()) {
      this._setCrouched(false);
    }

    // --- Camera-relative wish direction ---
    // Camera forward on the XZ plane: (-sin yaw, 0, -cos yaw). Right: (cos yaw, 0, -sin yaw).
    const fx = -Math.sin(cameraYaw);
    const fz = -Math.cos(cameraYaw);
    const rx = Math.cos(cameraYaw);
    const rz = -Math.sin(cameraYaw);
    const f = input.moveForward; // +1 W, -1 S
    const s = input.moveRight; // +1 D, -1 A
    let wishX = fx * f + rx * s;
    let wishZ = fz * f + rz * s;
    const wishLen = Math.hypot(wishX, wishZ);
    if (wishLen > 1e-6) {
      // Normalize so diagonal movement is not faster than straight movement.
      wishX /= wishLen;
      wishZ /= wishLen;
    }

    // --- Speed selection: crouch or walk. There is no sprinting. ---
    const speed = this.crouched ? cfg.crouchSpeed : cfg.walkSpeed;

    // --- Horizontal velocity: exponential approach toward target for crisp but non-instant response ---
    const accel = this.grounded ? cfg.groundAccel : cfg.airAccel;
    const k = 1 - Math.exp(-accel * dt);
    this.velocity.x += (wishX * speed - this.velocity.x) * k;
    this.velocity.z += (wishZ * speed - this.velocity.z) * k;

    // --- Jump timers (coyote time + input buffering make jumping feel reliable) ---
    if (this.grounded) this.coyoteTimer = cfg.coyoteTime;
    else this.coyoteTimer -= dt;

    if (input.consumeJump()) this.jumpBufferTimer = cfg.jumpBufferTime;
    else this.jumpBufferTimer -= dt;

    // --- Gravity integration (semi-implicit Euler) ---
    this.velocity.y += cfg.gravity * dt;
    if (this.velocity.y < -cfg.maxFallSpeed) this.velocity.y = -cfg.maxFallSpeed;

    // --- Jump: a buffered press + recent ground contact launches with the precomputed velocity ---
    if (this.jumpBufferTimer > 0 && this.coyoteTimer > 0) {
      this.velocity.y = this.jumpVelocity;
      this.jumpBufferTimer = 0;
      this.coyoteTimer = 0;
      this.grounded = false;
    }

    // --- Ask Rapier how far we can actually move this step without penetrating anything ---
    this._desired.x = this.velocity.x * dt;
    this._desired.y = this.velocity.y * dt;
    this._desired.z = this.velocity.z * dt;
    this.controller.computeColliderMovement(this.collider, this._desired);
    const moved = this.controller.computedMovement();
    this.grounded = this.controller.computedGrounded();

    // Landing event: we were airborne and are now grounded. Record the impact speed (downward
    // velocity just before touching down) so main.js can turn hard landings into fall damage.
    if (!wasGrounded && this.grounded && this.velocity.y < 0) {
      this.pendingLandingSpeed = Math.max(this.pendingLandingSpeed, -this.velocity.y);
    }

    // Landing: cancel downward velocity so gravity starts fresh next step (keeps us glued to ground).
    if (this.grounded && this.velocity.y < 0) this.velocity.y = 0;
    // Head bump: if we wanted to go up but were blocked, kill upward velocity immediately.
    if (this.velocity.y > 0 && moved.y < this._desired.y - 1e-4) this.velocity.y = 0;

    // Apply the collision-corrected movement and hand it to Rapier as the kinematic target.
    this.position.x += moved.x;
    this.position.y += moved.y;
    this.position.z += moved.z;
    this.body.setNextKinematicTranslation(this.position);

    // Fell off the island into the sea: respawn and flag it so main.js can show the elimination banner.
    if (this.position.y < cfg.respawnY) {
      this.teleport(this.spawnPoint);
      this.fellOut = true;
    }
  }

  /** Returns the hardest landing speed since the last call (0 if none), then clears it. */
  consumeLandingSpeed() {
    const speed = this.pendingLandingSpeed;
    this.pendingLandingSpeed = 0;
    return speed;
  }

  /** Returns true once after falling into the sea. */
  consumeFellOut() {
    const fell = this.fellOut;
    this.fellOut = false;
    return fell;
  }

  /** Instantly move the player (no interpolation smear) and zero their velocity. */
  teleport(point) {
    this.position.copy(point);
    this.prevPosition.copy(point);
    this.renderPosition.copy(point);
    this.velocity.set(0, 0, 0);
    this.pendingLandingSpeed = 0;
    this.body.setTranslation({ x: point.x, y: point.y, z: point.z }, true);
  }

  /**
   * Raise the player's feet to a given height. Used when a floor/ramp/roof is built
   * underneath the player so they end up standing on top of it instead of inside it.
   */
  liftTo(y) {
    if (y <= this.position.y) return;
    this.position.y = y;
    this.prevPosition.y = y;
    this.renderPosition.y = y;
    if (this.velocity.y < 0) this.velocity.y = 0;
    this.body.setTranslation({ x: this.position.x, y, z: this.position.z }, true);
  }

  // ---------- Per-frame visuals ----------

  /**
   * Interpolate the rendered position and smoothly rotate/squash the mesh.
   * @param {number} dt - frame delta
   * @param {number} alpha - fraction (0..1) of the way between the last two physics steps
   * @param {number} cameraYaw - camera yaw for aim-locked facing
   * @param {boolean} lockToCamera - face camera yaw (aiming, building, firing) instead of movement
   */
  updateVisual(dt, alpha, cameraYaw, lockToCamera) {
    // Linear interpolation between physics states removes stutter when display Hz != physics Hz.
    this.renderPosition.lerpVectors(this.prevPosition, this.position, alpha);
    this.group.position.copy(this.renderPosition);

    // Smoothly squash the mesh height toward the collider height (crouch animation).
    const hK = 1 - Math.exp(-14 * dt);
    this.visualHeight += (this.height - this.visualHeight) * hK;
    this.bodyPivot.scale.y = this.visualHeight / PLAYER_CONFIG.standHeight;

    // Pick the facing target: camera yaw when locked, otherwise the direction of travel.
    let targetYaw = this.facingYaw;
    if (lockToCamera) {
      targetYaw = cameraYaw;
    } else {
      const hSpeed = Math.hypot(this.velocity.x, this.velocity.z);
      // A velocity of (-sin y, -cos y) corresponds to yaw y, so yaw = atan2(-vx, -vz).
      if (hSpeed > 0.3) targetYaw = Math.atan2(-this.velocity.x, -this.velocity.z);
    }

    // Rotate along the shortest arc: wrap the difference into [-PI, PI] first.
    let diff = targetYaw - this.facingYaw;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    const turnRate = lockToCamera ? 22 : 12;
    this.facingYaw += diff * (1 - Math.exp(-turnRate * dt));
    this.group.rotation.y = this.facingYaw;

    const horizontalSpeed = Math.hypot(this.velocity.x, this.velocity.z);
    const maxSpeed = this.crouched ? PLAYER_CONFIG.crouchSpeed : PLAYER_CONFIG.walkSpeed;
    const speedFactor = THREE.MathUtils.clamp(horizontalSpeed / maxSpeed, 0, 1);
    const gaitTarget = horizontalSpeed > 0.12 ? speedFactor : 0;
    this.gaitWeight += (gaitTarget - this.gaitWeight) * (1 - Math.exp(-10 * dt));
    if (this.gaitWeight > 0.001) {
      this.gaitPhase += dt * Math.PI * 2 * (0.9 + speedFactor * 0.9);
    }

    // Convert velocity to the character's local space for a readable 8-way stride.
    const sinYaw = Math.sin(this.facingYaw);
    const cosYaw = Math.cos(this.facingYaw);
    const localRight = cosYaw * this.velocity.x - sinYaw * this.velocity.z;
    const localForward = -(sinYaw * this.velocity.x + cosYaw * this.velocity.z);
    const strafe = THREE.MathUtils.clamp(localRight / maxSpeed, -1, 1) * this.gaitWeight;
    const backwards = localForward < -0.35 ? -1 : 1;
    const leftStride = Math.sin(this.gaitPhase) * this.gaitWeight * backwards;
    const rightStride = -leftStride;
    const swingBlend = this.swingTimer > 0 ? 0.2 : 1;

    // Exaggerated opposing limbs, knee lift, and a soft double-bounce on each step.
    this.leftLeg.hip.rotation.x = leftStride * 0.78 + strafe * 0.18;
    this.rightLeg.hip.rotation.x = rightStride * 0.78 + strafe * 0.18;
    this.leftLeg.knee.rotation.x = Math.max(0, Math.cos(this.gaitPhase)) * 0.72 * this.gaitWeight;
    this.rightLeg.knee.rotation.x = Math.max(0, -Math.cos(this.gaitPhase)) * 0.72 * this.gaitWeight;
    this.leftArm.shoulder.rotation.x = -leftStride * 0.48 * swingBlend;
    this.rightArm.shoulder.rotation.x = -rightStride * 0.48 * swingBlend;
    this.leftArm.shoulder.rotation.z = -strafe * 0.12;
    this.rightArm.shoulder.rotation.z = -strafe * 0.12;
    this.bodyPivot.position.y = Math.abs(Math.sin(this.gaitPhase * 2)) * 0.055 * this.gaitWeight;
    this.bodyPivot.rotation.z = -strafe * 0.06
      + Math.sin(this.gaitPhase) * 0.035 * this.gaitWeight;

    // Harvesting-tool swing: wind up backward, strike forward, then settle back to rest.
    // Positive rotation.x tips the tool's top toward +Z (behind the player), negative swings it forward.
    if (this.swingTimer > 0) {
      this.swingTimer = Math.max(0, this.swingTimer - dt);
      const t = 1 - this.swingTimer / 0.35; // 0 -> 1 over the swing
      let angle;
      if (t < 0.3) angle = THREE.MathUtils.lerp(-0.25, 0.9, t / 0.3); // wind-up
      else if (t < 0.6) angle = THREE.MathUtils.lerp(0.9, -1.3, (t - 0.3) / 0.3); // strike
      else angle = THREE.MathUtils.lerp(-1.3, -0.25, (t - 0.6) / 0.4); // recover
      this.pickaxePivot.rotation.x = angle;
    } else {
      this.pickaxePivot.rotation.x = -0.25 + Math.sin(this.gaitPhase + Math.PI / 2) * 0.32 * this.gaitWeight;
    }
    this.pickaxePivot.rotation.y = Math.sin(this.gaitPhase) * 0.14 * this.gaitWeight;
    this.pickaxePivot.rotation.z = Math.cos(this.gaitPhase) * 0.12 * this.gaitWeight;
  }

  /**
   * World-space muzzle position of the held rifle, rotated by the given yaw.
   * Used for parallax-corrected hitscan (the bullet leaves the gun, not the camera).
   */
  getMuzzlePosition(out, yaw) {
    const scale = this.visualHeight / PLAYER_CONFIG.standHeight;
    const lx = 0.36; // right of center
    const ly = 1.2 * scale; // hip height, lowered when crouched
    const lz = -0.78; // in front of the body (barrel tip of the enlarged weapons)
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    // Rotate the local (x, z) offset around Y: x' = x cos + z sin, z' = -x sin + z cos.
    return out.set(
      this.renderPosition.x + lx * c + lz * s,
      this.renderPosition.y + ly,
      this.renderPosition.z - lx * s + lz * c
    );
  }

  setVisible(visible) {
    this.group.visible = visible;
  }
}
