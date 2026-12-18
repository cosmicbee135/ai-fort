import * as THREE from 'three';

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function createRoomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (byte) => ROOM_ALPHABET[byte % ROOM_ALPHABET.length]).join('');
}

export class MultiplayerClient {
  constructor(onMessage, onDisconnect) {
    this.onMessage = onMessage;
    this.onDisconnect = onDisconnect;
    this.socket = null;
    this.ready = false;
  }

  connect(roomCode) {
    if (!/^[A-Z0-9]{6}$/.test(roomCode)) {
      return Promise.reject(new Error('Room codes must be 6 letters or numbers.'));
    }

    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${protocol}//${location.host}/api/rooms/${roomCode}`);
    this.socket = socket;
    this.ready = false;

    return new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.close();
        reject(new Error('The room server did not respond. Try again shortly.'));
      }, 10000);

      const fail = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(new Error('Could not join that room. Check the code and try again.'));
      };

      socket.addEventListener('message', (event) => {
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          socket.close(1008, 'Invalid server message');
          return;
        }

        if (message.type === 'error' && !settled) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(message.message || 'Could not join that room.'));
          socket.close(1008, 'Room connection rejected');
          return;
        }

        if (message.type === 'welcome' && !settled) {
          settled = true;
          clearTimeout(timeout);
          this.ready = true;
          resolve(message);
          return;
        }
        if (this.ready) this.onMessage(message);
      });

      socket.addEventListener('error', fail);
      socket.addEventListener('close', () => {
        if (!settled) fail();
        this.ready = false;
        if (this.socket === socket) this.socket = null;
        this.onDisconnect();
      });
    });
  }

  sendState(position, yaw) {
    const socket = this.socket;
    if (!this.ready || socket?.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify({
        type: 'state',
        x: position.x,
        y: position.y,
        z: position.z,
        yaw,
      }));
    } catch {
      socket.close(1011, 'Unable to send player state');
    }
  }
}

export class RemotePlayer {
  constructor(scene, state) {
    this.id = state.id;
    this.target = new THREE.Vector3(state.x, state.y, state.z);
    this.targetYaw = state.yaw;
    this.group = new THREE.Group();
    const color = this._colorForId(state.id);
    const bodyMaterial = new THREE.MeshStandardMaterial({ color, roughness: 0.65 });
    const darkMaterial = new THREE.MeshStandardMaterial({ color: 0x18232d, roughness: 0.5 });

    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.31, 0.5, 4, 10), bodyMaterial);
    body.position.y = 1.15;
    body.castShadow = true;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.22, 12, 8), bodyMaterial);
    head.position.y = 1.62;
    head.castShadow = true;
    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.12, 0.08), darkMaterial);
    visor.position.set(0, 1.64, -0.19);
    const pack = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.5, 0.22), darkMaterial);
    pack.position.set(0, 1.15, 0.32);
    for (const mesh of [body, head, visor, pack]) {
      mesh.castShadow = true;
      this.group.add(mesh);
    }
    this.group.position.copy(this.target);
    this.group.rotation.y = this.targetYaw;
    scene.add(this.group);
    this.scene = scene;
  }

  _colorForId(id) {
    let hash = 0;
    for (const character of id) hash = (hash * 31 + character.charCodeAt(0)) | 0;
    return new THREE.Color().setHSL((Math.abs(hash) % 360) / 360, 0.68, 0.58);
  }

  setState(state) {
    this.target.set(state.x, state.y, state.z);
    this.targetYaw = state.yaw;
  }

  update(dt) {
    this.group.position.lerp(this.target, 1 - Math.exp(-14 * dt));
    let yawDiff = this.targetYaw - this.group.rotation.y;
    yawDiff = Math.atan2(Math.sin(yawDiff), Math.cos(yawDiff));
    this.group.rotation.y += yawDiff * (1 - Math.exp(-14 * dt));
  }

  dispose() {
    this.scene.remove(this.group);
    const disposedMaterials = new Set();
    this.group.traverse((object) => {
      if (!object.isMesh) return;
      object.geometry.dispose();
      if (!disposedMaterials.has(object.material)) {
        object.material.dispose();
        disposedMaterials.add(object.material);
      }
    });
  }
}
