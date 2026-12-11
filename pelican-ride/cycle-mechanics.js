import * as THREE from 'three';
import { group, mat, mesh, rod } from './forms.js';

const TAU = 2 * Math.PI;
const REAR = [-.97, .56], FRONT = [1, .56], BB = [-.12, .54];
const THROW = .215, CHAIN_Z = .118, BIG_R = .15, SMALL_R = BIG_R * 18 / 48;

// Rigid pieces share a draw per finish. Bake in the parent's space, never into a
// borrowed primitive: the wheels, pedal blocks, and the rider can share geometry.
export function bakeHardware(parent) {
  parent.updateWorldMatrix(true, true);
  const inverse = parent.matrixWorld.clone().invert(), byMaterial = new Map();
  parent.traverse(o => {
    if (!o.isMesh || o.isInstancedMesh) return;
    if (!byMaterial.has(o.material)) byMaterial.set(o.material, []);
    byMaterial.get(o.material).push(o);
  });
  for (const [material, parts] of byMaterial) {
    if (parts.length < 2) continue;
    let vertices = 0, indices = 0;
    for (const { geometry: g } of parts) {
      vertices += g.attributes.position.count;
      indices += g.index ? g.index.count : g.attributes.position.count;
    }
    const pos = new Float32Array(vertices * 3), norms = new Float32Array(pos.length);
    const cols = material.vertexColors ? new Float32Array(pos.length) : null;
    const faces = vertices > 65535 ? new Uint32Array(indices) : new Uint16Array(indices);
    const xf = new THREE.Matrix4(), normal = new THREE.Matrix3(), v = new THREE.Vector3();
    let offset = 0, fi = 0;
    for (const part of parts) {
      const g = part.geometry, a = g.attributes;
      xf.multiplyMatrices(inverse, part.matrixWorld);
      normal.getNormalMatrix(xf);
      for (let i = 0; i < a.position.count; i++) {
        const dest = (i + offset) * 3;
        v.fromBufferAttribute(a.position, i).applyMatrix4(xf).toArray(pos, dest);
        v.fromBufferAttribute(a.normal, i).applyNormalMatrix(normal).toArray(norms, dest);
        if (cols) v.fromBufferAttribute(a.color, i).toArray(cols, dest);
      }
      const count = g.index ? g.index.count : a.position.count;
      for (let i = 0; i < count; i++) faces[fi++] = offset + (g.index ? g.index.getX(i) : i);
      offset += a.position.count;
      part.removeFromParent();
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(norms, 3));
    if (cols) g.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    g.setIndex(new THREE.BufferAttribute(faces, 1));
    mesh(parent, g, material);
  }
}

// The profile runs from the near bead, around the crown, to the far bead. Each
// station is an actual radius and Z coordinate, not an overlapping second tire.
function turnedProfile(parent, material, profile, mirror, steps) {
  const rings = mirror ? [...profile, ...profile.slice(0, -1).reverse().map(([r,z,c]) => [r,-z,c])] : profile;
  const pos = [], colors = [], faces = [], tint = new THREE.Color();
  for (let j = 0; j < rings.length; j++) {
    const [r, z, color] = rings[j];
    tint.set(color);
    for (let i = 0; i < steps; i++) {
      const a = TAU * i / steps, n = (i + 1) % steps, k = j * steps;
      pos.push(r * Math.cos(a), r * Math.sin(a), z);
      colors.push(tint.r, tint.g, tint.b);
      if (j < rings.length - 1) faces.push(k+i,k+i+steps,k+n+steps, k+i,k+n+steps,k+n);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  g.setIndex(faces); g.computeVertexNormals();
  return mesh(parent, g, material);
}

function crossedSpokes(wheel, p) {
  const count = 36, y = new THREE.Vector3(0, 1, 0);
  const p2 = [[.00235,0],[.00235,.952],[.0041,.955],[.0041,.991],[.0052,1]];
  const g = new THREE.LatheGeometry(p2.map(([r,h]) => new THREE.Vector2(r,h)), 7);
  const colors = [], light = new THREE.Color('#a4b7b6'), nipple = new THREE.Color('#d2b887');
  for (let i = 0; i < g.attributes.position.count; i++) {
    const c = g.attributes.position.getY(i) >= .955 ? nipple : light;
    colors.push(c.r,c.g,c.b);
  }
  g.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  const spokes = new THREE.InstancedMesh(g, p.machined, count);
  const transform = new THREE.Object3D(), direction = new THREE.Vector3();
  for (let i = 0; i < count; i++) {
    const side = i % 2 ? -1 : 1, leading = Math.floor(i / 2) % 2 ? -1 : 1;
    const rim = TAU * (i + .5) / count, flange = rim + leading * 3 * (2 * TAU / count);
    transform.position.set(.044 * Math.cos(flange), .044 * Math.sin(flange), side * .062);
    direction.set(.478 * Math.cos(rim), .478 * Math.sin(rim), side * .006).sub(transform.position);
    transform.scale.set(1, direction.length(), 1);
    transform.quaternion.setFromUnitVectors(y, direction.normalize());
    transform.updateMatrix(); spokes.setMatrixAt(i, transform.matrix);
  }
  spokes.name = '36 spokes · alternating flange, three-cross';
  spokes.instanceMatrix.needsUpdate = true; spokes.receiveShadow = true;
  spokes.computeBoundingSphere(); wheel.add(spokes);
}

function makeWheel(p) {
  const w = group();
  turnedProfile(w, p.tire, [
    [.495,.019,'#303734'],[.501,.025,'#343b36'],[.504,.030,'#393c34'],
    [.505,.031,'#a97d53'],[.512,.0368,'#d1a574'],[.519,.0393,'#e4bd90'],
    [.522,.0397,'#e9c698'],[.525,.0398,'#dcb482'],[.535,.0369,'#c69664'],
    [.54,.0342,'#b58960'],[.541,.0334,'#34403c'],[.549,.027,'#34413e'],
    [.5555,.0172,'#283333'],[.559,.0085,'#2d3836'],[.56,0,'#303a38']
  ], true, 96);
  // A soft box section with a distinct machined brake track and a closed inner bed.
  turnedProfile(w, p.machined, [
    [.474,0,'#758680'],[.475,.010,'#91a09a'],[.482,.022,'#c6d3ca'],
    [.484,.025,'#879b97'],[.485,.0258,'#bdcec9'],[.497,.0258,'#d6ddd4'],
    [.499,.0248,'#839794'],[.502,.021,'#cbd6cc'],[.501,0,'#8b9b94']
  ], true, 96);
  turnedProfile(w, p.machined, [
    [.004,.089,'#5b6869'],[.021,.089,'#c0cfcc'],[.026,.083,'#899e9c'],
    [.026,.071,'#a8b8b3'],[.049,.069,'#bac9bc'],[.052,.066,'#d3d8c4'],
    [.052,.060,'#849a95'],[.046,.058,'#b8c6bb'],[.032,.055,'#aebeb9'],
    [.026,.039,'#8ba19c'],[.023,0,'#b1c1b9']
  ], true, 40);
  crossedSpokes(w, p);
  const a = TAU / 8, v = r => [r * Math.cos(a), r * Math.sin(a), 0];
  rod(w, p.brass, v(.441), v(.478), .0041);
  rod(w, p.rubber, v(.437), v(.45), .0059);
  bakeHardware(w);
  return w;
}

function gearWheel(teeth, r, front) {
  const sh = new THREE.Shape();
  for (let i = 0; i < teeth; i++) {
    for (const [fraction, add] of [[0,-.0044],[.19,-.0039],[.35,.0036],[.58,.0043],[.74,-.0031]]) {
      const a = -TAU * (i + fraction) / teeth, radius = r + add;
      if (!i && !fraction) sh.moveTo(radius * Math.cos(a), radius * Math.sin(a));
      else sh.lineTo(radius * Math.cos(a), radius * Math.sin(a));
    }
  }
  sh.closePath();
  const n = front ? 5 : 4;
  for (let i = 0; i < n; i++) {
    const mid = TAU * (i + .5) / n, h = new THREE.Path();
    if (front) {
      const at = (rad, angle) => [rad*Math.cos(mid+angle),rad*Math.sin(mid+angle)];
      h.moveTo(...at(.038, -.18));
      h.quadraticCurveTo(...at(.052,-.36), ...at(.109,-.43));
      h.quadraticCurveTo(...at(.126,-.44), ...at(.126,-.31));
      h.absarc(0,0,.126,mid-.31,mid+.31,false);
      h.quadraticCurveTo(...at(.126,.44), ...at(.11,.43));
      h.quadraticCurveTo(...at(.046,.33), ...at(.038,.13));
      h.quadraticCurveTo(...at(.032,0), ...at(.038,-.18));
    } else h.absarc(.035*Math.cos(mid),.035*Math.sin(mid),.008,0,TAU,false);
    sh.holes.push(h);
  }
  const g = new THREE.ExtrudeGeometry(sh, { depth:.007, bevelEnabled:false, curveSegments:6 });
  g.translate(0,0,-.0035);
  return g;
}

function boss(parent, m, x, y, z, r, length, sides = 24) {
  const g = new THREE.CylinderGeometry(r,r,length,sides);
  g.rotateX(Math.PI / 2);
  const o = mesh(parent,g,m); o.position.set(x,y,z);
  return o;
}

function makeArms(p) {
  const sh = new THREE.Shape();
  sh.moveTo(-.023,-.004);
  sh.bezierCurveTo(-.023,-.037,.017,-.035,.052,-.021);
  sh.bezierCurveTo(.117,-.013,.167,-.012,.199,-.017);
  sh.bezierCurveTo(.242,-.026,.245,.020,.211,.020);
  sh.bezierCurveTo(.158,.016,.095,.013,.043,.025);
  sh.bezierCurveTo(.006,.034,-.021,.025,-.023,-.004);
  const g = new THREE.ExtrudeGeometry(sh,{depth:.010, bevelEnabled:true, bevelThickness:.0025, bevelSize:.0025, bevelSegments:2, curveSegments:8});
  g.translate(0,0,-.005);
  const arms = group();
  mesh(arms,gearWheel(48, BIG_R, true),p.chrome).position.z = CHAIN_Z;
  boss(arms,p.steel,0,0,0,.030,.322);
  for (let i = 0; i < 5; i++) {
    const a = TAU*i/5;
    boss(arms,p.brass,.112*Math.cos(a),.112*Math.sin(a),CHAIN_Z+.005,.007,.005,12);
  }
  for (const s of [-1,1]) {
    const arm = mesh(arms,g,p.chrome); arm.position.z = s*.160; arm.rotation.z = s<0 ? Math.PI : 0;
    boss(arms,p.steel,0,0,s*.170,.016,.005,6);
    boss(arms,p.chrome,s*THROW,0,s*.181,.011,.047,20);
  }
  bakeHardware(arms);
  return arms;
}

function pedalBlock(p, s) {
  const pedal = group();
  const sh = new THREE.Shape();
  sh.moveTo(-.076,0); sh.lineTo(.076,0); sh.quadraticCurveTo(.085,0,.085,-.009);
  sh.lineTo(.085,-.019); sh.quadraticCurveTo(.085,-.027,.076,-.027);
  sh.lineTo(-.076,-.027); sh.quadraticCurveTo(-.085,-.027,-.085,-.019);
  sh.lineTo(-.085,-.009); sh.quadraticCurveTo(-.085,0,-.076,0);
  const g = new THREE.ExtrudeGeometry(sh,{depth:.099,bevelEnabled:false,curveSegments:4});
  g.translate(0,0,-.0495); mesh(pedal,g,p.rubber);
  const sidePlate = new THREE.BoxGeometry(.162,.012,.004);
  for (const z of [-.051,.051]) mesh(pedal,sidePlate,p.chrome).position.set(0,-.014,z);
  const reflector = new THREE.BoxGeometry(.004,.010,.059);
  for (const x of [-.085,.085]) mesh(pedal,reflector,p.amber).position.set(x,-.013,0);
  boss(pedal,p.steel,0,-.014,s*.055,.007,.004,8);
  // The block sits just below its inboard spindle. Its flat top is local y=0.
  rod(pedal,p.chrome,[0,0,-s*.052],[0,-.014,-s*.047],.010);
  bakeHardware(pedal);
  return pedal;
}

function chainPath() {
  const dx = BB[0]-REAR[0], dy = BB[1]-REAR[1], d = Math.hypot(dx,dy);
  const ux=dx/d, uy=dy/d, k=(SMALL_R-BIG_R)/d, q=Math.sqrt(1-k*k);
  const up = Math.atan2(k*uy+q*ux, k*ux-q*uy), down = Math.atan2(k*uy-q*ux,k*ux+q*uy);
  const topX=Math.cos(up), topY=Math.sin(up), lowX=Math.cos(down), lowY=Math.sin(down);
  const straight = d*q, frontArc = BIG_R*((up-down+TAU)%TAU), rearArc = SMALL_R*((down-up+TAU)%TAU);
  const length = 2*straight+frontArc+rearArc;
  const rtX=REAR[0]+SMALL_R*topX, rtY=REAR[1]+SMALL_R*topY;
  const ftX=BB[0]+BIG_R*topX, ftY=BB[1]+BIG_R*topY;
  const fbX=BB[0]+BIG_R*lowX, fbY=BB[1]+BIG_R*lowY;
  const rbX=REAR[0]+SMALL_R*lowX, rbY=REAR[1]+SMALL_R*lowY;
  function sample(s, out) {
    s %= length;
    if (s < straight) return out.set(rtX+(ftX-rtX)*s/straight,rtY+(ftY-rtY)*s/straight);
    s -= straight;
    if (s < frontArc) return out.set(BB[0]+BIG_R*Math.cos(up-s/BIG_R), BB[1]+BIG_R*Math.sin(up-s/BIG_R));
    s -= frontArc;
    if (s < straight) return out.set(fbX+(rbX-fbX)*s/straight,fbY+(rbY-fbY)*s/straight);
    s -= straight;
    return out.set(REAR[0]+SMALL_R*Math.cos(down-s/SMALL_R), REAR[1]+SMALL_R*Math.sin(down-s/SMALL_R));
  }
  return { length, sample };
}

function linkGeometry(pitch, m) {
  const h = pitch/2, r = .0051, sh = new THREE.Shape();
  sh.moveTo(-h,r); sh.quadraticCurveTo(0,.0019,h,r);
  sh.absarc(h,0,r,Math.PI/2,-Math.PI/2,true);
  sh.quadraticCurveTo(0,-.0019,-h,-r); sh.absarc(-h,0,r,-Math.PI/2,Math.PI/2,true);
  const plate = new THREE.ExtrudeGeometry(sh,{depth:.0022,bevelEnabled:false,curveSegments:3});
  const link = group();
  mesh(link,plate,m).position.z = .0056;
  mesh(link,plate,m).position.z = -.0078;
  boss(link,m,-h,0,0,.0038,.018,8);
  bakeHardware(link);
  return link.children[0].geometry;
}

function runningChain(root) {
  const path = chainPath(), nominalPitch = TAU*BIG_R/48;
  const count = 2*Math.round(path.length/(2*nominalPitch)), pitch = path.length/count;
  const finish = mat('#ffffff',.40,.36);
  const chain = new THREE.InstancedMesh(linkGeometry(pitch,finish),finish,count);
  chain.name = 'Roller chain · 48:18'; chain.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  const outer = new THREE.Color('#899a94'), inner = new THREE.Color('#4b605e');
  for (let i=0; i<count; i++) chain.setColorAt(i,i%2 ? inner : outer);
  chain.receiveShadow = true; root.add(chain);
  chain.boundingSphere = new THREE.Sphere(new THREE.Vector3((BB[0]+REAR[0])/2,BB[1],CHAIN_Z),.64);
  const a = new THREE.Vector2(), b = new THREE.Vector2(), xf = new THREE.Matrix4();
  let previous = NaN;
  return t => {
    if (t === previous) return;
    previous = t;
    // Advancing two pitches reproduces exactly the same alternating pattern.
    const phase = ((t*48/TAU % 2 + 2) % 2)*pitch;
    path.sample(phase,a);
    for (let i=0; i<count; i++) {
      path.sample(phase+(i+1)*pitch,b);
      const x = (b.x-a.x)/pitch, y = (b.y-a.y)/pitch;
      xf.set(x,-y,0,(a.x+b.x)/2, y,x,0,(a.y+b.y)/2, 0,0,i%2 ? .77:1,CHAIN_Z, 0,0,0,1);
      chain.setMatrixAt(i,xf); a.copy(b);
    }
    chain.instanceMatrix.needsUpdate = true;
  };
}

export function installMechanics(root, p) {
  const front = makeWheel(p), rear = front.clone(true);
  front.name = 'wheel-front'; rear.name = 'wheel-rear';
  front.position.set(...FRONT,0); rear.position.set(...REAR,0);
  root.add(front,rear);
  boss(rear,p.steel,0,0,.100,.030,.040);
  mesh(rear,gearWheel(18,SMALL_R,false),p.steel).position.z = CHAIN_Z;
  const cranks = makeArms(p); cranks.name = 'crankset'; cranks.position.set(...BB,0); root.add(cranks);
  const near = pedalBlock(p,1), far = pedalBlock(p,-1);
  near.name = 'pedal-positive-z'; far.name = 'pedal-negative-z';
  near.position.set(THROW,0,.245); far.position.set(-THROW,0,-.245); cranks.add(near,far);
  const moveChain = runningChain(root);
  return function pose(crankAngle,wheelAngle) {
    front.rotation.z = rear.rotation.z = -wheelAngle;
    cranks.rotation.z = -crankAngle;
    near.rotation.z = far.rotation.z = crankAngle;
    moveChain(crankAngle);
  };
}
