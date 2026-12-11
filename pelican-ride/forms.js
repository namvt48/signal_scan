import * as THREE from 'three';

const sphere = new THREE.SphereGeometry(1, 32, 24);
const up = new THREE.Vector3(0, 1, 0);
const direction = new THREE.Vector3();
const cylinders = new Map();

export function group(parent) {
  const node = new THREE.Group();
  parent?.add(node);
  return node;
}

export function mat(color, roughness = 0.55, metalness = 0) {
  return new THREE.MeshStandardMaterial({ color, roughness, metalness });
}

export function mesh(parent, geometry, material) {
  const node = new THREE.Mesh(geometry, material);
  node.castShadow = node.receiveShadow = true;
  parent.add(node);
  return node;
}

export function ellipsoid(parent, material, x, y, z, rx, ry, rz) {
  const node = mesh(parent, sphere, material);
  node.position.set(x, y, z);
  node.scale.set(rx, ry, rz);
  return node;
}

// Unit-length cylinders let animated bones reuse their topology as their joints move.
export function aimRod(node, ax, ay, az, bx, by, bz) {
  direction.set(bx - ax, by - ay, bz - az);
  const length = direction.length();
  node.position.set((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2);
  node.scale.y = length;
  if (length > 0) node.quaternion.setFromUnitVectors(up, direction.divideScalar(length));
}

export function rod(parent, material, from, to, radius, endRadius = radius) {
  const key = `${radius}:${endRadius}`;
  if (!cylinders.has(key)) cylinders.set(key, new THREE.CylinderGeometry(endRadius, radius, 1, 16));
  const node = mesh(parent, cylinders.get(key), material);
  aimRod(node, ...from, ...to);
  return node;
}

export function tube(parent, material, points, radius, segments = 24) {
  const curve = new THREE.CatmullRomCurve3(points.map(([x, y, z]) => new THREE.Vector3(x, y, z)));
  return mesh(parent, new THREE.TubeGeometry(curve, segments, radius, 8, false), material);
}
