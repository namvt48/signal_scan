import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const angle = THREE.MathUtils.degToRad;
const defaultAzimuth = angle(17), defaultPolar = angle(78);

export function createView(canvas, renderer, invalidate) {
  const camera = new THREE.PerspectiveCamera(30, 1, 0.06, 90);
  const controls = new OrbitControls(camera, canvas);
  controls.target.set(0, 1.44, 0);
  controls.enablePan = false;
  controls.enableDamping = true;
  controls.dampingFactor = 0.11;
  controls.rotateSpeed = 0.65;
  controls.zoomSpeed = 0.82;
  controls.minPolarAngle = angle(17);
  controls.maxPolarAngle = angle(87.5);
  controls.mouseButtons.RIGHT = THREE.MOUSE.ROTATE;
  controls.touches.TWO = THREE.TOUCH.DOLLY_ROTATE;
  controls.addEventListener('change', invalidate);
  const spherical = new THREE.Spherical(), delta = new THREE.Vector3();
  let homeDistance = 0;

  function applyPose() {
    camera.position.setFromSpherical(spherical).add(controls.target);
    controls.update();
    invalidate();
  }
  function reset() {
    // Exhaust pointer damping before replacing the pose, including on quick resets.
    controls.enableDamping = false;
    controls.update();
    spherical.set(homeDistance, defaultPolar, defaultAzimuth);
    applyPose();
    controls.enableDamping = true;
  }
  function adjust(azimuth, polar, factor) {
    spherical.setFromVector3(delta.subVectors(camera.position, controls.target));
    spherical.theta += azimuth;
    spherical.phi = THREE.MathUtils.clamp(spherical.phi+polar, controls.minPolarAngle, controls.maxPolarAngle);
    spherical.radius = THREE.MathUtils.clamp(spherical.radius*factor, controls.minDistance, controls.maxDistance);
    applyPose();
  }
  function resize() {
    const { clientWidth: w, clientHeight: h } = canvas;
    if (!(w && h)) return;
    const aspect = w/h, previous = homeDistance;
    homeDistance = Math.max(4.03, 5.12/aspect)/(2*Math.tan(angle(15)));
    controls.minDistance = Math.max(2.15, homeDistance*0.36);
    controls.maxDistance = homeDistance*2.2;
    renderer.setSize(w, h, false);
    camera.aspect = aspect;
    camera.setViewOffset(w, h, w >= 740 ? -Math.round(w*0.065) : 0, w >= 740 ? Math.round(h*0.035) : 0, w, h);
    camera.updateProjectionMatrix();
    if (!previous) reset(); else adjust(0, 0, homeDistance/previous);
  }
  canvas.addEventListener('keydown', event => {
    const step = angle(8);
    const action = {
      ArrowLeft: () => adjust(-step,0,1), ArrowRight: () => adjust(step,0,1),
      ArrowUp: () => adjust(0,-step,1), ArrowDown: () => adjust(0,step,1),
      '+': () => adjust(0,0,0.85), '=': () => adjust(0,0,0.85), '-': () => adjust(0,0,1/0.85), Home: reset,
    }[event.key];
    if (action) { event.preventDefault(); action(); }
  });
  document.querySelector('#reset-view').addEventListener('click', reset);
  document.querySelector('#zoom-in').addEventListener('click', () => adjust(0,0,0.85));
  document.querySelector('#zoom-out').addEventListener('click', () => adjust(0,0,1/0.85));
  new ResizeObserver(resize).observe(canvas);
  resize();
  return { camera, update: () => controls.update() };
}
