import * as THREE from 'three';

// Pooled cube particles and bullet tracers: nothing is allocated while shooting.
const MAX_PARTICLES = 300;
const MAX_TRACERS = 32;
const TRACER_LIFE = 0.09;

export class Effects {
  constructor(scene) {
    this.mesh = new THREE.InstancedMesh(
      new THREE.BoxGeometry(0.09, 0.09, 0.09), new THREE.MeshBasicMaterial(), MAX_PARTICLES,
    );
    this.mesh.frustumCulled = false;
    this.particles = Array.from({ length: MAX_PARTICLES }, () => ({
      life: 0, position: new THREE.Vector3(), velocity: new THREE.Vector3(),
    }));
    this.next = 0;
    this.dummy = new THREE.Object3D();
    this.dummy.scale.setScalar(0);
    this.dummy.updateMatrix();
    const white = new THREE.Color(0xffffff);
    for (let i = 0; i < MAX_PARTICLES; i++) {
      this.mesh.setMatrixAt(i, this.dummy.matrix);
      this.mesh.setColorAt(i, white);
    }
    scene.add(this.mesh);
    this.color = new THREE.Color();

    this.tracers = Array.from({ length: MAX_TRACERS }, () => {
      const geometry = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
      const line = new THREE.Line(geometry, new THREE.LineBasicMaterial({ color: 0xffe9a0, transparent: true }));
      line.visible = false;
      line.frustumCulled = false;
      line.userData.life = 0;
      scene.add(line);
      return line;
    });
    this.nextTracer = 0;
  }

  burst(point, color, count) {
    this.color.setHex(color);
    for (let n = 0; n < count; n++) {
      const i = this.next;
      this.next = (this.next + 1) % MAX_PARTICLES;
      const p = this.particles[i];
      p.life = 0.35 + Math.random() * 0.25;
      p.position.copy(point);
      p.velocity.set(Math.random() - 0.5, Math.random() * 0.8, Math.random() - 0.5).multiplyScalar(6);
      this.mesh.setColorAt(i, this.color);
    }
    this.mesh.instanceColor.needsUpdate = true;
  }

  tracer(from, to) {
    const line = this.tracers[this.nextTracer];
    this.nextTracer = (this.nextTracer + 1) % MAX_TRACERS;
    const position = line.geometry.attributes.position;
    position.setXYZ(0, from.x, from.y, from.z);
    position.setXYZ(1, to.x, to.y, to.z);
    position.needsUpdate = true;
    line.userData.life = TRACER_LIFE;
    line.visible = true;
  }

  update(dt) {
    this.particles.forEach((p, i) => {
      if (p.life <= 0) return;
      p.life -= dt;
      p.velocity.y -= 18 * dt;
      p.position.addScaledVector(p.velocity, dt);
      this.dummy.position.copy(p.position);
      this.dummy.scale.setScalar(p.life > 0 ? Math.min(1, p.life * 4) : 0);
      this.dummy.updateMatrix();
      this.mesh.setMatrixAt(i, this.dummy.matrix);
    });
    this.mesh.instanceMatrix.needsUpdate = true;
    for (const line of this.tracers) {
      if (!line.visible) continue;
      line.userData.life -= dt;
      line.material.opacity = Math.max(0, line.userData.life / TRACER_LIFE);
      if (line.userData.life <= 0) line.visible = false;
    }
  }
}
