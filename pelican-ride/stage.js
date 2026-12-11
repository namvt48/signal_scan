import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { mat, mesh } from './forms.js';

const WIDTH = 2.24, DEPTH = 0.95;
const scratch = new THREE.Object3D();

function lighting(scene, renderer) {
  const env = new RoomEnvironment();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(env, 0.045).texture;
  scene.environmentIntensity = 0.52;
  env.dispose();
  pmrem.dispose();
  scene.add(new THREE.HemisphereLight(0xe6f6fa, 0xc5af90, 1.15));
  const key = new THREE.DirectionalLight(0xffebd2, 2.05);
  key.position.set(-3.8, 6, 4.6);
  key.target.position.set(0, 1, 0);
  key.castShadow = true;
  key.shadow.mapSize.set(1536, 1536);
  Object.assign(key.shadow.camera, { left: -3.5, right: 3.5, top: 3.5, bottom: -3.5, near: 0.2, far: 15 });
  key.shadow.camera.updateProjectionMatrix();
  key.shadow.normalBias = 0.009;
  key.shadow.bias = -0.00018;
  const rim = new THREE.DirectionalLight(0xd5efff, 1.2);
  rim.position.set(3.2, 4, -4);
  scene.add(key, key.target, rim);
}

function band(scene, material, profile) {
  const strip = new THREE.LatheGeometry(profile.map(([r, y]) => new THREE.Vector2(r, y)), 160);
  const edge = mesh(scene, strip, material);
  edge.scale.set(WIDTH, 1, DEPTH);
}

function horizontal(scene, geometry, material, y) {
  const plane = new THREE.Mesh(geometry, material);
  plane.rotation.x = -Math.PI/2;
  plane.position.y = y;
  scene.add(plane);
  return plane;
}

function contactShadow(scene) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext('2d');
  const gradient = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  for (const [at, alpha] of [[0, 0.42], [0.56, 0.32], [0.77, 0.16], [1, 0]]) {
    gradient.addColorStop(at, `rgba(22,43,41,${alpha})`);
  }
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 128, 128);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  const material = new THREE.MeshBasicMaterial({ map, transparent: true, depthWrite: false, toneMapped: false });
  const footprint = horizontal(scene, new THREE.PlaneGeometry(2, 2), material, -0.211);
  footprint.scale.set(2.7, 1.24, 1);
  for (const x of [-0.97, 1]) {
    const contact = horizontal(scene, new THREE.PlaneGeometry(2, 2), material, 0.002);
    contact.position.x = x;
    contact.scale.set(0.21, 0.095, 1);
  }
}

function road(scene) {
  band(scene, mat(0x214b4e, 0.37), [[0, -0.206], [0.969, -0.206], [0.986, -0.196], [0.996, -0.171], [1, -0.14], [1, -0.086]]);
  band(scene, mat(0x87c3aa, 0.42), [[1, -0.086], [1, -0.063]]);
  band(scene, mat(0xf3e5bd, 0.44), [[1, -0.063], [1, -0.047]]);
  band(scene, mat(0x4c6868, 0.72), [[1, -0.047], [1, -0.027], [0.996, -0.010], [0.987, -0.001]]);
  const cap = horizontal(scene, new THREE.CircleGeometry(1, 160), mat(0x536e70, 0.92), -0.001);
  cap.scale.set(WIDTH*0.987, DEPTH*0.987, 1);
  cap.receiveShadow = true;
  const line = horizontal(scene, new THREE.RingGeometry(0.900, 0.908, 144), mat(0xd2d9c0, 0.84), 0.0005);
  line.scale.set(WIDTH, DEPTH, 1);
  line.receiveShadow = true;
  contactShadow(scene);
}

// Clip markings at the board's ends before wrapping them to the opposite side.
function roadMarks(scene) {
  const count = 7, half = 1.68, span = 2*half, length = 0.19;
  const marks = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 0.002, 0.016), mat(0xf4dfac, 0.85), count);
  marks.receiveShadow = true;
  marks.frustumCulled = false;
  marks.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  scene.add(marks);
  return distance => {
    for (let i = 0; i < count; i++) {
      const x = THREE.MathUtils.euclideanModulo(i*span/count-distance, span)-half;
      const extent = Math.max(0.0001, Math.min(length, half-x, x+half));
      scratch.position.set(x, 0.003, -0.48);
      scratch.rotation.set(0, 0, 0);
      scratch.scale.set(extent, 1, 1);
      scratch.updateMatrix();
      marks.setMatrixAt(i, scratch.matrix);
    }
    marks.instanceMatrix.needsUpdate = true;
  };
}

function slipstream(scene) {
  const lanes = [[0.61,-0.16,0.24],[0.78,0.19,0.84],[1.02,-0.38,0.47],[1.16,0.16,0.05],
    [1.41,-0.21,0.77],[1.55,-0.42,0.25],[1.76,-0.13,0.60],[1.97,-0.35,0.12],[2.09,-0.18,0.77]];
  const shape = new THREE.LatheGeometry([[0,-0.5],[0.66,-0.34],[1,0.17],[0.75,0.42],[0,0.5]].map(([x,y])=>new THREE.Vector2(x,y)),8);
  shape.rotateZ(-Math.PI/2);
  const paint = new THREE.MeshBasicMaterial({ transparent:true, opacity:0.8, depthWrite:false, toneMapped:false });
  const lines = new THREE.InstancedMesh(shape, paint, lanes.length);
  const colors = [0x46767a, 0xfff5d6, 0xc7804d, 0x68968d];
  for (let i=0; i<lanes.length; i++) lines.setColorAt(i, new THREE.Color(colors[i%colors.length]));
  lines.frustumCulled = false;
  lines.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  scene.add(lines);
  return (distance, speed) => {
    lines.visible = speed > 0;
    if (!lines.visible) return;
    const power = speed/36;
    paint.opacity = 0.60+0.33*power;
    for (let i=0; i<lanes.length; i++) {
      const [height,z,offset] = lanes[i], t = (distance*(0.16+0.02*(i%3))+offset)%1;
      const pulse = Math.sin(Math.PI*t), width = (0.27+power*0.77)*(0.79+0.18*(i%3))*pulse;
      scratch.position.set(-1.05-1.18*t-0.11*(i%2), height+0.026*Math.sin(5*t+i), z);
      scratch.rotation.set(0, 0, 0.012*Math.sin(i+3*t));
      scratch.scale.set(Math.max(0.0001,width), 0.013*pulse+0.0001, 0.011*pulse+0.0001);
      scratch.updateMatrix();
      lines.setMatrixAt(i, scratch.matrix);
    }
    lines.instanceMatrix.needsUpdate = true;
  };
}

export function createStage(scene, renderer) {
  lighting(scene, renderer);
  road(scene);
  const marks = roadMarks(scene), wind = slipstream(scene);
  return (distance, speed) => { marks(distance); wind(distance, speed); };
}
