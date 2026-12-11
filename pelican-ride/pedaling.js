import * as THREE from 'three';
import { aimRod, ellipsoid, group, mat, mesh, rod, tube } from './forms.js';

export const GEAR = 48 / 18;
// A 700c touring tire has a loaded radius of about 34 cm (0.56 scene units).
export const METRES_PER_CRANK_RADIAN = 0.34 * GEAR;
const THIGH = 0.19, SHIN = 0.665, SHANK = 0.565;
const skin = mat(0xe99a4d), web = mat(0xeaa357), ridge = mat(0xf5bc75), feather = mat(0xf0e7ce);

function webbedFoot(parent) {
  const foot = group(parent);
  const outline = new THREE.Shape();
  outline.moveTo(-0.104, 0.004);
  outline.quadraticCurveTo(-0.079, 0.033, -0.046, 0.034);
  outline.quadraticCurveTo(0.009, 0.048, 0.097, 0.075);
  outline.quadraticCurveTo(0.122, 0.081, 0.111, 0.063);
  outline.quadraticCurveTo(0.083, 0.027, 0.116, 0.019);
  outline.quadraticCurveTo(0.164, 0.011, 0.176, 0.003);
  outline.quadraticCurveTo(0.181, -0.005, 0.158, -0.007);
  outline.quadraticCurveTo(0.080, -0.015, 0.113, -0.047);
  outline.quadraticCurveTo(0.145, -0.075, 0.115, -0.073);
  outline.quadraticCurveTo(0.015, -0.049, -0.046, -0.031);
  outline.quadraticCurveTo(-0.090, -0.035, -0.104, 0.004);
  const pad = new THREE.ExtrudeGeometry(outline, {
    depth: 0.013, bevelEnabled: true, bevelThickness: 0.005, bevelSize: 0.006,
    bevelSegments: 3, curveSegments: 8,
  });
  pad.rotateX(-Math.PI / 2);
  mesh(foot, pad, web).position.y = 0.007;
  ellipsoid(foot, skin, -0.073, 0.039, 0, 0.056, 0.037, 0.039);
  for (const [x, z] of [[0.106, -0.069], [0.17, 0], [0.126, 0.066], [-0.114, 0.029]]) {
    tube(foot, ridge, [[-0.073, 0.043, 0], [-0.032, 0.036, 0.18*z],
      [0.62*x, 0.026, 0.70*z], [x, 0.022, z]], 0.0065, 10);
  }
  return foot;
}

function leg(parent, side) {
  const start = [0, 0, 0], end = [0, 1, 0];
  return {
    side, foot: webbedFoot(parent), thigh: rod(parent, feather, start, end, 0.105, 0.075),
    shin: rod(parent, skin, start, end, 0.065, 0.042), shank: rod(parent, skin, start, end, 0.042, 0.03),
    knee: ellipsoid(parent, feather, 0, 0, 0, 0.077, 0.079, 0.075),
    hock: ellipsoid(parent, skin, 0, 0, 0, 0.046, 0.051, 0.043),
  };
}

// The true knee is tucked into the plumage. The visible rearward bend is the hock.
function poseLeg(l, a, bob) {
  const c = Math.cos(a), s = Math.sin(a), z = 0.245*l.side, hipY = 1.62+bob;
  const pedalX = -0.12+0.215*c, pedalY = 0.54-0.215*s;
  const pitch = -0.02-0.037*s, cp = Math.cos(pitch), sp = Math.sin(pitch);
  l.foot.position.set(pedalX, pedalY, z);
  l.foot.rotation.z = pitch;
  const ankleX = pedalX-0.073*cp-0.048*sp, ankleY = pedalY-0.073*sp+0.048*cp;
  const thighPitch = 0.79+0.17*s, kx = -0.41+THIGH*Math.cos(thighPitch), ky = hipY-THIGH*Math.sin(thighPitch);
  const dx = ankleX-kx, dy = ankleY-ky, d = Math.hypot(dx, dy);
  const proj = (SHIN*SHIN-SHANK*SHANK+d*d)/(2*d), bend = Math.sqrt(Math.max(0, SHIN*SHIN-proj*proj));
  const hx = kx+(dx*proj+dy*bend)/d, hy = ky+(dy*proj-dx*bend)/d;
  aimRod(l.thigh, -0.41, hipY, 0.195*l.side, kx, ky, z);
  aimRod(l.shin, kx, ky, z, hx, hy, z);
  aimRod(l.shank, hx, hy, z, ankleX, ankleY, z);
  l.knee.position.set(kx, ky, z);
  l.hock.position.set(hx, hy, z);
}

export function createLegs(parent) {
  const left = leg(parent, 1), right = leg(parent, -1);
  return (phase, bob) => { poseLeg(left, phase, bob); poseLeg(right, phase+Math.PI, bob); };
}
