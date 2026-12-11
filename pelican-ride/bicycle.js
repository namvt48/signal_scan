import * as THREE from 'three';
import { group, mat, mesh, ellipsoid, rod, tube } from './forms.js';
import { bakeHardware, installMechanics } from './cycle-mechanics.js';

const TAU = 2*Math.PI;
const BB = [-.12,.54,0], SEAT = [-.367,1.222,0];
const HEAD_BASE = [.677,1.134,0], HEAD_TOP = [.603,1.346,0];
const REAR = [-.97,.56,0], FRONT = [1,.56,0];
const MINT = '#49c6a4', IVORY = '#f4e8bd', INK = '#226b5d', GOLD = '#ddba75';
const up = new THREE.Vector3(0,1,0);

function finishes() {
  const vertex = (rough,metal) => {
    const m = mat(0xffffff,rough,metal); m.vertexColors = true; return m;
  };
  const glass = mat('#ffe7ae',.24,.12); glass.emissive.set('#ffc977'); glass.emissiveIntensity = .20;
  return {
    mint:mat(MINT,.26,.21), lug:mat('#329d85',.24,.26), deep:mat('#23564e',.29,.22),
    chrome:mat('#c4d1c9',.27,.58), steel:mat('#728b84',.35,.46), brass:mat('#d5a65a',.30,.49),
    cork:mat('#aa6d43',.58,.03), leather:mat('#773f2a',.53,.04), welt:mat('#b57446',.50,.04),
    rubber:mat('#35413c',.75,0), cable:mat('#384e49',.53,.08), amber:mat('#dc983e',.31,.11),
    ruby:mat('#b63e32',.27,.18), glass, fluting:mat('#f3d298',.22,.18),
    tire:vertex(.77,0), painted:vertex(.26,.21), machined:vertex(.31,.56), hide:vertex(.53,.035)
  };
}

const mix = (a,b,t) => a.map((x,i) => x+(b[i]-x)*t);
const v3 = a => new THREE.Vector3(...a);

function surface(parent, m, points, faces, colors) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position',new THREE.Float32BufferAttribute(points,3));
  if (colors) g.setAttribute('color',new THREE.Float32BufferAttribute(colors,3));
  g.setIndex(faces); g.computeVertexNormals();
  return mesh(parent,g,m);
}

function paintTube(parent,p,a,b,ra,rb,bands) {
  const d = v3(b).sub(v3(a)).normalize(), points = [], normals = [], colors = [], tint = new THREE.Color();
  const across = new THREE.Vector3(-d.y,d.x,0), n = 32;
  const faces = []; let start = 0;
  for (const [end,color] of bands) {
    const first = points.length/3; tint.set(color);
    for (const t of [start,end]) for (let i=0; i<n; i++) {
      const angle = TAU*i/n, c = Math.cos(angle), s = Math.sin(angle), radius = ra+(rb-ra)*t;
      points.push(a[0]+(b[0]-a[0])*t+across.x*s*radius,a[1]+(b[1]-a[1])*t+across.y*s*radius,c*radius);
      normals.push(across.x*s,across.y*s,c); colors.push(tint.r,tint.g,tint.b);
    }
    for (let i=0; i<n; i++) {
      const j = (i+1)%n;
      faces.push(first+i,first+n+i,first+n+j, first+i,first+n+j,first+j);
    }
    start = end;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position',new THREE.Float32BufferAttribute(points,3));
  g.setAttribute('normal',new THREE.Float32BufferAttribute(normals,3));
  g.setAttribute('color',new THREE.Float32BufferAttribute(colors,3));
  g.setIndex(faces); mesh(parent,g,p.painted);
}

// Two pointed tongues on each brazed socket. The edge rolls into the underlying tube.
function spearLug(parent,m,a,b,r,collar,point) {
  const d = v3(b).sub(v3(a)).normalize(), points = [], faces = [], n=48;
  for (let ring=0; ring<3; ring++) for (let i=0; i<n; i++) {
    const theta = TAU*i/n, peak = Math.max(0,Math.cos(2*theta))**3;
    const t = ring ? collar+point*peak : 0, rad = [r+.003,r+.0023,r-.0004][ring];
    points.push(a[0]+d.x*t-d.y*rad*Math.sin(theta),a[1]+d.y*t+d.x*rad*Math.sin(theta),rad*Math.cos(theta));
    if (ring < 2) {
      const k=ring*n, j=(i+1)%n; faces.push(k+i,k+i+n,k+j+n, k+i,k+j+n,k+j);
    }
  }
  surface(parent,m,points,faces);
}

function swiftMark(parent,p,a,b,side) {
  const d = v3(b).sub(v3(a)).normalize(), c = mix(a,b,.611), shape = new THREE.Shape();
  shape.moveTo(-.070,-.008); shape.quadraticCurveTo(-.025,-.006,.002,.002);
  shape.lineTo(.043,.015); shape.lineTo(.028,.004); shape.lineTo(.060,.004);
  shape.lineTo(.069,.000); shape.lineTo(.048,-.001);
  shape.quadraticCurveTo(.025,-.012,.002,-.008); shape.lineTo(-.039,-.015);
  shape.lineTo(-.023,-.008); shape.closePath();
  const g = new THREE.ShapeGeometry(shape,8), pos = g.attributes.position, radius = .0348;
  for (let i=0; i<pos.count; i++) {
    const x = pos.getX(i), theta = pos.getY(i)/radius;
    pos.setXYZ(i,c[0]+d.x*x-d.y*Math.sin(theta)*radius,c[1]+d.y*x+d.x*Math.sin(theta)*radius,side*radius*Math.cos(theta));
  }
  if (side<0) for (let i=0; i<g.index.count; i+=3) {
    const j=g.index.getX(i+1); g.index.setX(i+1,g.index.getX(i+2)); g.index.setX(i+2,j);
  }
  g.computeVertexNormals(); mesh(parent,g,p.deep);
}

function diamond(parent,p) {
  const upperA=mix(BB,SEAT,.971), upperB=mix(HEAD_BASE,HEAD_TOP,.916), lowerB=mix(HEAD_BASE,HEAD_TOP,.102);
  paintTube(parent,p,BB,lowerB,.032,.033,[[.473,MINT],[.479,GOLD],[.486,MINT],[.491,INK],[.737,IVORY],[.742,INK],[.749,MINT],[.755,GOLD],[1,MINT]]);
  paintTube(parent,p,BB,SEAT,.029,.028,[[.592,MINT],[.598,GOLD],[.606,INK],[.635,IVORY],[.643,INK],[.649,GOLD],[1,MINT]]);
  rod(parent,p.mint,upperA,upperB,.0245,.025);
  rod(parent,p.mint,HEAD_BASE,HEAD_TOP,.038,.039);
  for (const [a,b,r,l,h] of [[BB,lowerB,.032,.035,.059],[lowerB,BB,.033,.036,.059],
    [SEAT,BB,.028,.039,.048],[upperA,upperB,.0245,.033,.056],[upperB,upperA,.025,.035,.062]]) {
    spearLug(parent,p.lug,a,b,r,l,h);
  }
  for (const side of [-1,1]) swiftMark(parent,p,BB,lowerB,side);
  rod(parent,p.lug,[BB[0],BB[1],-.078],[BB[0],BB[1],.078],.049);
  rod(parent,p.chrome,[BB[0],BB[1],-.083],[BB[0],BB[1],-.073],.042);
  rod(parent,p.chrome,[BB[0],BB[1],.073],[BB[0],BB[1],.083],.042);
  rod(parent,p.brass,mix(HEAD_BASE,HEAD_TOP,-.012),mix(HEAD_BASE,HEAD_TOP,.037),.042);
  rod(parent,p.brass,mix(HEAD_BASE,HEAD_TOP,.956),mix(HEAD_BASE,HEAD_TOP,1.008),.043);
  rod(parent,p.chrome,mix(HEAD_BASE,HEAD_TOP,1.010),mix(HEAD_BASE,HEAD_TOP,1.071),.041,.032);
  rod(parent,p.chrome,mix(HEAD_BASE,HEAD_TOP,-.089),mix(HEAD_BASE,HEAD_TOP,-.015),.040,.043);
  const c=mix(HEAD_BASE,HEAD_TOP,.56), d=v3(HEAD_TOP).sub(v3(HEAD_BASE)).normalize();
  for (const [m,offset,rx,ry,rz] of [[p.brass,.038,.006,.039,.024],[p.deep,.042,.005,.029,.017],[p.brass,.046,.0025,.014,.004]]) {
    ellipsoid(parent,m,c[0]+d.y*offset,c[1]-d.x*offset,0,rx,ry,rz).rotation.z=Math.atan2(-d.x,d.y);
  }
}

function blade(parent,m,stations,wide,thin,thick,tip) {
  const path = new THREE.CatmullRomCurve3(stations.map(v3)), points=[], faces=[], steps=26, sides=14;
  const p=new THREE.Vector3(), t=new THREE.Vector3(), n=new THREE.Vector3(), b=new THREE.Vector3();
  for (let i=0;i<=steps;i++) {
    const f=i/steps; path.getPoint(f,p); path.getTangent(f,t);
    n.set(-t.y,t.x,0).normalize(); b.crossVectors(t,n).normalize();
    const rx=wide+(thin-wide)*f, rz=thick+(tip-thick)*f;
    for (let j=0;j<sides;j++) {
      const a=TAU*j/sides, nx=rx*Math.cos(a), bz=rz*Math.sin(a), k=i*sides, next=(j+1)%sides;
      points.push(p.x+n.x*nx+b.x*bz,p.y+n.y*nx+b.y*bz,p.z+n.z*nx+b.z*bz);
      if (i<steps) faces.push(k+j,k+next,k+sides+next, k+j,k+sides+next,k+sides+j);
    }
  }
  surface(parent,m,points,faces);
}

function axleEnd(parent,p,front,s,z) {
  const h = front ? FRONT : REAR, sh = new THREE.Shape();
  if (front) {
    sh.moveTo(-.056,.098); sh.quadraticCurveTo(-.011,.114,-.007,.072);
    sh.lineTo(.020,.023); sh.quadraticCurveTo(.037,-.016,.011,-.024);
    sh.lineTo(.006,-.022); sh.lineTo(.009,0); sh.quadraticCurveTo(0,.016,-.009,0);
    sh.lineTo(-.011,-.022); sh.quadraticCurveTo(-.034,-.017,-.031,.023);
  } else {
    sh.moveTo(-.028,.010); sh.lineTo(-.029,.022); sh.lineTo(.045,.075); sh.lineTo(.061,.065);
    sh.lineTo(.054,.041); sh.lineTo(.101,.006); sh.lineTo(.099,-.013); sh.lineTo(-.021,-.022);
    sh.quadraticCurveTo(-.035,-.021,-.028,-.009); sh.lineTo(.002,-.009);
    sh.quadraticCurveTo(.017,0,.002,.010);
  }
  sh.closePath();
  const g=new THREE.ExtrudeGeometry(sh,{depth:.009,bevelEnabled:true,bevelThickness:.0018,bevelSize:.0015,bevelSegments:1,curveSegments:6});
  mesh(parent,g,p.lug).position.set(h[0],h[1],s*z-.0045);
  rod(parent,p.steel,[h[0],h[1],s*.079],[h[0],h[1],s*(z+.014)],.010);
  const hex = new THREE.CylinderGeometry(.016,.016,.012,6); hex.rotateX(Math.PI/2);
  mesh(parent,hex,p.chrome).position.set(h[0],h[1],s*(z+.011));
}

function staysAndFork(parent,p) {
  tube(parent,p.lug,[[.700,1.084,-.063],[.692,1.107,-.051],[.690,1.113,0],[.692,1.107,.051],[.700,1.084,.063]],.023,24);
  for (const s of [-1,1]) {
    const z = s>0 ? .140 : .100;
    blade(parent,p.mint,[[.699,1.094,s*.062],[.737,.994,s*.080],[.839,.755,s*.093],[.912,.645,s*.096],[.980,.598,s*.097]],.029,.012,.017,.008);
    blade(parent,p.mint,[[-.371,1.211,s*.018],[-.439,1.136,s*.056],[-.59,.980,s*.078],[-.812,.733,s*(z*.86)],[-.942,.585,s*z]],.016,.011,.013,.009);
    blade(parent,p.mint,[[-.137,.543,s*.058],[-.303,.548,s*.065],[-.57,.553,s*.087],[-.802,.558,s*(z*.83)],[-.913,.560,s*z]],.021,.013,.014,.009);
    axleEnd(parent,p,true,s,.097); axleEnd(parent,p,false,s,z);
    rod(parent,p.chrome,[-.369,1.219,s*.024],[-.390,1.200,s*.037],.010);
  }
  rod(parent,p.lug,[-.568,1.002,-.077],[-.568,1.002,.077],.014);
  rod(parent,p.lug,[-.35,.549,-.07],[-.35,.549,.07],.010);
}

function fender(parent,p,hub,start,end) {
  // Raised central flute, two shallow embosses, rolled edges and a real underside.
  const half=[[0,.589,'#c9d7cc'],[.014,.586,'#bdcdc2'],[.019,.584,'#a1b5ac'],[.023,.583,'#ced7c6'],[.026,.583,'#d5dccf'],[.034,.580,'#bccac0'],[.045,.573,'#afc0b9'],[.051,.565,'#8ea69e'],[.054,.565,'#c5cec1'],[.055,.561,'#8da29a']];
  const crown=[...half.slice(1).reverse().map(([z,r,c])=>[-z,r,c]),...half];
  const profile=[...crown,...[...crown].reverse().map(([z,r])=>[z*.991,r-.0035,'#7f938b'])];
  const n=profile.length, steps=62, points=[], colors=[], faces=[], tint=new THREE.Color();
  for (let i=0;i<=steps;i++) {
    const a=start+(end-start)*i/steps, x=Math.cos(a), y=Math.sin(a);
    for (let j=0;j<n;j++) {
      const [z,r,c]=profile[j], k=i*n, next=(j+1)%n;
      points.push(hub[0]+r*x,hub[1]+r*y,z); tint.set(c); colors.push(tint.r,tint.g,tint.b);
      if (i<steps) faces.push(k+j,k+j+n,k+next+n, k+j,k+next+n,k+next);
    }
  }
  for (let j=0;j<crown.length-1;j++) {
    const k=steps*n, outer=j, inner=n-1-j;
    faces.push(outer,outer+1,inner-1, outer,inner-1,inner, k+outer,k+inner,k+inner-1, k+outer,k+inner-1,k+outer+1);
  }
  surface(parent,p.machined,points,faces,colors);
}

function mudguardsAndCarrier(parent,p) {
  fender(parent,p,FRONT,.67,3.43); fender(parent,p,REAR,.396,3.25);
  for (const s of [-1,1]) {
    for (const [hub,angle,axle] of [[FRONT,3.18,.097],[REAR,2.88,s>0?.140:.100]]) {
      const tip=[hub[0]+.565*Math.cos(angle),hub[1]+.565*Math.sin(angle),s*.053];
      rod(parent,p.steel,[hub[0]-.004,hub[1]-.005,s*(axle+.001)],tip,.0048);
      ellipsoid(parent,p.brass,...tip,.0065,.0065,.004);
    }
    tube(parent,p.chrome,[[1.009,.573,s*.098],[1.038,.655,s*.103],[1.160,1.128,s*.095],[1.169,1.176,s*.083]],.007,16);
    rod(parent,p.chrome,[.701,1.108,s*.056],[.821,1.177,s*.081],.007);
  }
  tube(parent,p.chrome,[[.834,1.177,-.084],[.805,1.177,-.068],[.803,1.177,0],[.805,1.177,.068],[.834,1.177,.084],
    [1.141,1.177,.084],[1.174,1.177,.070],[1.179,1.177,0],[1.174,1.177,-.070],[1.141,1.177,-.084],[.834,1.177,-.084]],.007,76);
  for (const x of [.901,1.001,1.102]) rod(parent,p.chrome,[x,1.177,-.079],[x,1.177,.079],.0048);
  ellipsoid(parent,p.chrome,-1.564,.569,0,.012,.031,.022);
  ellipsoid(parent,p.ruby,-1.573,.569,0,.012,.025,.017);
}

function saddle(parent,p) {
  const stations=[[-.658,1.399,.001],[-.648,1.415,.070],[-.607,1.429,.121],[-.554,1.435,.137],[-.493,1.433,.127],
    [-.430,1.430,.099],[-.367,1.424,.061],[-.311,1.418,.045],[-.255,1.415,.041],[-.216,1.415,.032],[-.197,1.405,.001]];
  const curve=new THREE.CatmullRomCurve3(stations.map(v3),false,'catmullrom',.43);
  const points=[], colors=[], faces=[], seam=[[],[]], loc=new THREE.Vector3(), c=new THREE.Color();
  const steps=(stations.length-1)*4, sides=36;
  for (let i=0; i<=steps; i++) {
    curve.getPoint(i/steps,loc);
    const w=loc.z, h=Math.min(w*.48,.013+w*.095);
    for (let j=0;j<sides;j++) {
      const a=TAU*j/sides, ca=Math.cos(a), sa=Math.sin(a), n=i*sides, k=(j+1)%sides;
      points.push(loc.x,loc.y-h+h*ca,w*sa);
      c.set(ca<-.15 ? '#683925' : ca<.3 ? '#955435' : '#945737'); colors.push(c.r,c.g,c.b);
      if (i<steps) faces.push(n+j,n+k,n+sides+k, n+j,n+sides+k,n+sides+j);
    }
    if (i%2 === 0) for (let j=0;j<2;j++) seam[j].push([loc.x,loc.y-h*.85,(j?1:-1)*w*.990]);
  }
  for (let j=1;j<sides-1;j++) faces.push(0,j+1,j,steps*sides,steps*sides+j,steps*sides+j+1);
  surface(parent,p.hide,points,faces,colors);
  for (const s of [-1,1]) {
    tube(parent,p.welt,seam[s>0?1:0],.0024,56);
    tube(parent,p.chrome,[[-.549,1.310,s*.080],[-.51,1.291,s*.078],[-.441,1.307,s*.049],[-.355,1.331,s*.052],[-.283,1.375,s*.034]],.0065,26);
    const spring=[];
    for (let j=0;j<=58;j++) {
      const t=j/58, a=TAU*2.7*t, r=.020+.0044*Math.sin(Math.PI*t);
      spring.push([-.55+r*Math.cos(a),1.311+.070*t,s*.080+r*Math.sin(a)]);
    }
    tube(parent,p.steel,spring,.0046,68);
    rod(parent,p.brass,[-.55,1.378,s*.08],[-.55,1.389,s*.08],.025,.024);
    ellipsoid(parent,p.brass,-.605,1.422,s*.074,.008,.0033,.0075);
    ellipsoid(parent,p.brass,-.560,1.426,s*.091,.0065,.003,.006);
  }
  ellipsoid(parent,p.brass,-.244,1.415,0,.0062,.0027,.0062);
  rod(parent,p.chrome,mix(BB,SEAT,1.004),mix(BB,SEAT,1.137),.0205);
  rod(parent,p.lug,mix(BB,SEAT,.979),mix(BB,SEAT,1.018),.0335);
  rod(parent,p.brass,[-.381,1.219,-.037],[-.381,1.219,.037],.0068);
  ellipsoid(parent,p.steel,-.404,1.315,0,.033,.019,.058);
}

function turned(parent,m,center,d,profile,sides=32) {
  const g=new THREE.LatheGeometry(profile.map(([r,t])=>new THREE.Vector2(r,t)),sides);
  const piece=mesh(parent,g,m); piece.position.fromArray(center);
  piece.quaternion.setFromUnitVectors(up,d); return piece;
}

function handlebar(parent,p) {
  const barHalf=s=>[[.747,1.584,0],[.758,1.586,s*.078],[.786,1.604,s*.168],[.791,1.621,s*.216],
    [.763,1.629,s*.249],[.706,1.623,s*.278],[.538,1.637,s*.321]];
  tube(parent,p.chrome,[...barHalf(-1).reverse(),...barHalf(1).slice(1)],.014,72);
  tube(parent,p.chrome,[mix(HEAD_BASE,HEAD_TOP,1.04),[.565,1.471,0],[.552,1.523,0],[.561,1.548,0],[.622,1.562,0],[.747,1.584,0]],.0185,28);
  rod(parent,p.chrome,[.747,1.584,-.027],[.747,1.584,.027],.0245);
  rod(parent,p.steel,[.752,1.606,0],[.754,1.613,0],.0095);
  for (const s of [-1,1]) {
    const center=[.62,1.63,.30*s], d=new THREE.Vector3(.965,-.081,-s*.248).normalize();
    turned(parent,p.cork,center,d,[[.001,-.087],[.021,-.087],[.0245,-.081],[.025,-.069],[.024,-.063],[.026,-.051],
      [.026,-.024],[.0252,.006],[.0256,.047],[.024,.057],[.0248,.064],[.023,.076],[.001,.078]]);
    turned(parent,p.brass,center,d,[[.001,-.088],[.0218,-.088],[.0225,-.083]],24);
    turned(parent,p.chrome,center,d,[[.023,.071],[.0248,.074],[.0248,.079],[.019,.083]],24);
    turned(parent,p.steel,center,d,[[.014,.083],[.0195,.084],[.0195,.097],[.014,.098]],24);
    tube(parent,p.chrome,[[.706,1.617,s*.280],[.722,1.602,s*.291],[.719,1.580,s*.301],[.671,1.567,s*.315],[.621,1.568,s*.328]],.0063,22);
    ellipsoid(parent,p.brass,.715,1.601,s*.291,.009,.009,.006);
  }
}

function rimBrake(parent,p,hub,ux,uy) {
  const pt=(r,z,n=0)=>[hub[0]+ux*r-uy*n,hub[1]+uy*r+ux*n,z];
  rod(parent,p.chrome,pt(.630,-.076),pt(.630,.076),.009);
  for (const s of [-1,1]) {
    tube(parent,p.chrome,[pt(.653,s*.071,-.011),pt(.631,s*.084,-.012),pt(.598,s*.079,-.013),pt(.541,s*.067,-.014),pt(.493,s*.052,-.016)],.0091,20);
    rod(parent,p.steel,pt(.493,s*.029,-.016),pt(.493,s*.060,-.016),.0068);
    const pad=ellipsoid(parent,p.rubber,...pt(.491,s*.032,-.016),.026,.0095,.006);
    pad.rotation.z=Math.atan2(uy,ux)+Math.PI/2;
    ellipsoid(parent,p.brass,...pt(.629,s*.086,-.012),.010,.010,.0049);
    rod(parent,p.steel,pt(.653,s*.071,-.011),pt(.703,0,-.011),.0026);
  }
  ellipsoid(parent,p.steel,...pt(.703,0,-.011),.009,.010,.009);
  return pt(.703,0,-.011);
}

function cables(parent,p) {
  const front=rimBrake(parent,p,FRONT,-.485,.8745), rear=rimBrake(parent,p,REAR,.669,.7433);
  tube(parent,p.cable,[[.721,1.602,.284],[.82,1.573,.227],[.901,1.456,.165],[.877,1.330,.094],[.779,1.248,.053],front],.0047,42);
  tube(parent,p.cable,[[.721,1.602,-.284],[.810,1.549,-.218],[.809,1.446,-.142],[.729,1.363,-.073],[.55,1.333,-.033]],.0047,36);
  rod(parent,p.steel,[.55,1.333,-.033],[-.31,1.220,-.032],.0023);
  tube(parent,p.cable,[[-.31,1.220,-.032],[-.403,1.214,-.041],[-.474,1.176,-.047],[-.503,1.136,-.020],rear],.0047,27);
  for (const [x,y] of [[.545,1.332],[-.303,1.220]]) rod(parent,p.brass,[x-.013,y,-.032],[x+.013,y+.003,-.032],.0063);
}

function headlamp(parent,p) {
  const lamp=group(parent); lamp.position.set(.949,1.246,.149); lamp.rotation.z=-.041;
  const x=new THREE.Vector3(1,0,0), origin=[0,0,0];
  turned(lamp,p.deep,origin,x,[[.001,-.092],[.016,-.089],[.030,-.077],[.043,-.059],[.052,-.032],[.056,-.010],[.0558,.032],[.053,.044]],44);
  turned(lamp,p.brass,origin,x,[[.055,.022],[.057,.025],[.0565,.031],[.055,.033]],44);
  turned(lamp,p.chrome,origin,x,[[.053,.034],[.058,.038],[.059,.045],[.056,.051],[.050,.053]],44);
  ellipsoid(lamp,p.glass,.051,.0,0,.016,.0508,.0508);
  for (const z of [-.026,-.013,0,.013,.026]) {
    const flutes=[], max=.045*Math.sqrt(1-(z/.0508)**2);
    for (let j=0;j<=10;j++) {
      const y=-max+2*max*j/10, lx=.051+.016*Math.sqrt(Math.max(0,1-(y*y+z*z)/(.0508**2)));
      flutes.push([lx,y,z]);
    }
    tube(lamp,p.fluting,flutes,.0011,12);
  }
  tube(parent,p.chrome,[[.907,1.176,.084],[.908,1.177,.130],[.910,1.190,.148],[.920,1.211,.149]],.0065,18);
  rod(parent,p.brass,[.917,1.207,.133],[.917,1.207,.163],.0085);
}

export function createBicycle(parent) {
  const root=group(parent), frame=group(root), p=finishes();
  root.name='Randonneuse'; frame.name='Frame and fittings';
  diamond(frame,p); staysAndFork(frame,p); mudguardsAndCarrier(frame,p);
  saddle(frame,p); handlebar(frame,p); cables(frame,p); headlamp(frame,p);
  bakeHardware(frame);
  const pose=installMechanics(root,p);
  pose(0,0);
  return { root, pose };
}
