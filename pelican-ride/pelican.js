import * as THREE from 'three';
import { group, mat, mesh } from './forms.js';
import { fitHeadgear } from './pelican-kit.js';

const TAU = 2 * Math.PI;
const HIP = [-0.41, 1.62];
const GRIP = [0.62, 1.63];
const SHOULDER = [-0.38, 2.015];
const col = (hex) => new THREE.Color(hex);
const ink = {
  porcelain: col('#fff4db'), belly: col('#bcc7be'), nape: col('#dfcda9'),
  pearl: col('#f1ead4'), shell: col('#dedfcf'), chalk: col('#fff7e4'),
  slate: col('#405760'), ocean: col('#304951'), coal: col('#23383e'),
  beak: col('#f5c076'), ridge: col('#e8a16b'), nail: col('#d1764e'),
  gular: col('#efad50'), folds: col('#dc8540'), rail: col('#ffcf79'),
  mouth: col('#694637'),
};
const sat = (x) => Math.max(0, Math.min(1, x));
const ease = (x) => { const t = sat(x); return t * t * (3 - 2 * t); };

// Shape-preserving Hermite interpolation keeps the little edges of the bill from
// overshooting, and makes a single fair surface from the belly to the crown.
function fair(rows, divisions = 3) {
  const slopes = rows.map((row, i) => row.map((v, j) => {
    if (!i) return rows[1][j] - v;
    if (i === rows.length - 1) return v - rows[i - 1][j];
    const a = v - rows[i - 1][j], b = rows[i + 1][j] - v;
    return a * b > 0 ? 2 * a * b / (a + b) : 0;
  }));
  const samples = [rows[0]];
  for (let i = 0; i < rows.length - 1; i++) {
    for (let j = 1; j <= divisions; j++) {
      const t = j / divisions, h = t * t * (3 - 2 * t);
      samples.push(rows[i].map((v, k) => v + (rows[i + 1][k] - v) * h
        + t * (1 - t) * ((1 - t) * slopes[i][k] - t * slopes[i + 1][k])));
    }
  }
  return samples;
}

// All feather blades on one moving part are welded-ring islands in one draw.
function clay() { return { xyz: [], colors: [], faces: [] }; }

function rings(batch, steps, sides, sample) {
  const { xyz, colors, faces } = batch, start = xyz.length / 3;
  const p = new THREE.Vector3(), color = new THREE.Color();
  const angles = Array.from({ length: sides }, (_, j) => [Math.cos(TAU * j / sides), Math.sin(TAU * j / sides)]);
  for (let i = 0; i < steps; i++) {
    for (const [c, s] of angles) {
      sample(i, c, s, p, color);
      xyz.push(p.x, p.y, p.z); colors.push(color.r, color.g, color.b);
    }
  }
  for (let i = 0; i < steps - 1; i++) {
    for (let j = 0; j < sides; j++) {
      const a = start + i * sides + j, d = start + i * sides + (j + 1) % sides;
      faces.push(a, a + sides, d, a + sides, d + sides, d);
    }
  }
  for (const i of [0, steps - 1]) {
    const rim = start + i * sides, center = xyz.length / 3;
    p.set(0, 0, 0);
    for (let j = 0; j < sides; j++) {
      const k = (rim + j) * 3;
      p.x += xyz[k]; p.y += xyz[k + 1]; p.z += xyz[k + 2];
    }
    xyz.push(p.x / sides, p.y / sides, p.z / sides);
    colors.push(colors[rim * 3], colors[rim * 3 + 1], colors[rim * 3 + 2]);
    for (let j = 0; j < sides; j++) {
      const a = rim + j, b = rim + (j + 1) % sides;
      faces.push(center, i ? b : a, i ? a : b);
    }
  }
}

function fire(parent, batch, roughness, name) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(batch.xyz, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(batch.colors, 3));
  geo.setIndex(batch.faces); geo.computeVertexNormals();
  const material = mat(0xffffff, roughness);
  material.vertexColors = true;
  const object = mesh(parent, geo, material);
  object.name = name;
  return object;
}

// Horizontal stations: altitude, back and breast silhouettes, half breadth.
const plumage = fair([
  [1.396, -.486, -.365, .030], [1.412, -.570, -.295, .127],
  [1.463, -.725, -.183, .218], [1.548, -.864, -.102, .300],
  [1.660, -.992, -.024, .353], [1.786, -1.058, .044, .371],
  [1.897, -1.045, .103, .353], [2.010, -.961, .154, .318],
  [2.098, -.816, .175, .276], [2.170, -.617, .162, .226],
  [2.230, -.406, .120, .188], [2.308, -.269, .100, .160],
  [2.390, -.215, .139, .151], [2.463, -.175, .212, .157],
  [2.516, -.142, .313, .167], [2.558, -.108, .440, .183],
  [2.600, -.081, .510, .196], [2.658, -.067, .548, .208],
  [2.710, -.055, .538, .207], [2.766, -.022, .493, .190],
  [2.820, .031, .427, .150], [2.856, .103, .366, .105],
  [2.875, .190, .282, .044], [2.878, .229, .243, .009],
], 4);

function makeHide(batch) {
  rings(batch, plumage.length, 48, (i, c, s, p, color) => {
    const [y, back, front, wide] = plumage[i], chest = 1 - ease((y - 2.05) / .22);
    p.set((back + front + c * (front - back)) / 2, y, s * wide * (1 + .052 * c * chest));
    color.copy(ink.porcelain).lerp(ink.belly, .43 * (1 - ease((y - 1.39) / .50)));
    color.lerp(ink.nape, .37 * ease((y - 2.15) / .42) * (1 - c) / 2);
  });
}

// The eyewear conforms to the same skull that is visible beneath it.
function skullPoint(angle, y, side, gap, out) {
  let hi = plumage.length - 1, lo = 0;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (plumage[mid][0] < y) lo = mid; else hi = mid;
  }
  const a = plumage[lo], b = plumage[hi], t = sat((y - a[0]) / (b[0] - a[0]));
  const rear = a[1] + (b[1] - a[1]) * t, fore = a[2] + (b[2] - a[2]) * t;
  const width = a[3] + (b[3] - a[3]) * t;
  return out.set((fore + rear) / 2 + ((fore - rear) / 2 + gap) * Math.cos(angle),
    y, side * (width + gap) * Math.sin(angle));
}

function blade(batch, root, tip, face, width, depth, bow, base, tint) {
  const foot = new THREE.Vector3(...root), axis = new THREE.Vector3(...tip).sub(foot);
  const forward = axis.clone().normalize(), normal = new THREE.Vector3(...face);
  normal.addScaledVector(forward, -normal.dot(forward)).normalize();
  const across = new THREE.Vector3().crossVectors(forward, normal);
  rings(batch, 19, 16, (i, c, s, p, color) => {
    const t = i / 18, arc = Math.sin(Math.PI * t);
    const leaf = .009 + .991 * Math.pow(Math.max(0, Math.sin(Math.PI * Math.pow(t, .78))), .79);
    const keel = s > 0 ? Math.max(0, 1 - 5 * Math.abs(c)) * s : 0;
    p.copy(foot).addScaledVector(axis, t)
      .addScaledVector(across, width * leaf * c * (1 + .09 * c))
      .addScaledVector(normal, bow * arc + depth * leaf * (s + .12 * keel));
    color.copy(base).lerp(tint, .53 * t * t).multiplyScalar(.96 + .055 * Math.max(0, s) + .033 * keel);
  });
}

function makeTail(batch) {
  for (let j = -2; j <= 2; j++) {
    const spread = Math.abs(j);
    blade(batch, [-.63, 1.825, j * .045], [-1.378 + .054 * spread, 1.958 - .035 * spread, j * .117],
      [0, 1, j * .12], .083, .032, .032, spread === 1 ? ink.ocean : ink.coal, ink.slate);
  }
  for (const s of [-1, 1]) {
    blade(batch, [-.65, 1.976, .058 * s], [-1.243, 1.981, .121 * s], [0, 1, .20 * s],
      .104, .044, .038, ink.pearl, ink.shell);
    blade(batch, [-.020, 2.723, .031 * s], [-.182, 2.496, .044 * s], [-1, .10, .62 * s],
      .048, .027, .015, ink.pearl, ink.nape);
  }
}

// x, cutting edge, upper width/rise, pouch depth/width. The crease is a
// separate inset volume between the upper lip and the load-bearing lower rail.
const jawStations = [
  [.083, 2.502, .057, .026, .048, .063], [.145, 2.548, .128, .041, .162, .130],
  [.217, 2.584, .184, .060, .270, .177], [.314, 2.607, .202, .080, .330, .195],
  [.435, 2.618, .196, .093, .363, .194], [.559, 2.612, .185, .094, .353, .184],
  [.715, 2.598, .172, .089, .309, .172], [.924, 2.579, .148, .079, .243, .148],
  [1.135, 2.560, .122, .068, .163, .121], [1.323, 2.546, .094, .055, .085, .092],
  [1.438, 2.540, .065, .049, .041, .064], [1.493, 2.535, .044, .045, .016, .040],
  [1.514, 2.530, .032, .038, .005, .022],
];

function makePouch(parent) {
  const rows = fair(jawStations, 4), pouch = clay(), mouth = clay();
  rings(pouch, rows.length, 48, (i, c, s, p, color) => {
    const [x, edge, , , drop, width] = rows[i], down = Math.max(0, -s);
    const silk = Math.sin(Math.PI * i / (rows.length - 1));
    const pleat = ease(down * 6) * (1 - ease((down - .81) * 6))
      * (.5 + .5 * Math.cos(16.5 * down - .65 * silk)) ** 4 * silk;
    const thickness = Math.min(.021, .55 * width);
    p.set(x, edge - thickness + (s >= 0 ? .010 : drop) * s,
      width * c * (1 - .12 * down - .039 * pleat));
    color.copy(ink.gular).lerp(ink.folds, .40 * down + .11 * pleat)
      .lerp(ink.rail, .78 * (1 - ease(down * 6)));
  });
  rings(mouth, rows.length, 24, (i, c, s, p, color) => {
    const [x, edge, width] = rows[i];
    p.set(x, edge - .010 + .010 * s, .976 * width * c); color.copy(ink.mouth);
  });
  fire(parent, pouch, .56, 'Pleated gular pouch');
  fire(parent, mouth, .68, 'Recessed mouth');
}

function makeBill(parent) {
  makePouch(parent);
  const rows = fair([...jawStations.map(row => row.slice(0, 4)),
    [1.532, 2.524, .028, .032], [1.544, 2.510, .023, .027],
    [1.548, 2.492, .017, .019], [1.543, 2.477, .010, .011], [1.532, 2.470, .002, .002],
  ], 4);
  const bill = clay();
  rings(bill, rows.length, 44, (i, c, s, p, color) => {
    const [x, y, width, rise] = rows[i];
    const a = rows[Math.max(0, i - 1)], b = rows[Math.min(rows.length - 1, i + 1)];
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
    const spine = Math.max(0, s) ** 20;
    const h = s > 0 ? rise * (.91 * s ** 1.3 + .09 * spine) : Math.min(.009, rise) * s;
    p.set(x - dy / len * h, y + dx / len * h, c * width);
    const blush = .37 * spine * ease((x - .37) / .29);
    color.copy(ink.beak).lerp(ink.ridge, blush).lerp(ink.nail, .92 * ease((x - 1.425) / .103));
  });
  fire(parent, bill, .36, 'Upper mandible and hooked nail');
}

const wingStations = fair([
  [-.872, 1.914, .239, .012, .010], [-.772, 1.942, .276, .094, .057],
  [-.619, 1.980, .299, .143, .096], [-.453, 2.010, .298, .147, .114],
  [-.320, 2.003, .303, .143, .111], [-.155, 1.961, .317, .117, .095],
  [.023, 1.884, .334, .096, .079], [.203, 1.816, .345, .081, .070],
  [.376, 1.762, .352, .071, .059], [.530, 1.713, .334, .057, .052],
  [.609, 1.675, .307, .046, .047], [.644, 1.651, .302, .028, .035], [.652, 1.641, .304, .009, .020],
], 4);

function makeWing(parent, side) {
  const pivot = group(parent), local = group(pivot), batch = clay();
  pivot.position.set(...GRIP, side * .30);
  local.position.copy(pivot.position).multiplyScalar(-1);
  rings(batch, wingStations.length, 32, (i, c, s, p, color) => {
    const [x, y, z, height, breadth] = wingStations[i];
    p.set(x, y + height * s, side * z + breadth * c);
    const tip = ease((x - .344) / .24);
    color.copy(ink.porcelain).lerp(ink.shell, .27 * (1 - s)).lerp(ink.ocean, tip);
  });
  const feather = (a, b, width, depth, arch, color, end, up = .12) => {
    blade(batch, [a[0], a[1], a[2] * side], [b[0], b[1], b[2] * side],
      [0, up, side], width, depth, arch, color, end);
  };
  // Long black flight blades peek from beneath the overlapping ivory coverts.
  feather([-.414, 1.955, .323], [-1.294, 1.865, .175], .083, .040, .119, ink.coal, ink.ocean);
  feather([-.350, 1.929, .338], [-1.207, 1.775, .238], .087, .043, .116, ink.ocean, ink.coal);
  feather([-.349, 1.924, .346], [-1.096, 1.714, .264], .073, .040, .112, ink.slate, ink.coal);
  feather([-.341, 2.031, .342], [-1.118, 1.909, .223], .107, .047, .104, ink.shell, ink.nape);
  feather([-.222, 2.010, .346], [-1.023, 1.826, .272], .094, .045, .111, ink.pearl, ink.shell);
  feather([-.171, 1.985, .355], [-.867, 1.811, .314], .075, .042, .095, ink.chalk, ink.shell);
  feather([-.227, 2.047, .351], [-.767, 1.946, .370], .075, .041, .065, ink.porcelain, ink.pearl);
  feather([-.131, 1.948, .351], [.415, 1.741, .361], .054, .029, .047, ink.pearl, ink.shell, .28);
  feather([.226, 1.800, .366], [.638, 1.632, .323], .046, .026, .033, ink.slate, ink.coal, .25);
  feather([.296, 1.788, .333], [.661, 1.636, .288], .044, .020, .032, ink.ocean, ink.coal, .9);
  fire(local, batch, .59, side > 0 ? 'Starboard wing' : 'Port wing');
  return pivot;
}

export function createPelican(parent) {
  const root = group(parent), seat = group(root), body = group(seat);
  root.name = 'Pelican rider';
  seat.position.set(HIP[0], HIP[1], 0); body.position.set(-HIP[0], -HIP[1], 0);
  const white = clay();
  makeHide(white); makeTail(white); fire(body, white, .63, 'Porcelain plumage');
  makeBill(body); fitHeadgear(body, skullPoint);
  const wings = [makeWing(root, -1), makeWing(root, 1)];
  const sx = SHOULDER[0] - HIP[0], sy = SHOULDER[1] - HIP[1];
  const resting = Math.atan2(SHOULDER[1] - GRIP[1], SHOULDER[0] - GRIP[0]);
  return {
    root,
    pose(bob = 0, lean = 0) {
      seat.position.y = HIP[1] + bob; seat.rotation.z = lean;
      const c = Math.cos(lean), s = Math.sin(lean);
      const x = HIP[0] + sx * c - sy * s, y = HIP[1] + bob + sx * s + sy * c;
      const bend = Math.atan2(y - GRIP[1], x - GRIP[0]) - resting;
      wings[0].rotation.z = bend; wings[1].rotation.z = bend;
    },
  };
}
