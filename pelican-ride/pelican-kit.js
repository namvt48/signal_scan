import * as THREE from 'three';
import { ellipsoid, mat, mesh } from './forms.js';

const PI = Math.PI, TAU = 2 * PI;
const color = (hex) => new THREE.Color(hex);
const poppy = color('#d54535'), lacquer = color('#b7352c'), ivory = color('#fff5dc');
const foam = color('#26393b'), rubber = color('#354547'), webbing = color('#485552');
const frame = color('#193039'), glass = color('#102733'), sky = color('#355e6b');
const gleam = color('#95b9bd');

function clay() { return { xyz: [], colors: [], faces: [] }; }

function vertex(batch, point, paint) {
  batch.xyz.push(point.x, point.y, point.z); batch.colors.push(paint.r, paint.g, paint.b);
}

function quad(batch, a, b, c, d, flip) {
  if (flip) batch.faces.push(a, d, b, b, d, c);
  else batch.faces.push(a, b, d, b, c, d);
}

function patch(batch, rows, cols, at, flip = false) {
  const base = batch.xyz.length / 3, p = new THREE.Vector3(), k = new THREE.Color();
  for (let i = 0; i <= rows; i++) {
    for (let j = 0; j <= cols; j++) {
      at(i / rows, j / cols, p, k, i); vertex(batch, p, k);
      if (i < rows && j < cols) {
        const a = base + i * (cols + 1) + j, b = a + cols + 1;
        quad(batch, a, b, b + 1, a + 1, flip);
      }
    }
  }
}

function finish(parent, batch, roughness, metalness, name) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(batch.xyz, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(batch.colors, 3));
  geometry.setIndex(batch.faces); geometry.computeVertexNormals();
  const material = mat(0xffffff, roughness, metalness);
  material.vertexColors = true;
  const object = mesh(parent, geometry, material); object.name = name;
}

function tube(batch, points, radius, paint, segments, closed = false) {
  const curve = new THREE.CatmullRomCurve3(points, closed), centers = curve.getSpacedPoints(segments);
  const { normals, binormals } = curve.computeFrenetFrames(segments, closed);
  patch(batch, segments, 10, (_u, v, p, k, i) => {
    const a = TAU * v;
    p.copy(centers[i]).addScaledVector(normals[i], -radius * Math.cos(a))
      .addScaledVector(binormals[i], radius * Math.sin(a)); k.copy(paint);
  });
}

const helmet = { x: .205, y: 2.769, rx: .352, rz: .247, height: .312, pitch: .035 };

// Each longitudinal panel goes from brow to nape. The fairing narrows toward
// the brow; the sweep leaves the ivory lanes a little wider over the crown.
function helmetAt(u, v, inset, out) {
  const a = PI * u;
  const bend = .060 * Math.sin(a) - .034 * Math.cos(a);
  const cross = (v + bend * Math.sin(PI * v)) * PI / 2, radial = Math.cos(cross);
  const x = radial * Math.cos(a), y = radial * Math.sin(a), z = Math.sin(cross);
  const h = helmet;
  return out.set(h.x + (h.rx - inset) * x - .024 * y,
    h.y + h.pitch * x + (h.height - inset) * y - .53 * inset,
    (h.rz - inset) * z * (1 - .032 * x));
}

function rimAt(phi, inset, drop, out) {
  const h = helmet, x = Math.cos(phi);
  return out.set(h.x + (h.rx - inset) * x, h.y + h.pitch * x - drop,
    (h.rz - inset) * Math.sin(phi) * (1 - .032 * x));
}

function slot(u, lo, hi) {
  return u <= lo || u >= hi ? 0 : Math.sin(PI * (u - lo) / (hi - lo)) ** .73;
}

function opening(edge, u) {
  const at = Math.abs(edge);
  if (at === .19) return .038 * slot(u, .15, .54) + .032 * slot(u, .64, .88);
  if (at === .66) return .057 * slot(u, .083, .54) + .047 * slot(u, .63, .92);
  return 0;
}

function shellWall(shell, edge, inward, paint) {
  if (Math.abs(edge) !== .19 && Math.abs(edge) !== .66) return;
  patch(shell, 72, 3, (u, depth, p, k) => {
    const gap = opening(edge, u), bevel = Math.min(1, gap / .009);
    helmetAt(u, edge + inward * gap, .0022 + .024 * bevel * depth, p);
    k.copy(paint).lerp(foam, .34 + .58 * depth);
  }, inward > 0);
}

function helmetShell(shell, liner) {
  const edges = [-1, -.868, -.825, -.66, -.44, -.19, .19, .44, .66, .825, .868, 1];
  for (let i = 0; i < edges.length - 1; i++) {
    const lo = edges[i], hi = edges[i + 1], mid = Math.abs((lo + hi) / 2);
    const cream = (mid > .19 && mid < .44) || (mid > .825 && mid < .868);
    const paint = cream ? ivory : poppy;
    patch(shell, 72, Math.max(4, Math.ceil(26 * (hi - lo))), (u, t, p, k) => {
      const left = lo + opening(lo, u), right = hi - opening(hi, u);
      helmetAt(u, left + (right - left) * t, .0022 * Math.cos(PI * t) ** 12, p);
      k.copy(paint); if (!cream) k.lerp(lacquer, .15 * mid * mid);
    });
    shellWall(shell, lo, 1, paint); shellWall(shell, hi, -1, paint);
  }
  patch(liner, 44, 38, (u, v, p, k) => {
    helmetAt(u, 2 * v - 1, .024, p); k.copy(foam);
  });
  const bead = [[.0016, .0005], [.0004, .0045], [.002, .011], [.008, .019],
    [.018, .0235], [.035, .024], [.074, .015], [.128, .012]];
  patch(liner, 96, bead.length - 1, (u, v, p, k) => {
    const j = Math.round(v * (bead.length - 1));
    rimAt(TAU * u, bead[j][0], bead[j][1], p); k.copy(rubber).lerp(foam, j / bead.length);
  });
}

function lensOutline() {
  return new THREE.CatmullRomCurve3([
    [.225, 2.719], [.270, 2.743], [.504, 2.758], [.885, 2.769],
    [1.294, 2.774], [1.708, 2.769], [1.973, 2.754], [2.031, 2.736],
    [1.980, 2.710], [1.786, 2.681], [1.518, 2.652], [1.258, 2.637],
    [1.012, 2.638], [.765, 2.650], [.529, 2.671], [.314, 2.692],
  ].map(([angle, y]) => new THREE.Vector3(angle, y, 0)), true, 'catmullrom', .42);
}

function lensPoint(skull, side, edge, r, lift, p) {
  const a = 1.124 + (edge.x - 1.124) * r, y = 2.707 + (edge.y - 2.707) * r;
  return skull(a, y, side, .022 + .018 * (1 - r * r) + lift, p);
}

function lensSkin(batch, skull, side, outline) {
  const count = 64, start = batch.xyz.length / 3, p = new THREE.Vector3(), k = new THREE.Color();
  const points = outline.getPoints(count);
  const paint = () => k.copy(glass).lerp(sky, Math.max(0, Math.min(.93, (p.y - 2.642) * 7.05)));
  lensPoint(skull, side, points[0], 0, 0, p); vertex(batch, p, paint());
  for (let row = 1; row <= 8; row++) {
    const base = start + 1 + (row - 1) * count;
    for (let j = 0; j < count; j++) {
      lensPoint(skull, side, points[j], row / 8, 0, p); vertex(batch, p, paint());
      const a = base + j, b = base + (j + 1) % count;
      if (row === 1) batch.faces.push(start, side > 0 ? a : b, side > 0 ? b : a);
      else quad(batch, a - count, a, b, b - count, side < 0);
    }
  }
  // The reflected horizon is painted into the curved glass, not onto a flat card.
  const edge = new THREE.Vector3();
  patch(batch, 30, 2, (u, v, out, paintColor) => {
    outline.getPoint(.119 + .231 * u, edge);
    const r = .751 + .093 * u + (2 * v - 1) * .064 * Math.sin(PI * u);
    lensPoint(skull, side, edge, r, .0018, out);
    paintColor.copy(sky).lerp(gleam, .46 + .31 * Math.sin(PI * u));
  }, side > 0);
}

function ribbon(batch, skull, side, stops, width, depth, paint) {
  const curve = new THREE.CatmullRomCurve3(stops.map(([a, y, gap]) =>
    new THREE.Vector3(a, y, gap)), false, 'catmullrom', .41);
  const path = curve.getPoints(30), n = new THREE.Vector3(), across = new THREE.Vector3();
  const ca = new THREE.Vector3(), cy = new THREE.Vector3(), tangent = new THREE.Vector3();
  const centers = path.map(({ x, y, z }) => skull(x, y, side, z, new THREE.Vector3()));
  let last = -1;
  patch(batch, path.length - 1, 12, (_u, v, p, k, i) => {
    if (i !== last) {
      const { x, y, z } = path[i], center = centers[i];
      skull(x + .003, y, side, z, ca).sub(center); skull(x, y + .0006, side, z, cy).sub(center);
      n.crossVectors(cy, ca).normalize().multiplyScalar(side);
      tangent.subVectors(centers[Math.min(i + 1, path.length - 1)], centers[Math.max(0, i - 1)]).normalize();
      across.crossVectors(tangent, n).normalize(); last = i;
    }
    const a = TAU * v, c = Math.cos(a), s = Math.sin(a);
    p.copy(centers[i]).addScaledVector(across, width * Math.sign(c) * Math.abs(c) ** .44)
      .addScaledVector(n, depth * Math.sign(s) * Math.abs(s) ** .48);
    k.copy(paint).multiplyScalar(.89 + .11 * Math.max(0, s));
  });
}

function retainers(batch, skull, side) {
  const join = [1.724, 2.523, .0085];
  ribbon(batch, skull, side, [[2.418, 2.759, .088], [2.376, 2.719, .024],
    [2.306, 2.645, .008], [2.058, 2.564, .007], join], .011, .0036, webbing);
  ribbon(batch, skull, side, [[1.241, 2.801, .063], [1.279, 2.747, .008],
    [1.419, 2.669, .0065], [1.535, 2.595, .007], join], .011, .0036, webbing);
  ribbon(batch, skull, side, [join, [1.451, 2.475, .007], [1.179, 2.428, .0065],
    [.858, 2.391, .007], [.469, 2.366, .007], [0, 2.356, .007]], .012, .0038, webbing);
}

function spectacles(parent, skull, liner, optics, mounts) {
  const outline = lensOutline(), brass = mat('#bd9e63', .34, .52);
  const p = new THREE.Vector3();
  for (const s of [-1, 1]) {
    retainers(liner, skull, s); lensSkin(optics, skull, s, outline);
    const rim = outline.getPoints(36).slice(0, -1).map(edge => lensPoint(skull, s, edge, 1, .002, new THREE.Vector3()));
    tube(mounts, rim, .0095, frame, 68, true);
    ribbon(mounts, skull, s, [[2.002, 2.736, .027], [2.189, 2.738, .022],
      [2.460, 2.732, .019], [2.735, 2.717, .015], [2.942, 2.686, .012]], .012, .006, frame);
    skull(1.724, 2.523, s, .015, p);
    ellipsoid(parent, brass, p.x, p.y, p.z, .020, .014, .0055);
    const stud = rimAt(s * 2.33, -.001, .007, new THREE.Vector3());
    ellipsoid(parent, brass, stud.x, stud.y, stud.z, .011, .009, .006);
    skull(2.113, 2.737, s, .029, p);
    ellipsoid(parent, brass, p.x, p.y, p.z, .009, .0042, .004);
  }
  const bridge = [[.246, 2.728], [.132, 2.736], [0, 2.740], [-.132, 2.736], [-.246, 2.728]]
    .map(([a, y]) => skull(Math.abs(a), y, a >= 0 ? 1 : -1, .029, new THREE.Vector3()));
  tube(mounts, bridge, .010, frame, 22);
}

export function fitHeadgear(parent, skullPoint) {
  const shell = clay(), liner = clay(), optics = clay(), mounts = clay();
  helmetShell(shell, liner); spectacles(parent, skullPoint, liner, optics, mounts);
  finish(parent, shell, .27, .035, 'Striped lacquer helmet');
  finish(parent, liner, .74, 0, 'Vent wells, edge binding and chin straps');
  finish(parent, optics, .19, .12, 'Marine lenses');
  finish(parent, mounts, .28, .10, 'Spectacle frames');
}
