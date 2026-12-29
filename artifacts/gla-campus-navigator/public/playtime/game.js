import * as THREE from 'https://cdn.jsdelivr.net/npm/three@0.180.0/build/three.module.js';

const CENTER = { lat: 27.605, lon: 77.594 };
const BOUNDS = { south: 27.598, west: 77.588, north: 27.612, east: 77.602 };
const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter'
];
const canvas = document.querySelector('#game-canvas');
const loading = document.querySelector('#loading-overlay');
const statusEl = document.querySelector('#load-status');
const loadDot = document.querySelector('#load-dot');
const countEl = document.querySelector('#building-count');
const selectedInfo = document.querySelector('#selected-info');
const placeName = document.querySelector('#place-name');
const errorToast = document.querySelector('#error-toast');
const modeLabel = document.querySelector('#mode-label');

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 1.65));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;

const scene = new THREE.Scene();
scene.background = new THREE.Color('#9bc4df');
scene.fog = new THREE.Fog('#9bc4df', 190, 780);
const camera = new THREE.PerspectiveCamera(64, innerWidth / innerHeight, 0.1, 1800);
camera.position.set(0, 7, 12);

const hemi = new THREE.HemisphereLight(0xe7f5ff, 0x65734f, 2.0);
scene.add(hemi);
const sun = new THREE.DirectionalLight(0xfff1d7, 2.5);
sun.position.set(-120, 180, 90);
sun.castShadow = true;
sun.shadow.mapSize.set(1024, 1024);
sun.shadow.camera.left = -240; sun.shadow.camera.right = 240; sun.shadow.camera.top = 240; sun.shadow.camera.bottom = -240;
scene.add(sun);

const world = new THREE.Group();
scene.add(world);
const ground = new THREE.Mesh(new THREE.PlaneGeometry(2400, 2400), new THREE.MeshStandardMaterial({ color: '#66845e', roughness: 1 }));
ground.rotation.x = -Math.PI / 2;
ground.position.y = -0.08;
ground.receiveShadow = true;
world.add(ground);

const buildingMeshes = [];
const collisionPolygons = [];
const keys = new Set();
const touch = new Set();
let yaw = 0;
let pitch = 0.28;
let zoom = 9;
let isDragging = false;
let lastPointer = { x: 0, y: 0 };
let movedPointer = false;
let vehicleMode = false;
let nightMode = false;
let worldReady = false;
let selectedMesh = null;

function localPoint(lat, lon) {
  const x = (lon - CENTER.lon) * 111320 * Math.cos(CENTER.lat * Math.PI / 180);
  const z = (CENTER.lat - lat) * 111320;
  return { x, z };
}
function colorForBuilding(tags, i) {
  const kind = String(tags.building || '').toLowerCase();
  if (kind.includes('school') || kind.includes('university')) return '#d6d9d8';
  if (kind.includes('residential') || kind.includes('dormitory')) return '#d7c9b9';
  return ['#d8d9d5','#d4d7dc','#cfc9bd','#e1d9cb','#c8d2d0'][i % 5];
}
function polygonArea(points) {
  let area = 0;
  for (let i=0,j=points.length-1;i<points.length;j=i++) area += points[j].x*points[i].z-points[i].x*points[j].z;
  return Math.abs(area/2);
}
function pointInPolygon(p, poly) {
  let inside = false;
  for (let i=0,j=poly.length-1;i<poly.length;j=i++) {
    const a=poly[i], b=poly[j];
    if (((a.z>p.z)!==(b.z>p.z)) && p.x<(b.x-a.x)*(p.z-a.z)/(b.z-a.z+1e-9)+a.x) inside=!inside;
  }
  return inside;
}
function parseHeight(tags) {
  const h = Number.parseFloat(String(tags.height || '').replace(/[^d.]/g,''));
  if (Number.isFinite(h) && h >= 3 && h <= 120) return h;
  const levels = Number.parseFloat(tags['building:levels'] || tags.levels || '');
  if (Number.isFinite(levels) && levels >= 1 && levels <= 35) return levels * 3.25;
  return 8.5;
}
function addBuilding(element, index) {
  const pts = (element.geometry || []).map(p => localPoint(p.lat,p.lon));
  if (pts.length < 4) return;
  if (Math.hypot(pts[0].x-pts[pts.length-1].x,pts[0].z-pts[pts.length-1].z) < 0.2) pts.pop();
  if (pts.length < 3) return;
  const area = polygonArea(pts);
  if (area < 22 || area > 30000) return;
  const shape = new THREE.Shape();
  shape.moveTo(pts[0].x,-pts[0].z);
  for (let i=1;i<pts.length;i++) shape.lineTo(pts[i].x,-pts[i].z);
  shape.closePath();
  const height = parseHeight(element.tags || {});
  const geometry = new THREE.ExtrudeGeometry(shape,{depth:height,bevelEnabled:false,curveSegments:1});
  geometry.rotateX(-Math.PI/2);
  const material = new THREE.MeshStandardMaterial({color:colorForBuilding(element.tags || {},index),roughness:.86});
  const mesh = new THREE.Mesh(geometry,material);
  mesh.castShadow = true; mesh.receiveShadow = true;
  mesh.userData = { name: element.tags?.name || element.tags?.['name:en'] || 'Unnamed mapped building', tags: element.tags || {}, height, area, id: element.id };
  world.add(mesh); buildingMeshes.push(mesh); collisionPolygons.push(pts);
  const edges = new THREE.EdgesGeometry(new THREE.ShapeGeometry(shape));
  const outline = new THREE.LineSegments(edges,new THREE.LineBasicMaterial({color:'#89918d',transparent:true,opacity:.32}));
  outline.rotation.x = -Math.PI/2; outline.position.y = .025; world.add(outline);
}
function addPath(element) {
  const coords=(element.geometry||[]).map(p=>localPoint(p.lat,p.lon));
  if(coords.length<2)return;
  const points=coords.map(p=>new THREE.Vector3(p.x,.035,p.z));
  const geometry=new THREE.BufferGeometry().setFromPoints(points);
  const highway=String(element.tags?.highway||'');
  const color=['footway','path','pedestrian','steps','cycleway'].includes(highway)?'#b7b4a6':'#777e7e';
  const line=new THREE.Line(geometry,new THREE.LineBasicMaterial({color,transparent:true,opacity:.88}));
  world.add(line);
}
async function fetchCampusData() {
  const {south,west,north,east}=BOUNDS;
  const query=`[out:json][timeout:25];(way["building"](${south},${west},${north},${east});way["highway"](${south},${west},${north},${east}););out geom;`;
  let lastError;
  for(const endpoint of OVERPASS){
    try{
      const response=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded;charset=UTF-8','Accept':'application/json'},body:'data='+encodeURIComponent(query),signal:AbortSignal.timeout(30000)});
      if(!response.ok)throw new Error('Campus map service returned '+response.status);
      const data=await response.json();
      if(!Array.isArray(data.elements)||!data.elements.length)throw new Error('No mapped building footprints were returned for the campus bounds.');
      return data.elements;
    }catch(error){lastError=error;}
  }
  throw lastError || new Error('Could not load OpenStreetMap campus data.');
}
function addCampus(elements) {
  const buildings=elements.filter(e=>e.tags?.building && e.geometry?.length>=4);
  const paths=elements.filter(e=>e.tags?.highway && e.geometry?.length>=2);
  paths.forEach(addPath);
  buildings.forEach(addBuilding);
  countEl.textContent=String(buildingMeshes.length);
  return buildingMeshes.length;
}

const player = new THREE.Group();
const body = new THREE.Mesh(new THREE.CapsuleGeometry(.42,.9,4,8),new THREE.MeshStandardMaterial({color:'#1e5b8e',roughness:.72}));
body.position.y=.95; body.castShadow=true; player.add(body);
const head = new THREE.Mesh(new THREE.SphereGeometry(.25,14,12),new THREE.MeshStandardMaterial({color:'#c88f69'}));
head.position.y=1.72; head.castShadow=true; player.add(head);
const face = new THREE.Mesh(new THREE.BoxGeometry(.18,.08,.04),new THREE.MeshStandardMaterial({color:'#1a2430'}));
face.position.set(0,1.73,-.22); player.add(face);
scene.add(player);

const car = new THREE.Group();
const carBody = new THREE.Mesh(new THREE.BoxGeometry(2.05,.72,3.7),new THREE.MeshStandardMaterial({color:'#d84c3d',metalness:.25,roughness:.45}));
carBody.position.y=.72; carBody.castShadow=true; car.add(carBody);
const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.55,.72,1.8),new THREE.MeshStandardMaterial({color:'#8fb7c8',metalness:.1,roughness:.25}));
cabin.position.set(0,1.38,-.25); cabin.castShadow=true; car.add(cabin);
for(const x of [-.9,.9])for(const z of [-1.2,1.2]){
  const wheel=new THREE.Mesh(new THREE.CylinderGeometry(.38,.38,.22,16),new THREE.MeshStandardMaterial({color:'#171a1e',roughness:1}));
  wheel.rotation.z=Math.PI/2;wheel.position.set(x,.4,z);car.add(wheel);
}
car.visible=false;scene.add(car);

const raycaster = new THREE.Raycaster();
const pointerNdc = new THREE.Vector2();
function selectBuilding(event){
  const rect=canvas.getBoundingClientRect();
  pointerNdc.x=((event.clientX-rect.left)/rect.width)*2-1;
  pointerNdc.y=-((event.clientY-rect.top)/rect.height)*2+1;
  raycaster.setFromCamera(pointerNdc,camera);
  const hit=raycaster.intersectObjects(buildingMeshes,false)[0];
  if(hit){
    selectedMesh=hit.object;
    const info=selectedMesh.userData;
    placeName.textContent=info.name;
    selectedInfo.textContent=`Mapped footprint · ${Math.round(info.area)} m² · estimated height ${info.height.toFixed(1)} m`;
    if(info.name==='Unnamed mapped building')selectedInfo.textContent='This building footprint exists in OpenStreetMap, but no verified public name is attached.';
  }
}
function collides(x,z){
  const p={x,z};
  return collisionPolygons.some(poly=>pointInPolygon(p,poly));
}
function toggleVehicle(){
  vehicleMode=!vehicleMode;
  player.visible=!vehicleMode;car.visible=vehicleMode;
  modeLabel.textContent=vehicleMode?'VEHICLE':'ON FOOT';
  selectedInfo.textContent=vehicleMode?'Vehicle mode · press V or tap Vehicle to return on foot.':'On foot · use WASD or the touch pad to explore.';
}
function updateMovement(dt){
  const forward=keys.has('w')||keys.has('arrowup')||touch.has('forward');
  const back=keys.has('s')||keys.has('arrowdown')||touch.has('back');
  const left=keys.has('a')||keys.has('arrowleft')||touch.has('left');
  const right=keys.has('d')||keys.has('arrowright')||touch.has('right');
  let dx=0,dz=0;
  const speed=(vehicleMode?12:5.3)*dt;
  const fwd=new THREE.Vector3(Math.sin(yaw),0,-Math.cos(yaw));
  const side=new THREE.Vector3(Math.cos(yaw),0,Math.sin(yaw));
  if(forward){dx+=fwd.x;dz+=fwd.z}if(back){dx-=fwd.x;dz-=fwd.z}
  if(left){dx-=side.x;dz-=side.z}if(right){dx+=side.x;dz+=side.z}
  const len=Math.hypot(dx,dz);
  if(len>0){dx=dx/len*speed;dz=dz/len*speed;const nextX=(vehicleMode?car:player).position.x+dx;const nextZ=(vehicleMode?car:player).position.z+dz;if(!collides(nextX,nextZ)){(vehicleMode?car:player).position.x=nextX;(vehicleMode?car:player).position.z=nextZ;} (vehicleMode?car:player).rotation.y=yaw;}
}
function updateCamera(dt){
  const target=vehicleMode?car:player;
  const focus=new THREE.Vector3(target.position.x,vehicleMode?1.2:1.3,target.position.z);
  const distance=zoom;
  const horizontal=Math.cos(pitch)*distance;
  const desired=new THREE.Vector3(focus.x-Math.sin(yaw)*horizontal,focus.y+Math.sin(pitch)*distance+1.4,focus.z+Math.cos(yaw)*horizontal);
  camera.position.lerp(desired,1-Math.pow(.001,dt));
  camera.lookAt(focus);
}
let lastTime=performance.now();
function animate(now){
  requestAnimationFrame(animate);
  const dt=Math.min((now-lastTime)/1000,.05);lastTime=now;
  if(worldReady){updateMovement(dt);updateCamera(dt);}
  renderer.render(scene,camera);
}
requestAnimationFrame(animate);

window.addEventListener('keydown',e=>{
  const key=e.key.toLowerCase();
  if(['arrowup','arrowdown','arrowleft','arrowright',' '].includes(key))e.preventDefault();
  keys.add(key);
  if(key==='v'&&!e.repeat)toggleVehicle();
});
window.addEventListener('keyup',e=>keys.delete(e.key.toLowerCase()));
window.addEventListener('blur',()=>{keys.clear();touch.clear();});
canvas.addEventListener('pointerdown',e=>{isDragging=true;movedPointer=false;lastPointer={x:e.clientX,y:e.clientY};canvas.setPointerCapture?.(e.pointerId);});
canvas.addEventListener('pointermove',e=>{
  if(!isDragging)return;
  const dx=e.clientX-lastPointer.x,dy=e.clientY-lastPointer.y;
  if(Math.abs(dx)+Math.abs(dy)>2)movedPointer=true;
  yaw-=dx*.006;pitch=Math.max(.08,Math.min(.75,pitch+dy*.003));
  lastPointer={x:e.clientX,y:e.clientY};
});
canvas.addEventListener('pointerup',e=>{isDragging=false;if(!movedPointer)selectBuilding(e);});
canvas.addEventListener('pointercancel',()=>{isDragging=false;});
canvas.addEventListener('wheel',e=>{zoom=Math.max(4,Math.min(24,zoom+Math.sign(e.deltaY)*.8));},{passive:true});
document.querySelectorAll('[data-move]').forEach(button=>{
  const direction=button.dataset.move;
  button.addEventListener('pointerdown',e=>{e.preventDefault();touch.add(direction);button.setPointerCapture?.(e.pointerId);});
  ['pointerup','pointercancel','lostpointercapture'].forEach(type=>button.addEventListener(type,()=>touch.delete(direction)));
});
document.querySelector('#touch-vehicle').addEventListener('click',toggleVehicle);
document.querySelector('#day-toggle').addEventListener('click',()=>{
  nightMode=!nightMode;
  scene.background.set(nightMode?'#101a34':'#9bc4df');
  scene.fog.color.set(nightMode?'#101a34':'#9bc4df');
  hemi.intensity=nightMode?.45:2.0;
  sun.intensity=nightMode?.25:2.5;
  document.querySelector('#day-toggle').textContent=nightMode?'☾ Night':'☀ Day';
});
window.addEventListener('resize',()=>{
  camera.aspect=innerWidth/innerHeight;camera.updateProjectionMatrix();
  renderer.setPixelRatio(Math.min(devicePixelRatio||1,1.65));renderer.setSize(innerWidth,innerHeight);
});

async function start(){
  try{
    statusEl.textContent='Requesting real mapped building footprints…';
    const elements=await fetchCampusData();
    const count=addCampus(elements);
    if(!count)throw new Error('The public map response did not contain usable building outlines in the campus area.');
    const start=localPoint(27.6053,77.5940);
    player.position.set(start.x,0,start.z);
    car.position.copy(player.position);
    worldReady=true;
    loadDot.classList.add('ready');
    statusEl.textContent='Campus geometry loaded from mapped footprints';
    selectedInfo.textContent='WASD to move · drag to look · click a building to inspect it.';
    loading.hidden=true;
  }catch(error){
    console.error(error);
    statusEl.textContent='Campus geometry could not be loaded';
    loadDot.style.background='#ff7777';
    errorToast.hidden=false;
    errorToast.textContent='Could not load the real mapped campus footprints right now. Please retry when the OpenStreetMap data service is available. The game will not substitute guessed building positions. Details: '+(error?.message||'Unknown error');
    const retry=document.createElement('button');
    retry.textContent='Retry loading campus';
    retry.className='glass-btn';
    retry.style.marginTop='12px';
    retry.addEventListener('click',()=>{errorToast.hidden=true;loading.hidden=false;start();});
    errorToast.append(document.createElement('br'),retry);
    loading.hidden=true;
  }
}
start();