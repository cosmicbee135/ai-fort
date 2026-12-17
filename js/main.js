import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { Player } from './player.js';
import { ThirdPersonCamera } from './camera.js';
import { BuildingSystem } from './building.js';
import { CombatSystem } from './weapons.js';
import { EditSystem } from './editing.js';
import { Effects } from './effects.js';
import { Health } from './health.js';
import { Inventory } from './inventory.js';

const FIXED_DT = 1 / 60;
const SPAWN_POINT = new THREE.Vector3(2, 0.1, 6);

class Input {
  constructor(lockTarget) {
    this.lockTarget = lockTarget;
    this.down = new Set();
    this.pressed = new Set();
    this.primary = false;
    this.secondary = false;
    this.jumpQueued = false;
    this.wheelSteps = 0;

    window.addEventListener('wheel', (event) => {
      if (this.isLocked() && event.deltaY !== 0) this.wheelSteps += Math.sign(event.deltaY);
    }, { passive: true });

    window.addEventListener('keydown', (event) => {
      if (!this.isLocked()) return;
      if (event.code === 'Space' || event.ctrlKey || event.code.startsWith('Arrow')) event.preventDefault();
      if (!event.repeat) {
        this.pressed.add(event.code);
        if (event.code === 'Space') this.jumpQueued = true;
      }
      this.down.add(event.code);
    });

    window.addEventListener('keyup', (event) => this.down.delete(event.code));

    window.addEventListener('mousedown', (event) => {
      if (!this.isLocked()) return;
      if (event.button === 0) { this.primary = true; this.pressed.add('Mouse0'); }
      if (event.button === 2) { this.secondary = true; this.pressed.add('Mouse2'); }
    });

    window.addEventListener('mouseup', (event) => {
      if (event.button === 0) this.primary = false;
      if (event.button === 2) this.secondary = false;
    });

    window.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  isLocked() {
    return document.pointerLockElement === this.lockTarget;
  }

  beginFrame() {
    this.pressed.clear();
  }

  consumeJump() {
    if (!this.jumpQueued) return false;
    this.jumpQueued = false;
    return true;
  }

  consumePressed(code) {
    const pressed = this.pressed.has(code);
    if (pressed) this.pressed.delete(code);
    return pressed;
  }

  reset() {
    this.down.clear();
    this.pressed.clear();
    this.primary = false;
    this.secondary = false;
    this.jumpQueued = false;
    this.wheelSteps = 0;
  }

  get moveForward() {
    return (this.down.has('KeyW') ? 1 : 0) - (this.down.has('KeyS') ? 1 : 0);
  }

  get moveRight() {
    return (this.down.has('KeyD') ? 1 : 0) - (this.down.has('KeyA') ? 1 : 0);
  }

  /** Hold Shift to crouch. There is no sprint. */
  get crouch() {
    return this.down.has('ShiftLeft') || this.down.has('ShiftRight');
  }
}

async function init() {
  await RAPIER.init();

  const app = document.getElementById('app');
  const overlay = document.getElementById('overlay');
  const playButton = document.getElementById('play-button');

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x87b7d3);
  scene.fog = new THREE.Fog(0x87b7d3, 70, 190);

  const camera = new THREE.PerspectiveCamera(75, innerWidth / innerHeight, 0.05, 500);
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  app.appendChild(renderer.domElement);

  scene.add(new THREE.HemisphereLight(0xd8efff, 0x2d4a2d, 2.2));
  const sun = new THREE.DirectionalLight(0xfff3d4, 2.8);
  sun.position.set(45, 80, 25);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.left = -120;
  sun.shadow.camera.right = 120;
  sun.shadow.camera.top = 120;
  sun.shadow.camera.bottom = -120;
  scene.add(sun);

  const sea = new THREE.Mesh(
    new THREE.PlaneGeometry(500, 500),
    new THREE.MeshStandardMaterial({ color: 0x1d78a8, roughness: 0.25, metalness: 0.05 })
  );
  sea.rotation.x = -Math.PI / 2;
  sea.position.y = -0.45;
  scene.add(sea);

  const island = new THREE.Mesh(
    new THREE.CylinderGeometry(108, 108, 3, 64),
    new THREE.MeshStandardMaterial({ color: 0x668b42, roughness: 0.95 })
  );
  island.position.y = -1.5;
  island.receiveShadow = true;
  scene.add(island);

  const world = new RAPIER.World({ x: 0, y: -22, z: 0 });
  const islandBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  world.createCollider(
    RAPIER.ColliderDesc.cuboid(108, 1.5, 108).setTranslation(0, -1.5, 0),
    islandBody
  );

  const input = new Input(renderer.domElement);
  // The build, edit and combat modules read input through this small interface.
  const gameInput = {
    get locked() { return input.isLocked(); },
    down: (code) => (code === 'Mouse0' ? input.primary : code === 'Mouse2' ? input.secondary : input.down.has(code)),
    consume: (code) => input.consumePressed(code),
    pressed: (code) => input.pressed.has(code),
  };

  const player = new Player(scene, world, RAPIER, SPAWN_POINT);
  const cameraRig = new ThirdPersonCamera(camera, renderer.domElement, world, RAPIER);
  cameraRig.setExcludedCollider(player.collider);
  const health = new Health();
  const inventory = new Inventory();
  const effects = new Effects(scene);
  const building = new BuildingSystem(scene, world, player, cameraRig, effects);
  const crosshair = document.getElementById('crosshair');
  const combat = new CombatSystem(scene, world, player, cameraRig, building, effects, inventory, health, crosshair);
  const editing = new EditSystem(scene, world, player, cameraRig, building, combat);

  let mode = 'combat';
  let accumulator = 0;
  let lastTime = performance.now();

  const modeLabel = document.getElementById('mode-label');
  const buildBar = document.getElementById('build-bar');
  const buildSlots = Array.from(document.querySelectorAll('#build-bar .slot'));
  const rotateLabel = document.getElementById('rotate-label');
  const editStatus = document.getElementById('edit-status');

  function setMode(nextMode) {
    const previous = mode;
    mode = nextMode;
    building.setActive(mode === 'build');
    if (mode === 'build') inventory.cancelActions();
    if (mode === 'combat' && previous === 'build') combat.onEquip(); // the held item has to be pulled out again
  }

  // Only touch the DOM when something changed.
  let hudKey = '';
  function refreshHud() {
    const key = [mode, editing.active, editing.valid, editing.status, building.selectedType, building.rotationDegrees].join('|');
    if (key === hudKey) return;
    hudKey = key;
    const buildLike = mode === 'build' || editing.active;
    modeLabel.textContent = editing.active ? 'EDIT' : mode === 'build' ? 'BUILD' : 'COMBAT';
    modeLabel.classList.toggle('build', buildLike);
    buildBar.classList.toggle('active-mode', mode === 'build' && !editing.active);
    rotateLabel.classList.toggle('visible', mode === 'build' && !editing.active);
    rotateLabel.textContent = `Ramp +${building.rotationDegrees}°`;
    editStatus.textContent = editing.status;
    editStatus.classList.toggle('bad', editing.active && !editing.valid);
    for (const slot of buildSlots) slot.classList.toggle('active', slot.dataset.type === building.selectedType);
  }
  refreshHud();

  playButton.disabled = false;
  playButton.textContent = 'Click to Play';
  overlay.addEventListener('click', () => renderer.domElement.requestPointerLock());

  document.addEventListener('pointerlockchange', () => {
    const locked = document.pointerLockElement === renderer.domElement;
    overlay.classList.toggle('hidden', locked);
    if (!locked) {
      input.reset();
      playButton.textContent = 'Click to Resume';
    }
  });

  window.addEventListener('resize', () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
  });

  const SWITCH_KEYS = ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'KeyQ', 'KeyZ', 'KeyX', 'KeyC', 'KeyV'];

  function animate(now) {
    const frameDt = Math.min((now - lastTime) / 1000, 0.1);
    lastTime = now;
    accumulator += frameDt;

    // Any item or build key cancels an edit first, then does its normal job.
    if (editing.active && SWITCH_KEYS.some((k) => gameInput.pressed(k))) editing.cancel();
    if (gameInput.consume('KeyG')) {
      if (editing.active) editing.confirm();
      else editing.begin();
    }

    // Number keys and the wheel equip items and leave build mode.
    for (let i = 0; i < 6; i++) {
      if (input.consumePressed(`Digit${i + 1}`)) {
        if (mode === 'build') setMode('combat');
        inventory.select(i);
      }
    }
    if (input.wheelSteps !== 0) {
      if (mode === 'build') setMode('combat');
      inventory.cycle(Math.sign(input.wheelSteps));
      input.wheelSteps = 0;
    }
    // Z/X/C/V jump straight into build mode with that piece; Q toggles build mode.
    if (building.handleSelectKeys(gameInput) && mode !== 'build') setMode('build');
    if (input.consumePressed('KeyQ')) setMode(mode === 'build' ? 'combat' : 'build');

    const def = inventory.currentDef;
    const aiming = input.secondary && mode === 'combat' && !editing.active && def?.kind === 'gun';

    // Fixed 60 Hz physics, decoupled from the display refresh rate.
    while (accumulator >= FIXED_DT) {
      player.fixedUpdate(FIXED_DT, input, cameraRig.yaw, { aiming });
      world.step();
      accumulator -= FIXED_DT;
    }

    const landingSpeed = player.consumeLandingSpeed();
    if (landingSpeed > 15) {
      health.damage((landingSpeed - 15) * 9, { bypassShield: true });
    }
    if (player.consumeFellOut()) {
      health.reset();
      editing.cancel();
      setMode('combat');
    }

    inventory.update(frameDt, health);
    if (editing.active) editing.step(gameInput);
    else if (mode === 'build') building.step(gameInput, frameDt);
    else combat.update(gameInput, frameDt, aiming);

    player.setHeldItem(mode === 'build' ? 'none' : def ? def.held : 'pickaxe');

    // The character always faces where the camera points.
    const alpha = Math.min(1, accumulator / FIXED_DT);
    player.updateVisual(frameDt, alpha, cameraRig.yaw, true);
    cameraRig.update(frameDt, player.renderPosition, { aiming, crouched: player.crouched });

    effects.update(frameDt);
    building.update(frameDt);
    editing.render(frameDt);
    combat.render(frameDt, camera, mode === 'build' || editing.active);
    refreshHud();

    health.update(frameDt);
    if (health.isDead) {
      player.teleport(SPAWN_POINT);
      health.reset();
      editing.cancel();
      setMode('combat');
    }

    renderer.render(scene, camera);
    input.beginFrame();
    requestAnimationFrame(animate);
  }

  requestAnimationFrame(animate);
}

init().catch((error) => {
  console.error('Failed to start BoxBattles:', error);
  const playButton = document.getElementById('play-button');
  playButton.disabled = true;
  playButton.textContent = 'Unable to load game';
});
