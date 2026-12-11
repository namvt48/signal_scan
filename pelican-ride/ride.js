import * as THREE from 'three';
import { createBicycle } from './bicycle.js';
import { createPelican } from './pelican.js';
import { createLegs, GEAR, METRES_PER_CRANK_RADIAN } from './pedaling.js';
import { createStage } from './stage.js';
import { createView } from './view.js';

function rideControls(change) {
  const slider = document.querySelector('#speed');
  const toggle = document.querySelector('#ride-toggle');
  const speedOut = document.querySelector('#speed-output'), cadence = document.querySelector('#cadence');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let lastMoving = Number(slider.value);
  function sync() {
    const speed = Number(slider.value);
    if (speed > 0) lastMoving = speed;
    speedOut.value = String(speed);
    cadence.value = String(Math.round(speed/3.6/METRES_PER_CRANK_RADIAN*60/(2*Math.PI)));
    slider.style.setProperty('--fraction', `${speed/Number(slider.max)*100}%`);
    slider.setAttribute('aria-valuetext', `${speed} kilometres per hour`);
    toggle.dataset.moving = String(speed > 0);
    toggle.setAttribute('aria-label', speed > 0 ? 'Pause ride' : 'Resume ride');
    toggle.title = toggle.getAttribute('aria-label');
    change(speed);
  }
  toggle.addEventListener('click', () => { slider.value = Number(slider.value) ? 0 : lastMoving; sync(); });
  slider.addEventListener('input', sync);
  reduced.addEventListener('change', event => { if (event.matches) { slider.value = 0; sync(); } });
  if (reduced.matches) slider.value = 0;
  sync();
}

function ride(canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias:true, alpha:true, powerPreference:'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75));
  renderer.setClearColor(0x000000, 0);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.02;
  const scene = new THREE.Scene();
  const road = createStage(scene, renderer);
  const bicycle = createBicycle(scene), bird = createPelican(scene), legs = createLegs(scene);
  let frame = 0, lastTime = null, speed = 0, poseDirty = true;
  let crank = 0.32, distance = 0;
  const view = createView(canvas, renderer, invalidate);
  function invalidate() {
    if (!frame && !document.hidden) frame = requestAnimationFrame(render);
  }
  function render(now) {
    frame = 0;
    const dt = lastTime === null ? 0 : (now-lastTime)/1000;
    lastTime = now;
    if (speed || poseDirty) {
      const advance = speed/3.6*dt/METRES_PER_CRANK_RADIAN;
      crank += advance;
      distance += advance*GEAR*0.56;
      const bob = 0.008*(1-Math.cos(2*crank));
      bicycle.pose(crank, crank*GEAR);
      bird.pose(bob, 0.013*Math.sin(crank));
      legs(crank, bob);
      road(distance, speed);
      poseDirty = false;
    }
    view.update();
    renderer.render(scene, view.camera);
    if (speed) invalidate();
  }
  rideControls(value => { speed = value; lastTime = null; poseDirty = true; invalidate(); });
  document.addEventListener('visibilitychange', () => {
    lastTime = null;
    if (document.hidden) { cancelAnimationFrame(frame); frame = 0; } else invalidate();
  });
}

try {
  ride(document.querySelector('#ride-view'));
} catch (error) {
  console.error(error);
  const status = document.querySelector('#scene-error');
  status.hidden = false;
  for (const control of document.querySelectorAll('button, input')) control.disabled = true;
}
