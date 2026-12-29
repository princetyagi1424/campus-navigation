let THREE;
try {
  THREE = await import('https://cdn.jsdelivr.net/npm/three@0.180.0/build/three.module.js');
} catch (primaryError) {
  try {
    THREE = await import('https://unpkg.com/three@0.180.0/build/three.module.js');
  } catch (fallbackError) {
    const status=document.querySelector('#load-status'),overlay=document.querySelector('#loading-overlay'),notice=document.querySelector('#error-toast');
    if(status)status.textContent='3D engine could not be loaded';
    if(overlay)overlay.hidden=true;
    if(notice){notice.hidden=false;notice.textContent='The 3D engine could not be downloaded from either free CDN. The 2D campus map remains available. Check your connection and reload Playtime to retry.';}
    throw new Error('Unable to load Three.js from the configured free CDNs.',{cause:fallbackError});
  }
}

// Campus reference point cross-checked against the GLA University Wikidata location.
const CENTER = { lat: 27.605689, lon: 77.593325 };
// Wide campus envelope: includes the mapped university grounds and immediate access roads.
const BOUNDS = { south: 27.598, west: 77.587, north: 27.613, east: 77.600 };
const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter'
];
const CAMPUS_CACHE_KEY = 'gla-playtime-osm-v6';
const CAMPUS_CACHE_MAX_AGE = 1000 * 60 * 60 * 24 * 21;
const CAMPUS_REFRESH_INTERVAL = 1000 * 60 * 60 * 24 * 7;
const OVERPASS_COOLDOWN_KEY = 'gla-overpass-cooldown-v1';
const canvas = document.querySelector('#game-canvas');
const mapFrame = document.querySelector('#campus-map-frame');
const mapToggle = document.querySelector('#map-toggle');
let activeView = 'map';
function setWorldView(view) {
  if(view==='3d'&&!worldReady){if(statusEl)statusEl.textContent='3D world is still loading…';return;}
  activeView = view;
  const show3D = view === '3d';
  document.body.classList.toggle('world-3d-active', show3D);
  canvas.style.display = show3D ? 'block' : 'none';
  mapFrame.style.display = show3D ? 'none' : 'block';
  if (mapToggle) mapToggle.textContent = show3D ? '2D Map' : '3D World';
}
const loading = document.querySelector('#loading-overlay');
const statusEl = document.querySelector('#load-status');
const loadDot = document.querySelector('#load-dot');
const countEl = document.querySelector('#building-count');
const selectedInfo = document.querySelector('#selected-info');
const buildingPhotoWrap=document.querySelector('#building-photo-wrap');
const buildingPhoto=document.querySelector('#building-photo');
const buildingPhotoCaption=document.querySelector('#building-photo-caption');
const placeName = document.querySelector('#place-name');
const errorToast = document.querySelector('#error-toast');
const modeLabel = document.querySelector('#mode-label');

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: innerWidth >= 760, powerPreference: innerWidth < 760 ? 'low-power' : 'high-performance', failIfMajorPerformanceCaveat: false });
} catch (firstRendererError) {
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'low-power', failIfMajorPerformanceCaveat: false });
  } catch (rendererError) {
    const overlay=document.querySelector('#loading-overlay'),notice=document.querySelector('#error-toast'),status=document.querySelector('#load-status');
    if(overlay)overlay.hidden=true;
    if(status)status.textContent='This device could not start WebGL';
    if(notice){notice.hidden=false;notice.textContent='This browser or device could not create a WebGL graphics context. The 2D campus map is still available. Try another browser, close heavy tabs or update the device graphics driver.';}
    throw rendererError;
  }
}
renderer.setPixelRatio(Math.min(devicePixelRatio || 1, innerWidth < 760 ? 1.05 : 1.5));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = innerWidth >= 760 && !(navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4) && !(navigator.deviceMemory && navigator.deviceMemory <= 4);
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
canvas.addEventListener('webglcontextlost',event=>{event.preventDefault();const notice=document.querySelector('#error-toast');if(notice){notice.hidden=false;notice.textContent='The 3D graphics context was lost. The browser is attempting to restore it; the 2D campus map remains available.';}});
canvas.addEventListener('webglcontextrestored',()=>{renderer.setSize(innerWidth,innerHeight);const notice=document.querySelector('#error-toast');if(notice){notice.hidden=true;notice.textContent='';}if(worldReady)showGameToast('Graphics restored · welcome back');});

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
// Keep the shadow camera around the active player instead of wasting its
// resolution across the entire campus. A snapped focus limits shadow shimmer.
sun.shadow.camera.left = -110; sun.shadow.camera.right = 110;
sun.shadow.camera.top = 110; sun.shadow.camera.bottom = -110;
sun.shadow.camera.near = 1; sun.shadow.camera.far = 420;
sun.shadow.camera.updateProjectionMatrix();
sun.shadow.bias = -0.00012;
sun.shadow.normalBias = 0.025;
scene.add(sun,sun.target);
let shadowFocusX=Infinity,shadowFocusZ=Infinity;
function updateLocalShadowFocus() {
  if(!renderer.shadowMap.enabled)return;
  const target=vehicleMode?car:player;
  const x=Math.round(target.position.x/8)*8,z=Math.round(target.position.z/8)*8;
  if(x===shadowFocusX&&z===shadowFocusZ)return;
  shadowFocusX=x;shadowFocusZ=z;
  sun.target.position.set(x,0,z);
  sun.position.set(x-120,180,z+90);
}

const world = new THREE.Group();
scene.add(world);
// Immutable materials shared by mapped ground features. Sharing these avoids
// allocating duplicate WebGL materials for every OSM way.
const campusMaterials = {
  road: new THREE.MeshStandardMaterial({color:'#626b70',roughness:1,side:THREE.DoubleSide}),
  footpath: new THREE.MeshStandardMaterial({color:'#b9b4a5',roughness:1,side:THREE.DoubleSide}),
  green: new THREE.MeshStandardMaterial({color:'#78966a',roughness:1,side:THREE.DoubleSide}),
  wood: new THREE.MeshStandardMaterial({color:'#456f4b',roughness:1,side:THREE.DoubleSide}),
  pitchDefault: new THREE.MeshStandardMaterial({color:'#477d52',roughness:.95,side:THREE.DoubleSide}),
  pitchTennis: new THREE.MeshStandardMaterial({color:'#547c78',roughness:.95,side:THREE.DoubleSide}),
  pitchBasketball: new THREE.MeshStandardMaterial({color:'#9a7958',roughness:.95,side:THREE.DoubleSide}),
  water: new THREE.MeshStandardMaterial({color:'#4f9ab6',roughness:.24,metalness:.08,transparent:true,opacity:.88,side:THREE.DoubleSide}),
  parking: new THREE.MeshStandardMaterial({color:'#858b8b',roughness:1,side:THREE.DoubleSide}),
  campusBoundary: new THREE.LineBasicMaterial({color:'#8ee0b8',transparent:true,opacity:.72}),
  pitchOutline: new THREE.LineBasicMaterial({color:'#f4f1df',transparent:true,opacity:.8})
};
const campusBoundaryLinePositions = [];
const pitchOutlineLinePositions = [];
// Road ribbons are merged by material and 160 m spatial cell. This keeps
// draw calls bounded without turning the entire campus into one uncullable mesh.
const pathGeometryBatches = new Map();
const ground = new THREE.Mesh(new THREE.PlaneGeometry(2400, 2400), new THREE.MeshStandardMaterial({ color: '#66845e', roughness: 1 }));
ground.rotation.x = -Math.PI / 2;
ground.position.y = -0.08;
ground.receiveShadow = true;
world.add(ground);

const buildingMeshes = [];
const buildingClickTargets = [];
// One campus-wide instanced facade batch: repeated windows share geometry/material
// and are submitted in one draw call instead of one draw call per building.
const facadeWindowGeometry = new THREE.BoxGeometry(1.18, 1.12, .075);
const facadeWindowMaterial = new THREE.MeshStandardMaterial({color:'#496d83',roughness:.34,metalness:.12});
const facadeWindowInstances = [];
// Campus-wide line batches avoid one GPU draw call per building for decorative edges.
const buildingOutlinePositions = [];
const buildingRoofEdgePositions = [];
const collisionPolygons = [];
const collisionGrid = new Map();
const COLLISION_CELL_SIZE = 50;
const pedestrianWaypoints = [];
const pedestrianWaypointKeys = new Set();
const pedestrianRoutes = [];
const campusBenches = [];
const campusPOIs = [];
const campusBoundaryPolygons = [];
const campusPOIObjects = [];
const roadRoutes = [];
const trafficVehicles = [];
const greenPolygons = [];
const pitchPolygons = [];
const keys = new Set();
let pathCount = 0, greenCount = 0, pitchCount = 0, treeCount = 0;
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
  const explicitColor=tags['building:colour']||tags['building:color']||tags.colour||tags.color;
  if(explicitColor)return explicitColor;
  const kind = String(tags.building || '').toLowerCase();
  if (kind.includes('school') || kind.includes('university')) return '#d6d9d8';
  if (kind.includes('residential') || kind.includes('dormitory')) return '#d7c9b9';
  return ['#d8d9d5','#d4d7dc','#cfc9bd','#e1d9cb','#c8d2d0'][i % 5];
}
function disposeObject3D(root){
  if(!root?.traverse)return;
  root.traverse(object=>{
    if(object.geometry?.dispose)object.geometry.dispose();
    const materials=Array.isArray(object.material)?object.material:[object.material];
    materials.filter(Boolean).forEach(material=>{if(material.map?.dispose)material.map.dispose();if(material.dispose)material.dispose();});
  });
}
function signedPolygonArea(points) {
  let area = 0;
  for (let i=0,j=points.length-1;i<points.length;j=i++) area += points[j].x*points[i].z-points[i].x*points[j].z;
  return area/2;
}
function polygonArea(points) { return Math.abs(signedPolygonArea(points)); }
// Return a consistently outward-facing normal for an edge in the XZ ground plane.
// Unlike centroid-to-edge vectors, this remains correct for concave footprints.
function outwardEdgeNormal(a,b,winding) {
  const dx=b.x-a.x,dz=b.z-a.z,length=Math.hypot(dx,dz)||1;
  return winding>=0?{x:dz/length,z:-dx/length}:{x:-dz/length,z:dx/length};
}
function registerCollisionPolygon(poly){
  collisionPolygons.push(poly);
  const minX=Math.min(...poly.map(p=>p.x)),maxX=Math.max(...poly.map(p=>p.x)),minZ=Math.min(...poly.map(p=>p.z)),maxZ=Math.max(...poly.map(p=>p.z));
  for(let gx=Math.floor(minX/COLLISION_CELL_SIZE);gx<=Math.floor(maxX/COLLISION_CELL_SIZE);gx++)for(let gz=Math.floor(minZ/COLLISION_CELL_SIZE);gz<=Math.floor(maxZ/COLLISION_CELL_SIZE);gz++){
    const key=gx+':'+gz;if(!collisionGrid.has(key))collisionGrid.set(key,[]);collisionGrid.get(key).push(poly);
  }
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
  const raw=String(tags.height||'').trim().toLowerCase(),parsed=Number.parseFloat(raw.replace(/[^0-9.]/g,''));
  const h=raw.includes('ft')?parsed*.3048:parsed;
  if(Number.isFinite(h)&&h>=3&&h<=120)return h;
  const levels=Number.parseFloat(tags['building:levels']||tags.levels||'');
  const roofHeight=Number.parseFloat(tags['roof:height']||'');
  if(Number.isFinite(levels)&&levels>=1&&levels<=35)return levels*3.15+(Number.isFinite(roofHeight)?roofHeight:0);
  return 8.5;
}
function makeFootprintShape(points) {
  const shape = new THREE.Shape();
  shape.moveTo(points[0].x, -points[0].z);
  for (let i = 1; i < points.length; i++) shape.lineTo(points[i].x, -points[i].z);
  shape.closePath();
  return shape;
}
function roofMaterialProperties(tags) {
  const material=String(tags['roof:material']||tags['building:material']||'').toLowerCase();
  // Only mapped material tags influence the finish; unknown values stay neutral.
  if(/metal|steel|aluminium|copper|zinc/.test(material))return {roughness:.42,metalness:.28};
  if(/glass/.test(material))return {roughness:.24,metalness:.08};
  if(/slate|tile|shingle/.test(material))return {roughness:.78,metalness:.02};
  if(/concrete|cement|gravel|asphalt|bitumen/.test(material))return {roughness:.94,metalness:0};
  return {roughness:.88,metalness:0};
}
function addBuildingRoof(points, height, tags) {
  const finish=roofMaterialProperties(tags);
  const roof = new THREE.Mesh(new THREE.ShapeGeometry(makeFootprintShape(points)),new THREE.MeshStandardMaterial({color:tags['roof:colour']||tags['roof:color']||'#a9aaa5',...finish,side:THREE.DoubleSide}));
  roof.rotation.x=-Math.PI/2;roof.position.y=height+.035;roof.receiveShadow=true;world.add(roof);
  if(!tags.roof||['flat','terrace'].includes(String(tags.roof).toLowerCase())){
    for(let i=0;i<points.length;i++){
      const a=points[i],b=points[(i+1)%points.length];
      buildingRoofEdgePositions.push(a.x,height+.32,a.z,b.x,height+.32,b.z);
    }
  }
  return roof;
}
function addBuildingEntrance(points,height,baseColor){
  if(height<4)return;let edge=null;
  for(let i=0;i<points.length;i++){const a=points[i],b=points[(i+1)%points.length],length=Math.hypot(b.x-a.x,b.z-a.z);if(!edge||length>edge.length)edge={a,b,length};}
  if(!edge||edge.length<5)return;
  const {a,b}=edge,midX=(a.x+b.x)/2,midZ=(a.z+b.z)/2;
  const {x:nx,z:nz}=outwardEdgeNormal(a,b,signedPolygonArea(points));
  const angle=Math.atan2(nx,nz);
  const door=new THREE.Mesh(new THREE.BoxGeometry(1.55,2.45,.12),new THREE.MeshStandardMaterial({color:'#263e50',roughness:.42,metalness:.18}));
  door.position.set(midX+nx*.07,1.25,midZ+nz*.07);door.rotation.y=angle;door.castShadow=true;world.add(door);
  const canopy=new THREE.Mesh(new THREE.BoxGeometry(3.2,.18,1.35),new THREE.MeshStandardMaterial({color:baseColor,roughness:.75}));
  canopy.position.set(midX+nx*.62,2.72,midZ+nz*.62);canopy.rotation.y=angle;canopy.castShadow=true;world.add(canopy);
  const step=new THREE.Mesh(new THREE.BoxGeometry(2.5,.16,.8),new THREE.MeshStandardMaterial({color:'#b9b9b1',roughness:1}));
  step.position.set(midX+nx*.48,.08,midZ+nz*.48);step.rotation.y=angle;world.add(step);
}
function addBuilding(element, index) {
  const pts = (element.geometry || []).map(p => localPoint(p.lat,p.lon));
  if (pts.length < 4) return;
  if (Math.hypot(pts[0].x-pts[pts.length-1].x,pts[0].z-pts[pts.length-1].z) < 0.2) pts.pop();
  if (pts.length < 3) return;
  const area = polygonArea(pts);
  if (area < 22 || area > 30000) return;
  const shape = makeFootprintShape(pts);
  const tags = element.tags || {};
  const height = parseHeight(tags);
  const mappedHeight = Number.parseFloat(String(tags.height || '').replace(/[^0-9.]/g,''));
  const mappedLevels = Number.parseFloat(tags['building:levels'] || tags.levels || '');
  const heightIsEstimated = !(mappedHeight >= 3 && mappedHeight <= 120) && !(mappedLevels >= 1 && mappedLevels <= 35);
  const geometry = new THREE.ExtrudeGeometry(shape,{depth:height,bevelEnabled:false,curveSegments:1});
  geometry.rotateX(-Math.PI/2);
  const material = new THREE.MeshStandardMaterial({color:colorForBuilding(tags,index),roughness:.86});
  const mesh = new THREE.Mesh(geometry,material);
  mesh.castShadow = true; mesh.receiveShadow = true;
  mesh.userData = { name: tags.name || tags['name:en'] || 'Unnamed mapped building', tags, height, heightIsEstimated, area, id: element.id, source: 'OpenStreetMap footprint' };
  world.add(mesh); buildingMeshes.push(mesh); registerCollisionPolygon(pts);
  const roofMesh=addBuildingRoof(pts,height,tags);roofMesh.userData=mesh.userData;buildingClickTargets.push(roofMesh);
  // Entrance locations are marked only when an actual OSM entrance node exists.
  // Repeated facade windows add architectural scale without inventing a building footprint.
  const winding=signedPolygonArea(pts);
  const taggedLevels=Number.parseFloat(tags['building:levels']||tags.levels||'');
  const taggedFloorCount=Number.isFinite(taggedLevels)&&taggedLevels>=1?Math.round(taggedLevels):Math.floor(height/3.15);
  const floors=Math.max(1,Math.min(12,taggedFloorCount,Math.floor((height-.3)/3.05)));
  for(let e=0;e<pts.length;e++){
    const a=pts[e], b=pts[(e+1)%pts.length], dx=b.x-a.x, dz=b.z-a.z, len=Math.hypot(dx,dz);
    const steps=Math.min(24,Math.floor(len/3.4));
    if(steps<1)continue;
    const {x:nx,z:nz}=outwardEdgeNormal(a,b,winding);
    // A window's local +Z face points outward; its local X axis follows the wall.
    const angle=Math.atan2(nx,nz);
    for(let floor=0;floor<floors;floor++){
      const y=floor*3.05+1.78;
      if(y+0.56>height-.12)continue;
      for(let w=0;w<steps;w++){
        const t=(w+.5)/steps;
        facadeWindowInstances.push({x:a.x+dx*t+nx*.055,z:a.z+dz*t+nz*.055,y,angle});
      }
    }
  }
  const mappedName=element.tags?.name||element.tags?.['name:en'];
  if(mappedName){
    const labelCanvas=document.createElement('canvas');labelCanvas.width=512;labelCanvas.height=128;
    const ctx=labelCanvas.getContext('2d');ctx.fillStyle='rgba(7,20,38,.84)';ctx.beginPath();ctx.roundRect(8,8,496,112,18);ctx.fill();
    ctx.strokeStyle='rgba(111,220,177,.8)';ctx.lineWidth=3;ctx.stroke();
    ctx.font='700 34px Arial';ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillStyle='#f4f8ff';ctx.fillText(String(mappedName).slice(0,28),256,64,460);
    const texture=new THREE.CanvasTexture(labelCanvas);texture.colorSpace=THREE.SRGBColorSpace;
    const sprite=new THREE.Sprite(new THREE.SpriteMaterial({map:texture,transparent:true,depthTest:false}));
    const centroid=pts.reduce((acc,p)=>({x:acc.x+p.x/pts.length,z:acc.z+p.z/pts.length}),{x:0,z:0});
    sprite.position.set(centroid.x,height+4,centroid.z);sprite.scale.set(Math.min(23,Math.max(9,String(mappedName).length*.48)),2.8,1);world.add(sprite);
  }
  const outlineSource = new THREE.ShapeGeometry(shape);
  const edges = new THREE.EdgesGeometry(outlineSource);
  const edgeAttribute = edges.getAttribute('position');
  for(let i=0;i<edgeAttribute.count;i++){
    buildingOutlinePositions.push(edgeAttribute.getX(i),.025,-edgeAttribute.getY(i));
  }
  edges.dispose();
  outlineSource.dispose();
}
function addPath(element) {
  const coords=(element.geometry||[]).map(p=>localPoint(p.lat,p.lon));
  if(coords.length<2)return;
  const highway=String(element.tags?.highway||'');
  const foot=['footway','path','pedestrian','steps','cycleway'].includes(highway);
  const taggedWidth=Number.parseFloat(String(element.tags?.width||'').replace(/[^0-9.]/g,''));
  const laneCount=Number.parseFloat(element.tags?.lanes||'');
  const defaultWidth=foot?2.1:highway==='primary'?11:highway==='secondary'?8:highway==='tertiary'?6:highway==='residential'?4.8:3.2;
  const width=Number.isFinite(taggedWidth)&&taggedWidth>=1&&taggedWidth<=40?taggedWidth:Number.isFinite(laneCount)&&laneCount>=1&&laneCount<=8?laneCount*3.1:defaultWidth;
  if(['primary','secondary','tertiary','residential','living_street','service'].includes(highway)&&coords.length>2)roadRoutes.push(coords);
  // Remove duplicate OSM vertices before building the road strip. Consecutive
  // segment quads create visible gaps at bends, so share one limited miter
  // cross-section at every path vertex instead.
  const cleanCoords=coords.filter((point,index)=>index===0||Math.hypot(point.x-coords[index-1].x,point.z-coords[index-1].z)>.08);
  if(cleanCoords.length<2)return;
  const halfWidth=width/2,left=[],right=[],segmentNormals=[];
  for(let i=0;i<cleanCoords.length-1;i++){
    const a=cleanCoords[i],b=cleanCoords[i+1],dx=b.x-a.x,dz=b.z-a.z,len=Math.hypot(dx,dz)||1;
    segmentNormals.push({x:-dz/len,z:dx/len});
  }
  for(let i=0;i<cleanCoords.length;i++){
    const previous=segmentNormals[Math.max(0,i-1)],next=segmentNormals[Math.min(segmentNormals.length-1,i)];
    let mx=previous.x+next.x,mz=previous.z+next.z,ml=Math.hypot(mx,mz);
    if(ml<1e-4){mx=next.x;mz=next.z;ml=1;}
    mx/=ml;mz/=ml;
    const denominator=mx*next.x+mz*next.z;
    const safeDenominator=Math.abs(denominator)<.25?(denominator<0?-.25:.25):denominator;
    const miterLength=Math.min(Math.abs(halfWidth/safeDenominator),halfWidth*2.5)*Math.sign(safeDenominator||1);
    const point=cleanCoords[i],ox=mx*miterLength,oz=mz*miterLength;
    left.push(new THREE.Vector3(point.x+ox,.012,point.z+oz));
    right.push(new THREE.Vector3(point.x-ox,.012,point.z-oz));
  }
  const positions=[],indices=[];
  for(let i=0;i<cleanCoords.length;i++){
    positions.push(left[i].x,left[i].y,left[i].z,right[i].x,right[i].y,right[i].z);
    if(i<cleanCoords.length-1){const base=i*2;indices.push(base,base+1,base+2,base+2,base+1,base+3);}
  }
  const center=cleanCoords.reduce((sum,p)=>({x:sum.x+p.x/cleanCoords.length,z:sum.z+p.z/cleanCoords.length}),{x:0,z:0});
  const tileX=Math.floor(center.x/160),tileZ=Math.floor(center.z/160),batchKey=tileX+':'+tileZ+':'+(foot?'foot':'road');
  let batch=pathGeometryBatches.get(batchKey);
  if(!batch){batch={positions:[],indices:[],foot};pathGeometryBatches.set(batchKey,batch);}
  const vertexOffset=batch.positions.length/3;
  batch.positions.push(...positions);
  for(const index of indices)batch.indices.push(index+vertexOffset);
  if(['footway','path','pedestrian','steps','cycleway','living_street','residential','service'].includes(highway)){
    pedestrianRoutes.push(coords);
    for(const point of coords){const key=Math.round(point.x/3)+':'+Math.round(point.z/3);if(!pedestrianWaypointKeys.has(key)){pedestrianWaypointKeys.add(key);pedestrianWaypoints.push({x:point.x,z:point.z});}}
  }
  const points=coords.map(p=>new THREE.Vector3(p.x,.045,p.z));
  if(foot){
    world.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(points),new THREE.LineBasicMaterial({color:'#e2d9c7',transparent:true,opacity:.72})));
  }else if(['primary','secondary','tertiary'].includes(highway)){
    const centerLine=new THREE.Line(new THREE.BufferGeometry().setFromPoints(coords.map(p=>new THREE.Vector3(p.x,.052,p.z))),new THREE.LineDashedMaterial({color:'#e9dfad',dashSize:3.2,gapSize:2.4,transparent:true,opacity:.78}));
    centerLine.computeLineDistances();world.add(centerLine);
    // Soft road-edge guides improve visual readability without changing mapped alignment.
    for(const edgePoints of [left,right]){
      const guide=edgePoints.map(point=>new THREE.Vector3(point.x,.047,point.z));
      world.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(guide),new THREE.LineBasicMaterial({color:'#b9c0bd',transparent:true,opacity:.38})));
    }
  }else{
    world.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(points),new THREE.LineBasicMaterial({color:'#8d9496',transparent:true,opacity:.42})));
  }
  pathCount++;
}
function flushPathGeometryBatches(){
  for(const batch of pathGeometryBatches.values()){
    if(!batch.positions.length||!batch.indices.length)continue;
    const geometry=new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.Float32BufferAttribute(batch.positions,3));
    geometry.setIndex(batch.indices);
    geometry.computeVertexNormals();
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    const mesh=new THREE.Mesh(geometry,batch.foot?campusMaterials.footpath:campusMaterials.road);
    mesh.receiveShadow=true;
    world.add(mesh);
  }
  pathGeometryBatches.clear();
}
function addGreen(element,index){
  const pts=(element.geometry||[]).map(p=>localPoint(p.lat,p.lon));
  if(pts.length<4)return;
  if(Math.hypot(pts[0].x-pts[pts.length-1].x,pts[0].z-pts[pts.length-1].z)<.2)pts.pop();
  if(pts.length<3)return;
  const area=polygonArea(pts);if(area<45||area>90000)return;
  const shape=new THREE.Shape();shape.moveTo(pts[0].x,-pts[0].z);for(let i=1;i<pts.length;i++)shape.lineTo(pts[i].x,-pts[i].z);shape.closePath();
  const tag=element.tags||{},isWood=tag.landuse==='forest'||tag.natural==='wood';
  const mesh=new THREE.Mesh(new THREE.ShapeGeometry(shape),isWood?campusMaterials.wood:campusMaterials.green);
  mesh.rotation.x=-Math.PI/2;mesh.position.y=.006;mesh.receiveShadow=true;world.add(mesh);
  greenPolygons.push(pts);greenCount++;
}
function addPitch(element,index){
  const pts=(element.geometry||[]).map(p=>localPoint(p.lat,p.lon));if(pts.length<4)return;
  if(Math.hypot(pts[0].x-pts[pts.length-1].x,pts[0].z-pts[pts.length-1].z)<.2)pts.pop();
  if(pts.length<3)return;
  const shape=new THREE.Shape();shape.moveTo(pts[0].x,-pts[0].z);for(let i=1;i<pts.length;i++)shape.lineTo(pts[i].x,-pts[i].z);shape.closePath();
  const kind=String(element.tags?.sport||element.tags?.leisure||'');
  const tint=kind.includes('tennis')?'#547c78':kind.includes('basketball')?'#9a7958':'#477d52';
  const pitchMaterial=kind.includes('tennis')?campusMaterials.pitchTennis:kind.includes('basketball')?campusMaterials.pitchBasketball:campusMaterials.pitchDefault;
  const mesh=new THREE.Mesh(new THREE.ShapeGeometry(shape),pitchMaterial);
  mesh.rotation.x=-Math.PI/2;mesh.position.y=.025;world.add(mesh);
  const minX=Math.min(...pts.map(p=>p.x)),maxX=Math.max(...pts.map(p=>p.x)),minZ=Math.min(...pts.map(p=>p.z)),maxZ=Math.max(...pts.map(p=>p.z));
  const corners=[[minX,.06,minZ,maxX,.06,minZ],[maxX,.06,minZ,maxX,.06,maxZ],[maxX,.06,maxZ,minX,.06,maxZ],[minX,.06,maxZ,minX,.06,minZ]];
  corners.forEach(segment=>pitchOutlineLinePositions.push(...segment));
  pitchPolygons.push(pts);pitchCount++;
}
function addWater(element){
  const pts=(element.geometry||[]).map(p=>localPoint(p.lat,p.lon));if(pts.length<4)return;
  const shape=new THREE.Shape();shape.moveTo(pts[0].x,-pts[0].z);for(let i=1;i<pts.length;i++)shape.lineTo(pts[i].x,-pts[i].z);shape.closePath();
  const mesh=new THREE.Mesh(new THREE.ShapeGeometry(shape),campusMaterials.water);
  mesh.rotation.x=-Math.PI/2;mesh.position.y=.035;world.add(mesh);
}
function addParking(element){
  const pts=(element.geometry||[]).map(p=>localPoint(p.lat,p.lon));if(pts.length<4)return;
  const shape=new THREE.Shape();shape.moveTo(pts[0].x,-pts[0].z);for(let i=1;i<pts.length;i++)shape.lineTo(pts[i].x,-pts[i].z);shape.closePath();
  const mesh=new THREE.Mesh(new THREE.ShapeGeometry(shape),campusMaterials.parking);
  mesh.rotation.x=-Math.PI/2;mesh.position.y=.018;world.add(mesh);
}
function addCampusNode(element){
  if(!Number.isFinite(element.lat)||!Number.isFinite(element.lon))return;
  const point=localPoint(element.lat,element.lon),tags=element.tags||{};
  if(tags.natural==='tree')return;
  const group=new THREE.Group();group.position.set(point.x,0,point.z);
  const kind=tags.amenity||tags.shop||tags.highway||'',label=tags.name||tags['name:en']||'';
  if(kind==='bench'){
    const wood=new THREE.MeshStandardMaterial({color:'#8a6747',roughness:.95}),metal=new THREE.MeshStandardMaterial({color:'#46535b',roughness:.8,metalness:.25});
    const seat=new THREE.Mesh(new THREE.BoxGeometry(1.65,.12,.48),wood);seat.position.y=.58;group.add(seat);
    const back=new THREE.Mesh(new THREE.BoxGeometry(1.65,.58,.1),wood);back.position.set(0,.91,.19);group.add(back);
    for(const x of [-.62,.62]){const leg=new THREE.Mesh(new THREE.BoxGeometry(.1,.58,.12),metal);leg.position.set(x,.29,0);group.add(leg);}
    campusBenches.push({x:point.x,z:point.z,group});
  }else if(kind==='street_lamp'){
    const poleMat=new THREE.MeshStandardMaterial({color:'#46535b',metalness:.55,roughness:.5});
    const pole=new THREE.Mesh(new THREE.CylinderGeometry(.055,.085,5.2,7),poleMat);pole.position.y=2.6;group.add(pole);
    const arm=new THREE.Mesh(new THREE.BoxGeometry(.8,.07,.08),poleMat);arm.position.set(.34,5.05,0);group.add(arm);
    const lamp=new THREE.Mesh(new THREE.BoxGeometry(.42,.16,.3),new THREE.MeshStandardMaterial({color:'#e9dfb5',emissive:'#c99a45',emissiveIntensity:.22}));lamp.position.set(.68,4.98,0);group.add(lamp);
  }else if(kind==='bus_stop'){
    const pole=new THREE.Mesh(new THREE.CylinderGeometry(.045,.055,2.5,7),new THREE.MeshStandardMaterial({color:'#46535b'}));pole.position.y=1.25;group.add(pole);
    const board=new THREE.Mesh(new THREE.BoxGeometry(.85,.58,.09),new THREE.MeshStandardMaterial({color:'#1b5d63',roughness:.7}));board.position.y=2.12;group.add(board);
  }else if(tags.entrance){
    const marker=new THREE.Mesh(new THREE.CylinderGeometry(.18,.18,.12,12),new THREE.MeshStandardMaterial({color:'#5de0ad',emissive:'#176b4e',emissiveIntensity:.55}));marker.position.y=.08;group.add(marker);
  }else if(tags.shop||['cafe','restaurant','fast_food','library','toilets','drinking_water','shelter'].includes(kind)){
    const baseColor=tags.shop?'#c58b4d':kind==='library'?'#4b6e91':'#3f8876';
    const post=new THREE.Mesh(new THREE.BoxGeometry(.13,1.45,.13),new THREE.MeshStandardMaterial({color:'#46535b'}));post.position.y=.72;group.add(post);
    const sign=new THREE.Mesh(new THREE.BoxGeometry(1.35,.62,.12),new THREE.MeshStandardMaterial({color:baseColor,roughness:.7}));sign.position.y=1.65;group.add(sign);
    if(label){const c=document.createElement('canvas');c.width=384;c.height=96;const ctx=c.getContext('2d');ctx.fillStyle='#fff';ctx.font='bold 30px Arial';ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(label.slice(0,22),192,48,350);const tex=new THREE.CanvasTexture(c);tex.colorSpace=THREE.SRGBColorSpace;const textMesh=new THREE.Mesh(new THREE.PlaneGeometry(1.22,.3),new THREE.MeshBasicMaterial({map:tex,transparent:true}));textMesh.position.set(0,1.67,.071);group.add(textMesh);}
  }
  if(group.children.length){group.userData.poi={kind,label,x:point.x,z:point.z,source:element.type==='way'?'way centroid':'mapped node'};world.add(group);campusPOIs.push({kind,label,x:point.x,z:point.z});campusPOIObjects.push(group);}
}
function addMappedTree(element){
  if(!Number.isFinite(element.lat)||!Number.isFinite(element.lon))return;
  const p=localPoint(element.lat,element.lon);
  if(collides(p.x,p.z,2.2))return;
  addTreeAt(p.x,p.z,1);
}
const treeGeo=new THREE.ConeGeometry(1.35,4.8,7);
const treeMat=new THREE.MeshStandardMaterial({color:'#39734a',roughness:1});
const trunkGeo=new THREE.CylinderGeometry(.16,.23,1.15,6);
const trunkMat=new THREE.MeshStandardMaterial({color:'#70513a',roughness:1});
const treeInstances=[],trunkInstances=[];
function addTreeAt(x,z,scale=1){treeInstances.push({x,z,scale});trunkInstances.push({x,z,scale});}
function flushTrees(){
  if(!treeInstances.length)return;
  const crowns=new THREE.InstancedMesh(treeGeo,treeMat,treeInstances.length),trunks=new THREE.InstancedMesh(trunkGeo,trunkMat,trunkInstances.length);
  const d=new THREE.Object3D();
  treeInstances.forEach((p,i)=>{d.position.set(p.x,2.45*p.scale,p.z);d.scale.setScalar(p.scale);d.updateMatrix();crowns.setMatrixAt(i,d.matrix);d.position.y=.58*p.scale;d.scale.setScalar(p.scale);d.updateMatrix();trunks.setMatrixAt(i,d.matrix);});
  crowns.instanceMatrix.needsUpdate=true;trunks.instanceMatrix.needsUpdate=true;world.add(crowns,trunks);treeCount+=treeInstances.length;
}
function scatterGreenery(){
  greenPolygons.forEach((poly,index)=>{
    const xs=poly.map(p=>p.x),zs=poly.map(p=>p.z),minX=Math.min(...xs),maxX=Math.max(...xs),minZ=Math.min(...zs),maxZ=Math.max(...zs);
    const area=polygonArea(poly),target=Math.min(95,Math.floor(area/95));
    let seed=(index+1)*7919;
    const rand=()=>{seed=(seed*16807)%2147483647;return(seed-1)/2147483646;};
    let placed=0,attempt=0;
    while(placed<target&&attempt<target*12+20){attempt++;const p={x:minX+rand()*(maxX-minX),z:minZ+rand()*(maxZ-minZ)};
      if(!pointInPolygon(p,poly)||collides(p.x,p.z,2.1))continue;
      addTreeAt(p.x,p.z,.72+rand()*.48);placed++;
    }
  });
  flushTrees();
}
function readCampusCache() {
  try { const cached=JSON.parse(localStorage.getItem(CAMPUS_CACHE_KEY)||'null'); if(cached&&Array.isArray(cached.elements)&&cached.elements.length&&Number.isFinite(cached.savedAt)&&Date.now()-cached.savedAt<CAMPUS_CACHE_MAX_AGE)return cached; } catch {}
  return null;
}
function writeCampusCache(elements) { try { localStorage.setItem(CAMPUS_CACHE_KEY,JSON.stringify({savedAt:Date.now(),elements})); } catch(error) { console.warn('Campus cache unavailable:',error); } }
async function requestOverpass(query,label) {
  let lastError;
  try { const cooldown=Number(localStorage.getItem(OVERPASS_COOLDOWN_KEY)||0); if(cooldown>Date.now())throw new Error('OpenStreetMap rate limit cooldown active. Please retry in '+Math.ceil((cooldown-Date.now())/1000)+' seconds.'); }
  catch(error) { if(String(error?.message||'').includes('cooldown active'))throw error; }
  for(const endpoint of OVERPASS) {
    try {
      const response=await fetch(endpoint,{method:'POST',headers:{Accept:'application/json','Content-Type':'application/x-www-form-urlencoded;charset=UTF-8'},body:'data='+encodeURIComponent(query),signal:AbortSignal.timeout(25000),cache:'no-store'});
      if(response.status===429||response.status===406){try{localStorage.setItem(OVERPASS_COOLDOWN_KEY,String(Date.now()+30000));}catch{};throw new Error(label+' query was rate-limited (HTTP '+response.status+'). Pausing map requests for 30 seconds to respect OpenStreetMap service limits.');}
      if(!response.ok)throw new Error(label+' query returned HTTP '+response.status);
      const data=await response.json(); if(!Array.isArray(data.elements))throw new Error(label+' query returned invalid map data');
      try{localStorage.removeItem(OVERPASS_COOLDOWN_KEY);}catch{}
      return data.elements;
    } catch(error) { lastError=error;console.warn('Overpass endpoint failed:',endpoint,label,error);if(String(error?.message||'').includes('rate-limited'))break;await new Promise(resolve=>setTimeout(resolve,900)); }
  }
  throw lastError||new Error(label+' query failed');
}
async function fetchCampusData() {
  const {south,west,north,east}=BOUNDS;
  const cached=readCampusCache();
  if(cached) { statusEl.textContent='Loading previously verified campus map…'; if(Date.now()-cached.savedAt>CAMPUS_REFRESH_INTERVAL)refreshCampusData().catch(error=>console.warn('Background campus refresh failed:',error)); return cached.elements; }
  statusEl.textContent='Loading mapped buildings…';
  const buildingQuery=`[out:json][timeout:20];way["building"](${south},${west},${north},${east});out geom;`;
  const contextQuery=`[out:json][timeout:20];(way["highway"](${south},${west},${north},${east});way["amenity"~"bench|cafe|restaurant|fast_food|library|toilets|drinking_water|shelter"](${south},${west},${north},${east});way["shop"](${south},${west},${north},${east});way["landuse"~"grass|forest|meadow|recreation_ground|education|institutional"](${south},${west},${north},${east});way["amenity"="university"](${south},${west},${north},${east});way["natural"~"wood|water"](${south},${west},${north},${east});way["leisure"~"pitch|sports_centre|park"](${south},${west},${north},${east});way["amenity"="parking"](${south},${west},${north},${east}););out geom;`;
  const detailQuery=`[out:json][timeout:14];(node["natural"="tree"](${south},${west},${north},${east});node["amenity"~"bench|cafe|restaurant|fast_food|library|toilets|drinking_water|shelter"](${south},${west},${north},${east});node["shop"](${south},${west},${north},${east});node["highway"~"street_lamp|bus_stop"](${south},${west},${north},${east});node["entrance"](${south},${west},${north},${east}););out body;`;
  const buildings=await requestOverpass(buildingQuery,'Building footprints');
  if(!buildings.some(e=>e.tags?.building&&e.geometry?.length>=4))throw new Error('No verified building footprints were returned for the GLA campus bounds.');
  statusEl.textContent='Loading campus roads and grounds…';
  let context=[];try{context=await requestOverpass(contextQuery,'Roads and grounds');}catch(error){console.warn('Optional roads/grounds unavailable:',error);}
  let details=[];try{details=await requestOverpass(detailQuery,'Campus amenities and trees');}catch(error){console.warn('Optional campus amenities/tree locations unavailable:',error);}
  const byId=new Map();[...buildings,...context,...details].forEach(element=>byId.set(element.type+'/'+element.id,element));
  const elements=[...byId.values()];writeCampusCache(elements);return elements;
}
async function refreshCampusData() {
  const {south,west,north,east}=BOUNDS;
  const query=`[out:json][timeout:24];(way["building"](${south},${west},${north},${east});way["highway"](${south},${west},${north},${east});way["amenity"~"bench|cafe|restaurant|fast_food|library|toilets|drinking_water|shelter"](${south},${west},${north},${east});way["shop"](${south},${west},${north},${east});way["landuse"~"grass|forest|meadow|recreation_ground|education|institutional"](${south},${west},${north},${east});way["amenity"="university"](${south},${west},${north},${east});way["natural"~"wood|water"](${south},${west},${north},${east});way["leisure"~"pitch|sports_centre|park"](${south},${west},${north},${east});way["amenity"="parking"](${south},${west},${north},${east});node["natural"="tree"](${south},${west},${north},${east});node["amenity"~"bench|cafe|restaurant|fast_food|library|toilets|drinking_water|shelter"](${south},${west},${north},${east});node["shop"](${south},${west},${north},${east});node["highway"~"street_lamp|bus_stop"](${south},${west},${north},${east});node["entrance"](${south},${west},${north},${east}););out geom;`;
  const elements=await requestOverpass(query,'Campus refresh');if(elements.some(e=>e.tags?.building&&e.geometry?.length>=4))writeCampusCache(elements);
}
function makeTrafficVehicle(index){
  const group=new THREE.Group(),paint=new THREE.MeshStandardMaterial({color:index===0?'#e6e9e5':'#d6a54b',roughness:.55,metalness:.18});
  const glass=new THREE.MeshStandardMaterial({color:'#496a7d',roughness:.25,metalness:.12});
  const body=new THREE.Mesh(new THREE.BoxGeometry(1.85,.78,3.8),paint);body.position.y=.72;group.add(body);
  const cabin=new THREE.Mesh(new THREE.BoxGeometry(1.5,.72,1.9),glass);cabin.position.set(0,1.42,-.25);group.add(cabin);
  const wheels=[];
  for(const x of [-.92,.92])for(const z of [-1.22,1.22]){const wheel=new THREE.Mesh(new THREE.CylinderGeometry(.34,.34,.18,12),new THREE.MeshStandardMaterial({color:'#202329',roughness:1}));wheel.rotation.z=Math.PI/2;wheel.position.set(x,.38,z);group.add(wheel);wheels.push(wheel);}
  world.add(group);
  return {group,wheels,route:null,segment:0,t:0,direction:1,speed:index===0?4.2:5.4};
}
function startCampusTraffic(){
  trafficVehicles.forEach(v=>{world.remove(v.group);disposeObject3D(v.group);});trafficVehicles.length=0;
  const routes=roadRoutes.filter(route=>route.length>2).map(route=>({route,length:route.reduce((sum,p,i)=>i?sum+Math.hypot(p.x-route[i-1].x,p.z-route[i-1].z):0,0)})).filter(item=>item.length>90).sort((a,b)=>b.length-a.length);
  const chosen=routes.slice(0,2);
  chosen.forEach((item,index)=>{
    const vehicle=makeTrafficVehicle(index);vehicle.route=item.route;vehicle.segment=0;vehicle.t=index===0?.08:.58;trafficVehicles.push(vehicle);
  });
}
function updateCampusTraffic(dt){
  for(const vehicle of trafficVehicles){
    const route=vehicle.route;if(!route||route.length<2)continue;
    let a=route[vehicle.segment],b=route[vehicle.segment+1];if(!a||!b)continue;
    const segmentLength=Math.hypot(b.x-a.x,b.z-a.z)||1;
    vehicle.t+=vehicle.direction*vehicle.speed*dt/segmentLength;
    while(vehicle.t>1||vehicle.t<0){
      if(vehicle.t>1){vehicle.t-=1;vehicle.segment+=1;if(vehicle.segment>=route.length-1){vehicle.segment=route.length-2;vehicle.direction=-1;}}
      else{vehicle.t+=1;vehicle.segment-=1;if(vehicle.segment<0){vehicle.segment=0;vehicle.direction=1;}}
      a=route[vehicle.segment];b=route[vehicle.segment+1];if(!a||!b)break;
    }
    if(!a||!b)continue;
    const x=a.x+(b.x-a.x)*vehicle.t,z=a.z+(b.z-a.z)*vehicle.t;
    if(insidePlayableArea(x,z)&&!collides(x,z,1.2)){vehicle.group.position.set(x,0,z);vehicle.group.rotation.y=Math.atan2((b.x-a.x)*vehicle.direction,-(b.z-a.z)*vehicle.direction);vehicle.wheels.forEach(w=>w.rotation.x-=dt*vehicle.speed*2.5);}
  }
}
function flushFacadeWindows() {
  if(!facadeWindowInstances.length)return;
  const facade=new THREE.InstancedMesh(facadeWindowGeometry,facadeWindowMaterial,facadeWindowInstances.length);
  const dummy=new THREE.Object3D();
  facadeWindowInstances.forEach((v,i)=>{
    dummy.position.set(v.x,v.y,v.z);
    dummy.rotation.y=v.angle;
    dummy.updateMatrix();
    facade.setMatrixAt(i,dummy.matrix);
  });
  facade.instanceMatrix.needsUpdate=true;
  facade.computeBoundingSphere();
  world.add(facade);
}
// Freeze only the completed campus environment. Actors, traffic, mission markers and
// player-controlled objects are created/updated separately and must remain dynamic.
let staticCampusObjectsFrozen=0;
function freezeStaticCampusTransforms() {
  const dynamicRoots=new Set(trafficVehicles.map(vehicle=>vehicle.group));
  for(const root of world.children){
    if(dynamicRoots.has(root))continue;
    root.traverse(object=>{
      object.updateMatrix();
      object.matrixAutoUpdate=false;
      staticCampusObjectsFrozen++;
    });
  }
  // Ensure the frozen local matrices are propagated before the first gameplay frame.
  world.updateMatrixWorld(true);
}

function flushGroundDetailLines() {
  const batches=[
    [campusBoundaryLinePositions,campusMaterials.campusBoundary],
    [pitchOutlineLinePositions,campusMaterials.pitchOutline]
  ];
  for(const [positions,material] of batches){
    if(!positions.length)continue;
    const geometry=new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
    geometry.computeBoundingSphere();
    world.add(new THREE.LineSegments(geometry,material));
  }
}
function flushBuildingDetailLines() {
  if(buildingOutlinePositions.length){
    const geometry=new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.Float32BufferAttribute(buildingOutlinePositions,3));
    world.add(new THREE.LineSegments(geometry,new THREE.LineBasicMaterial({color:'#89918d',transparent:true,opacity:.32})));
  }
  if(buildingRoofEdgePositions.length){
    const geometry=new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.Float32BufferAttribute(buildingRoofEdgePositions,3));
    world.add(new THREE.LineSegments(geometry,new THREE.LineBasicMaterial({color:'#8d918c',transparent:true,opacity:.72})));
  }
}
function addCampus(elements) {
  facadeWindowInstances.length=0;
  buildingOutlinePositions.length=0;
  buildingRoofEdgePositions.length=0;
  campusBoundaryLinePositions.length=0;
  pitchOutlineLinePositions.length=0;
  campusBoundaryPolygons.length=0;
  const boundaryElements=elements.filter(e=>(e.tags?.amenity==='university'||['education','institutional'].includes(e.tags?.landuse))&&e.geometry?.length>=4);
  boundaryElements.forEach(e=>{const pts=e.geometry.map(p=>localPoint(p.lat,p.lon));if(pts.length>=3)campusBoundaryPolygons.push(pts);});
  const inCampus=element=>{
    if(!campusBoundaryPolygons.length)return true;
    const points=(element.geometry||[]).length?element.geometry.map(p=>localPoint(p.lat,p.lon)):[localPoint(element.lat,element.lon)];
    if(!points.length||!Number.isFinite(points[0].x))return false;
    const center=points.reduce((v,p)=>({x:v.x+p.x/points.length,z:v.z+p.z/points.length}),{x:0,z:0});
    return campusBoundaryPolygons.some(poly=>pointInPolygon(center,poly)||points.some(p=>pointInPolygon(p,poly)));
  };
  campusBoundaryPolygons.forEach(poly=>{for(let i=0;i<poly.length;i++){const a=poly[i],b=poly[(i+1)%poly.length];campusBoundaryLinePositions.push(a.x,.085,a.z,b.x,.085,b.z);}});
  const buildings=elements.filter(e=>e.tags?.building&&e.geometry?.length>=4&&inCampus(e));
  const paths=elements.filter(e=>e.tags?.highway&&e.geometry?.length>=2&&inCampus(e));
  const greens=elements.filter(e=>(e.tags?.landuse==='grass'||e.tags?.landuse==='forest'||e.tags?.landuse==='meadow'||e.tags?.landuse==='recreation_ground'||e.tags?.natural==='wood')&&e.geometry?.length>=4&&inCampus(e));
  const pitches=elements.filter(e=>e.tags?.leisure==='pitch'&&e.geometry?.length>=4&&inCampus(e));
  const parking=elements.filter(e=>e.tags?.amenity==='parking'&&e.geometry?.length>=4&&inCampus(e));
  const waters=elements.filter(e=>e.tags?.natural==='water'&&e.geometry?.length>=4&&inCampus(e));
  const trees=elements.filter(e=>e.type==='node'&&e.tags?.natural==='tree'&&inCampus(e));
  const nodes=elements.filter(e=>e.type==='node'&&e.tags&&e.tags.natural!=='tree'&&inCampus(e));
  const amenityWays=elements.filter(e=>e.type==='way'&&!e.tags?.building&&(e.tags?.shop||['bench','cafe','restaurant','fast_food','library','toilets','drinking_water','shelter'].includes(e.tags?.amenity))&&e.geometry?.length>=3&&inCampus(e));
  greens.forEach(addGreen);pitches.forEach(addPitch);parking.forEach(addParking);waters.forEach(addWater);
  paths.forEach(addPath);flushPathGeometryBatches();buildings.forEach(addBuilding);flushGroundDetailLines();flushBuildingDetailLines();flushFacadeWindows();trees.forEach(addMappedTree);nodes.forEach(addCampusNode);
  amenityWays.forEach(element=>{const points=element.geometry;const lat=points.reduce((sum,p)=>sum+p.lat,0)/points.length,lon=points.reduce((sum,p)=>sum+p.lon,0)/points.length;addCampusNode({type:'way',id:element.id,lat,lon,tags:element.tags});});
  scatterGreenery();
  startCampusTraffic();
  freezeStaticCampusTransforms();
  countEl.textContent=String(buildingMeshes.length);
  const extra=document.querySelector('#world-details');
  if(extra)extra.textContent=`${pathCount} mapped roads/paths · ${greenCount} green zones · ${pitchCount} sports areas · ${treeCount} trees · ${campusBenches.length} mapped benches · ${campusPOIs.length} mapped campus amenities · untagged building heights are estimated`;
  return buildingMeshes.length;
}

const player = new THREE.Group();
const skinMat=new THREE.MeshStandardMaterial({color:'#b98261',roughness:.78});
const shirtMat=new THREE.MeshStandardMaterial({color:'#17618b',roughness:.82});
const trouserMat=new THREE.MeshStandardMaterial({color:'#202d40',roughness:.9});
const shoeMat=new THREE.MeshStandardMaterial({color:'#e2e7e9',roughness:.8});
const torso=new THREE.Mesh(new THREE.BoxGeometry(.72,.82,.4),shirtMat);
torso.position.y=1.12;torso.castShadow=true;player.add(torso);
const neck=new THREE.Mesh(new THREE.CylinderGeometry(.105,.12,.18,8),skinMat);neck.position.y=1.59;player.add(neck);
const head=new THREE.Mesh(new THREE.SphereGeometry(.245,16,14),skinMat);head.position.y=1.82;head.castShadow=true;player.add(head);
const hair=new THREE.Mesh(new THREE.SphereGeometry(.25,14,8,0,Math.PI*2,0,Math.PI*.56),new THREE.MeshStandardMaterial({color:'#202329',roughness:1}));
hair.position.y=1.91;hair.castShadow=true;player.add(hair);
const face=new THREE.Mesh(new THREE.BoxGeometry(.17,.055,.035),new THREE.MeshStandardMaterial({color:'#17232e'}));face.position.set(0,1.81,-.232);player.add(face);
const backpack=new THREE.Mesh(new THREE.BoxGeometry(.48,.56,.2),new THREE.MeshStandardMaterial({color:'#d49a38',roughness:.9}));backpack.position.set(0,1.15,.27);backpack.castShadow=true;player.add(backpack);
function makeLimb(x,y,length,radius,material){
  const pivot=new THREE.Group();pivot.position.set(x,y,0);
  const limb=new THREE.Mesh(new THREE.CylinderGeometry(radius*.82,radius,length,8),material);
  limb.position.y=-length/2;limb.castShadow=true;pivot.add(limb);player.add(pivot);return pivot;
}
const leftArm=makeLimb(-.43,1.42,.62,.115,skinMat),rightArm=makeLimb(.43,1.42,.62,.115,skinMat);
const leftLeg=makeLimb(-.19,.72,.72,.14,trouserMat),rightLeg=makeLimb(.19,.72,.72,.14,trouserMat);
for(const x of [-.19,.19]){
  const shoe=new THREE.Mesh(new THREE.BoxGeometry(.24,.13,.38),shoeMat);shoe.position.set(x,.08,-.07);shoe.castShadow=true;player.add(shoe);
}
scene.add(player);
let walkPhase=0;
const carWheels=[];

const car = new THREE.Group();
const carBody = new THREE.Mesh(new THREE.BoxGeometry(2.05,.72,3.7),new THREE.MeshStandardMaterial({color:'#d84c3d',metalness:.25,roughness:.45}));
carBody.position.y=.72; carBody.castShadow=true; car.add(carBody);
const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.55,.72,1.8),new THREE.MeshStandardMaterial({color:'#8fb7c8',metalness:.1,roughness:.25}));
cabin.position.set(0,1.38,-.25); cabin.castShadow=true; car.add(cabin);
for(const x of [-.9,.9])for(const z of [-1.2,1.2]){
  const wheel=new THREE.Mesh(new THREE.CylinderGeometry(.38,.38,.22,16),new THREE.MeshStandardMaterial({color:'#171a1e',roughness:1}));
  wheel.rotation.z=Math.PI/2;wheel.position.set(x,.4,z);car.add(wheel);carWheels.push(wheel);
}
car.visible=false;scene.add(car);

const questPanel=document.querySelector('#quest-panel');
const questProgress=document.querySelector('#quest-progress');
const questFill=document.querySelector('#quest-fill');
const questTitle=document.querySelector('#quest-title');
const questDescription=document.querySelector('#quest-description');
const questReward=document.querySelector('#quest-reward');
const gameToast=document.querySelector('#game-toast');
let missionItems=[];
let missionCollected=0;
let toastUntil=0;
let missionComplete=false;
function showGameToast(message){
  if(!gameToast)return;
  gameToast.textContent=message;gameToast.classList.add('show');toastUntil=performance.now()+1700;
}
function updateMissionHud(){
  if(questProgress)questProgress.textContent=missionCollected+' / 5';
  if(questFill)questFill.style.width=(missionCollected/5*100)+'%';
  if(missionCollected>=5){
    missionComplete=true;
    if(questTitle)questTitle.textContent='Campus Explorer · Complete';
    if(questDescription)questDescription.textContent='All 5 campus badges collected. Explore freely or switch to vehicle mode.';
    if(questReward)questReward.textContent='Reward · Explorer badge unlocked';
  }else if(questTitle)questTitle.textContent='Campus Explorer';
}
function clearMission(){
  missionItems.forEach(item=>{world.remove(item.group);disposeObject3D(item.group);});missionItems=[];
  missionCollected=0;missionComplete=false;updateMissionHud();
}
function startCampusMission(origin){
  clearMission();
  const offsets=[[13,0],[-13,5],[4,-17],[-7,-22],[21,18]];
  offsets.forEach(([ox,oz],index)=>{
    let point=findOpenSpawn({x:origin.x+ox,z:origin.z+oz});
    if(Math.hypot(point.x-origin.x,point.z-origin.z)<4)point=findOpenSpawn({x:origin.x+ox*1.8,z:origin.z+oz*1.8});
    const group=new THREE.Group();
    const halo=new THREE.Mesh(new THREE.TorusGeometry(1.05,.075,8,24),new THREE.MeshBasicMaterial({color:0x63f0bd}));
    halo.rotation.x=Math.PI/2;halo.position.y=.16;group.add(halo);
    const orb=new THREE.Mesh(new THREE.IcosahedronGeometry(.48,1),new THREE.MeshStandardMaterial({color:0x8bffcf,emissive:0x1aa979,emissiveIntensity:1.2,metalness:.2,roughness:.2}));
    orb.position.y=1.15;group.add(orb);
    const light=new THREE.PointLight(0x59ffc0,2.2,8);light.position.y=1.4;group.add(light);
    group.position.set(point.x,0,point.z);world.add(group);
    missionItems.push({group,orb,halo,index,collected:false,phase:index*.9});
  });
  if(questDescription)questDescription.textContent='Find and walk through the 5 glowing badges scattered around the area.';
  if(questReward)questReward.textContent='Reward · Explorer badge unlocked';
  showGameToast('Mission started · collect 5 glowing badges');
}
function updateMission(dt,now){
  if(gameToast&&now>toastUntil)gameToast.classList.remove('show');
  if(!worldReady||missionComplete)return;
  const target=vehicleMode?car:player;
  missionItems.forEach(item=>{
    if(item.collected)return;
    item.phase+=dt;
    item.orb.position.y=1.15+Math.sin(item.phase*2.2)*.22;
    item.halo.rotation.z+=dt*.8;
    if(Math.hypot(target.position.x-item.group.position.x,target.position.z-item.group.position.z)<2.35){
      item.collected=true;item.group.visible=false;missionCollected++;updateMissionHud();
      showGameToast(missionCollected===5?'Mission complete · Explorer badge unlocked':'Campus badge collected · '+missionCollected+'/5');
    }
  });
}
const ambientStudents=[];
const npcRoleOrder=[0,1,2,3,4,5,6,9,7,8,1,4];
const npcRoles=[
  {role:'Student',color:0x3d7db5,dialogue:['Hi! I am heading to my next class.','The campus paths make it easier to get around.','I usually meet friends between lectures.']},
  {role:'Student',color:0xc16d4d,dialogue:['Hey! Have you explored the campus yet?','The open areas are good places to take a break.','See you around campus!']},
  {role:'Student',color:0x6b8e59,dialogue:['I am looking for a quiet place to study.','Try exploring the campus buildings and grounds.','Good luck with your day!']},
  {role:'Student',color:0x8a6ab4,dialogue:['Just taking a walk before class.','Remember to check the campus map if you get lost.','Catch you later!']},
  {role:'Student',color:0xc09a45,dialogue:['It is a good day to explore outside.','I am meeting my classmates nearby.','Have a good one!']},
  {role:'Student',color:0x4c9c91,dialogue:['Welcome to the campus!','You can walk around and discover different areas.','See you later!']},
  {role:'Faculty',color:0x42566f,dialogue:['Good day. Keep exploring and make the most of your time here.','Please be considerate of classes and study areas.','Have a productive day.']},
  {role:'Campus staff',color:0x9b783f,dialogue:['Hello. Please keep the campus walkways clear.','If you need help, look for a campus information point.','Take care.']},
  {role:'Student',color:0x9a6475,dialogue:['I am on my way to meet my friends.','There is always something new to discover around campus.','See you!']},
  {role:'Security',color:0x3e6559,dialogue:['Welcome. Please follow campus access guidance.','Keep to designated walkways while exploring.','Stay safe.']}
];
const npcGeometry={
  body:new THREE.CapsuleGeometry(.27,.62,4,8),
  head:new THREE.SphereGeometry(.2,12,10),
  hair:new THREE.SphereGeometry(.205,12,7,0,Math.PI*2,0,Math.PI*.48),
  leg:new THREE.CylinderGeometry(.09,.11,.68,7),
  arm:new THREE.CylinderGeometry(.075,.09,.56,7),
  badge:new THREE.BoxGeometry(.12,.2,.035)
};
const npcShared={
  trousers:new THREE.MeshStandardMaterial({color:0x303c50,roughness:1}),
  skin:new THREE.MeshStandardMaterial({color:0xc58c6a,roughness:1}),
  hair:new THREE.MeshStandardMaterial({color:0x202126,roughness:1}),
  security:new THREE.MeshStandardMaterial({color:0xd5c79a,roughness:.9}),
  facultyBadge:new THREE.MeshStandardMaterial({color:0xe8e9e5,roughness:.85})
};
const npcPrompt=document.querySelector('#npc-prompt');
const npcPromptText=document.querySelector('#npc-prompt-text');
const npcTalkButton=document.querySelector('#npc-talk');
const npcDialogue=document.querySelector('#npc-dialogue');
const npcDialogueName=document.querySelector('#npc-dialogue-name');
const npcDialogueText=document.querySelector('#npc-dialogue-text');
const npcDialogueNext=document.querySelector('#npc-dialogue-next');
const npcDialogueClose=document.querySelector('#npc-dialogue-close');
const campusClockLabel=document.querySelector('#campus-clock');
let campusClockMinutes=9*60,campusClockCarry=0,campusActivityPeriod='Morning';
function updateCampusClock(dt){
  campusClockCarry+=dt*.2;
  if(campusClockCarry>=1){const minutes=Math.floor(campusClockCarry);campusClockCarry-=minutes;campusClockMinutes=(campusClockMinutes+minutes)%(24*60);}
  const hour=Math.floor(campusClockMinutes/60),minute=campusClockMinutes%60;
  campusActivityPeriod=hour<10?'Arrival':hour<13?'Classes':hour<14?'Break':hour<17?'Afternoon':hour<19?'Dispersal':'Evening';
  if(campusClockLabel)campusClockLabel.textContent=String(hour%12||12).padStart(2,'0')+':'+String(minute).padStart(2,'0')+' '+(hour<12?'AM':'PM')+' · '+campusActivityPeriod;
}
let nearbyNpc=null,activeNpc=null,dialogueLine=0;
function npcRoute(origin,index){
  const routeChoices=pedestrianRoutes.map(route=>{
    let bestIndex=0,bestDistance=Infinity;
    for(let i=0;i<route.length;i++){
      const distance=Math.hypot(route[i].x-origin.x,route[i].z-origin.z);
      if(distance<bestDistance){bestDistance=distance;bestIndex=i;}
    }
    return {route,bestIndex,distance:bestDistance};
  }).filter(item=>item.distance<120&&item.route.length>=3).sort((a,b)=>a.distance-b.distance);
  if(routeChoices.length){
    const best=routeChoices[0],direction=best.bestIndex<=best.route.length-3?1:-1,chosen=[];
    // Follow a meaningful stretch of the mapped path, not only three nearby
    // vertices. Add the reverse leg when close to a short polyline endpoint.
    for(let pass=0;pass<2&&chosen.length<6;pass++){
      const dir=pass===0?direction:-direction;
      const start=pass===0?best.bestIndex:best.bestIndex-dir;
      for(let i=start;i>=0&&i<best.route.length&&chosen.length<6;i+=dir){
        const point=best.route[i],last=chosen[chosen.length-1];
        if(!last||Math.hypot(point.x-last.x,point.z-last.z)>3.5)chosen.push(point);
      }
    }
    if(chosen.length>=3){
      if(index%3===0&&campusBenches.length){
        const bench=campusBenches.map(p=>({point:p,distance:Math.hypot(p.x-origin.x,p.z-origin.z)}))
          .filter(item=>item.distance>8&&item.distance<100&&!collides(item.point.x,item.point.z))
          .sort((a,b)=>a.distance-b.distance)[0];
        if(bench&&chosen.length<7)chosen.push({x:bench.point.x,z:bench.point.z,rest:true});
      }
      return chosen;
    }
  }
  const candidates=pedestrianWaypoints.map(point=>({point,distance:Math.hypot(point.x-origin.x,point.z-origin.z)}))
    .filter(item=>item.distance<150&&!collides(item.point.x,item.point.z)).sort((a,b)=>a.distance-b.distance);
  if(candidates.length>=4){
    const chosen=[];
    for(const item of candidates){
      if(chosen.every(p=>Math.hypot(p.x-item.point.x,p.z-item.point.z)>14))chosen.push(item.point);
      if(chosen.length===6)break;
    }
    if(chosen.length>=4)return chosen;
  }
  const angle=index/12*Math.PI*2,radius=18+(index%4)*6;
  return [0,1,2,3].map(step=>findOpenSpawn({
    x:origin.x+Math.cos(angle+step*1.57)*radius,
    z:origin.z+Math.sin(angle+step*1.57)*radius
  }));
}
function makeStudent(index,origin){
  const config=npcRoles[npcRoleOrder[index%npcRoleOrder.length]],group=new THREE.Group();
  const shirt=new THREE.MeshStandardMaterial({color:config.color,roughness:.9});
  const body=new THREE.Mesh(npcGeometry.body,shirt);body.position.y=1.05;body.castShadow=true;group.add(body);
  const head=new THREE.Mesh(npcGeometry.head,npcShared.skin);head.position.y=1.62;head.castShadow=true;group.add(head);
  const hair=new THREE.Mesh(npcGeometry.hair,npcShared.hair);hair.position.y=1.69;group.add(hair);
  const legL=new THREE.Mesh(npcGeometry.leg,npcShared.trousers),legR=new THREE.Mesh(npcGeometry.leg,npcShared.trousers);
  legL.position.set(-.13,.39,0);legR.position.set(.13,.39,0);group.add(legL,legR);
  const armL=new THREE.Mesh(npcGeometry.arm,shirt),armR=new THREE.Mesh(npcGeometry.arm,shirt);
  armL.position.set(-.34,1.12,0);armR.position.set(.34,1.12,0);group.add(armL,armR);
  if(config.role==='Faculty'||config.role==='Security'){
    const badge=new THREE.Mesh(npcGeometry.badge,config.role==='Security'?npcShared.security:npcShared.facultyBadge);
    badge.position.set(.16,1.2,.22);group.add(badge);
  }
  group.position.set(origin.x,0,origin.z);world.add(group);
  ambientStudents.push({group,body,head,hair,legL,legR,armL,armR,shirt,config,destinations:npcRoute(origin,index),target:0,speed:config.role==='Security'?.82:1.05+(index%3)*.13,phase:index*.8,wait:index*.18,walkPhase:0,socialWith:null,socialTime:0,socialCooldown:5+(index%5)*3,isSitting:false});
}
function startAmbientStudents(origin){
  ambientStudents.forEach(npc=>{world.remove(npc.group);npc.shirt?.dispose();});ambientStudents.length=0;
  nearbyNpc=null;activeNpc=null;if(npcPrompt)npcPrompt.hidden=true;if(npcDialogue)npcDialogue.hidden=true;
  const count=innerWidth<760?8:12;
  for(let i=0;i<count;i++){
    const angle=i/count*Math.PI*2,desired={x:origin.x+Math.cos(angle)*10,z:origin.z+Math.sin(angle)*10};
    const nearestPath=pedestrianWaypoints.map(point=>({point,distance:Math.hypot(point.x-desired.x,point.z-desired.z)})).filter(item=>item.distance<24&&!collides(item.point.x,item.point.z)).sort((x,y)=>x.distance-y.distance)[0];
    let spawn=nearestPath?nearestPath.point:findOpenSpawn(desired);
    if(ambientStudents.some(npc=>Math.hypot(npc.group.position.x-spawn.x,npc.group.position.z-spawn.z)<4))spawn=findOpenSpawn(desired);
    if(Math.hypot(spawn.x-origin.x,spawn.z-origin.z)<3)continue;
    makeStudent(i,spawn);
  }
  if(npcPromptText)npcPromptText.textContent='Move close to a campus character to talk.';
}
function setNpcSitting(npc,sitting){
  npc.isSitting=sitting;
  npc.group.position.y=sitting?.18:0;
  npc.body.position.y=sitting?.82:1.05;
  npc.head.position.y=sitting?1.39:1.62;
  npc.hair.position.y=sitting?1.46:1.69;
  npc.armL.position.y=sitting?.86:1.12;npc.armR.position.y=sitting?.86:1.12;
  npc.legL.position.y=sitting?.34:.39;npc.legR.position.y=sitting?.34:.39;
  npc.legL.rotation.x=sitting?1.12:0;npc.legR.rotation.x=sitting?1.12:0;
  npc.armL.rotation.x=sitting?-.5:0;npc.armR.rotation.x=sitting?-.5:0;
}
function settleNpcPose(npc,dt,keepGesture=false){
  const blend=1-Math.exp(-dt*10),legTarget=npc.isSitting?1.12:0,armTarget=npc.isSitting?-.5:0;
  npc.legL.rotation.x+=(legTarget-npc.legL.rotation.x)*blend;
  npc.legR.rotation.x+=(legTarget-npc.legR.rotation.x)*blend;
  npc.armL.rotation.x+=(armTarget-npc.armL.rotation.x)*blend;
  npc.armR.rotation.x+=(armTarget-npc.armR.rotation.x)*blend;
  if(!keepGesture){
    npc.armL.rotation.z+=(0-npc.armL.rotation.z)*blend;
    npc.armR.rotation.z+=(0-npc.armR.rotation.z)*blend;
  }
}
function updateAmbientStudents(dt){
  const crowdRadius=2.45,playerTarget=vehicleMode?car:player;
  for(const npc of ambientStudents){
    if(npc===activeNpc){settleNpcPose(npc,dt);npc.group.lookAt(player.position.x,0,player.position.z);continue;}
    if(npc.socialTime>0){
      settleNpcPose(npc,dt,true);
      npc.socialTime-=dt;
      if(npc.socialWith){
        npc.group.lookAt(npc.socialWith.group.position.x,0,npc.socialWith.group.position.z);
        npc.armL.rotation.z=Math.sin(performance.now()*.006)*.42-.35;
        npc.armR.rotation.z=-Math.sin(performance.now()*.006)*.35+.25;
      }
      if(npc.socialTime<=0){
        const partner=npc.socialWith;npc.socialWith=null;npc.armL.rotation.z=0;npc.armR.rotation.z=0;
        if(partner&&partner.socialWith===npc){
          partner.socialWith=null;partner.socialTime=0;partner.socialCooldown=15;
          partner.armL.rotation.z=0;partner.armR.rotation.z=0;
        }
        npc.socialCooldown=15;
      }
      continue;
    }
    npc.socialCooldown=Math.max(0,npc.socialCooldown-dt);
    if(npc.wait>0){settleNpcPose(npc,dt);npc.wait-=dt;if(npc.wait<=0&&npc.isSitting)setNpcSitting(npc,false);continue;}
    if(npc.socialCooldown===0&&!npc.socialWith){
      const partner=ambientStudents.find(other=>other!==npc&&other!==activeNpc&&!other.socialWith&&other.socialTime<=0&&
        Math.hypot(other.group.position.x-npc.group.position.x,other.group.position.z-npc.group.position.z)<3.8);
      if(partner){
        npc.socialWith=partner;partner.socialWith=npc;
        npc.socialTime=partner.socialTime=3.2+Math.random()*2.2;npc.wait=partner.wait=0;continue;
      }
    }
    const destination=npc.destinations[npc.target],dx=destination.x-npc.group.position.x,dz=destination.z-npc.group.position.z,distance=Math.hypot(dx,dz);
    if(distance<1.1){
      if(destination.rest){setNpcSitting(npc,true);npc.wait=5+(npc.target%4)*2;}
      else npc.wait=.8+(npc.target%3)*.55;
      npc.target=(npc.target+1)%npc.destinations.length;continue;
    }
    const activityFactor=campusActivityPeriod==='Break'?1.08:campusActivityPeriod==='Classes'?.82:campusActivityPeriod==='Dispersal'?1.12:1;
    let steerX=dx/(distance||1),steerZ=dz/(distance||1),separationX=0,separationZ=0;
    for(const other of ambientStudents){
      if(other===npc)continue;
      const ox=npc.group.position.x-other.group.position.x,oz=npc.group.position.z-other.group.position.z,near=Math.hypot(ox,oz);
      if(near>0.001&&near<crowdRadius){
        const weight=(crowdRadius-near)/crowdRadius;
        separationX+=ox/near*weight;separationZ+=oz/near*weight;
      }
    }
    // Characters yield a little space around the player/vehicle while keeping
    // the dialogue interaction radius usable.
    const px=npc.group.position.x-playerTarget.position.x,pz=npc.group.position.z-playerTarget.position.z,playerDistance=Math.hypot(px,pz);
    if(playerDistance>0.001&&playerDistance<2.1){
      const weight=(2.1-playerDistance)/2.1;
      separationX+=px/playerDistance*weight*1.25;separationZ+=pz/playerDistance*weight*1.25;
    }
    const separationLength=Math.hypot(separationX,separationZ);
    if(separationLength>0){
      steerX+=separationX/separationLength*.9;steerZ+=separationZ/separationLength*.9;
    }
    const steerLength=Math.hypot(steerX,steerZ)||1;
    steerX/=steerLength;steerZ/=steerLength;
    const step=Math.min(distance,npc.speed*activityFactor*dt),nx=npc.group.position.x+steerX*step,nz=npc.group.position.z+steerZ*step;
    if(insidePlayableArea(nx,nz)&&!collides(nx,nz)){
      npc.group.position.x=nx;npc.group.position.z=nz;
      const desiredYaw=Math.atan2(steerX,-steerZ),yawDelta=Math.atan2(Math.sin(desiredYaw-npc.group.rotation.y),Math.cos(desiredYaw-npc.group.rotation.y));
      npc.group.rotation.y+=Math.max(-dt*3.8,Math.min(dt*3.8,yawDelta));
      npc.phase+=dt*5;npc.legL.rotation.x=Math.sin(npc.phase)*.42;npc.legR.rotation.x=-Math.sin(npc.phase)*.42;
      npc.armL.rotation.x=-Math.sin(npc.phase)*.24;npc.armR.rotation.x=Math.sin(npc.phase)*.24;
    }else if(collides(nx,nz)||!insidePlayableArea(nx,nz)){
      // A blocked waypoint should not pin an NPC forever. Try the next route
      // point after a short pause, including when a route reaches the boundary.
      npc.target=(npc.target+1)%npc.destinations.length;npc.wait=.45;
    }else{
      npc.wait=.12;
    }
  }
}
function updateNpcProximity(){
  if(activeView!=='3d'){if(npcPrompt)npcPrompt.hidden=true;return;}
  if(activeNpc)return;
  const target=vehicleMode?car:player;let nearest=null,best=5.2;
  for(const npc of ambientStudents){
    const distance=Math.hypot(npc.group.position.x-target.position.x,npc.group.position.z-target.position.z);
    if(distance<best){best=distance;nearest=npc;}
  }
  nearbyNpc=nearest;
  if(npcPrompt){npcPrompt.hidden=!nearest;if(nearest&&npcPromptText)npcPromptText.textContent='Talk to '+nearest.config.role+' · press E';}
}
function openNpcDialogue(){
  if(!nearbyNpc||activeNpc)return;
  activeNpc=nearbyNpc;dialogueLine=0;
  activeNpc.wait=9999;
  if(npcDialogueName)npcDialogueName.textContent=activeNpc.config.role;
  if(npcDialogueText)npcDialogueText.textContent=activeNpc.config.dialogue[dialogueLine];
  if(npcDialogueNext)npcDialogueNext.textContent='Next';
  if(npcDialogue)npcDialogue.hidden=false;
  if(npcPrompt)npcPrompt.hidden=true;
  showGameToast('Talking to '+activeNpc.config.role);
}
function nextNpcDialogue(){
  if(!activeNpc)return;
  dialogueLine++;
  if(dialogueLine>=activeNpc.config.dialogue.length){closeNpcDialogue();return;}
  if(npcDialogueText)npcDialogueText.textContent=activeNpc.config.dialogue[dialogueLine];
  if(npcDialogueNext)npcDialogueNext.textContent=dialogueLine===activeNpc.config.dialogue.length-1?'Finish':'Next';
}
function closeNpcDialogue(){
  if(activeNpc){activeNpc.wait=.8;activeNpc=null;}
  if(npcDialogue)npcDialogue.hidden=true;
  updateNpcProximity();
}
npcTalkButton?.addEventListener('click',openNpcDialogue);
npcDialogueNext?.addEventListener('click',nextNpcDialogue);
npcDialogueClose?.addEventListener('click',closeNpcDialogue);
const raycaster = new THREE.Raycaster();
const pointerNdc = new THREE.Vector2();
function selectBuilding(event){
  const rect=canvas.getBoundingClientRect();
  pointerNdc.x=((event.clientX-rect.left)/rect.width)*2-1;
  pointerNdc.y=-((event.clientY-rect.top)/rect.height)*2+1;
  raycaster.setFromCamera(pointerNdc,camera);
  const hit=raycaster.intersectObjects([...buildingMeshes,...buildingClickTargets,...campusPOIObjects],true)[0];
  if(hit){
    let poiRoot=hit.object;
    while(poiRoot&&poiRoot!==world&&!poiRoot.userData?.poi)poiRoot=poiRoot.parent;
    if(poiRoot?.userData?.poi){
      const poi=poiRoot.userData.poi,kind=poi.kind==='bench'?'Campus bench':poi.kind==='street_lamp'?'Street light':poi.kind==='bus_stop'?'Bus stop':poi.kind==='shop'?'Campus shop':poi.kind.replaceAll('_',' ');
      placeName.textContent=poi.label||kind.replace(/\b\w/g,c=>c.toUpperCase());
      selectedInfo.textContent='Mapped OpenStreetMap campus feature · '+kind+' · '+(poi.source==='way centroid'?'derived centre of mapped area.':'exact mapped node.');
      buildingPhotoWrap.hidden=true;return;
    }
    if(!buildingMeshes.includes(hit.object)&&!buildingClickTargets.includes(hit.object))return;
    selectedMesh=hit.object;
    const info=selectedMesh.userData;
    placeName.textContent=info.name;
    selectedInfo.textContent=`OSM footprint · ${Math.round(info.area)} m² · ${info.height.toFixed(1)} m ${info.heightIsEstimated?'estimated':'mapped'} height`;
    if(info.name==='Unnamed mapped building')selectedInfo.textContent=`Mapped OpenStreetMap footprint · public building name unavailable · ${info.heightIsEstimated?'height estimated':'height from map tags'}.`;
    const name=String(info.name||'').toLowerCase();
    const references=[
      {match:['admin block','administration'],label:'Admin Block',src:'https://www.gla.ac.in/public/frontend/mathura/images/admin-blok.webp'},
      {match:['pharmaceutical','pharmacy'],label:'Institute of Pharmaceutical Research',src:'https://www.gla.ac.in/public/frontend/mathura/images/pharmaceutical-research-img.webp'},
      {match:['computer engineering','computer application'],label:'Department of Computer Engineering & Application',src:'https://www.gla.ac.in/public/frontend/mathura/images/computer-engineering-application.webp'},
      {match:['electronics','electrical engineering'],label:'Department of Electronics & Communications and Electrical Engineering',src:'https://www.gla.ac.in/public/frontend/mathura/images/electronic-com.webp'},
      {match:['business management','management'],label:'Institute of Business Management',src:'https://www.gla.ac.in/public/frontend/mathura/images/business-manage.webp'},
      {match:['civil engineering'],label:'Department of Civil Engineering',src:'https://www.gla.ac.in/public/frontend/mathura/images/civil-eng.webp'},
      {match:['mechanical engineering'],label:'Department of Mechanical Engineering',src:'https://www.gla.ac.in/public/frontend/mathura/images/mechanical-eng.webp'},
      {match:['girls hostel','girl hostel'],label:'Girls Hostel',src:'https://www.gla.ac.in/public/frontend/mathura/images/girls-hostel_img.webp'},
      {match:['boys hostel','boy hostel'],label:'Boys Hostel',src:'https://www.gla.ac.in/public/frontend/mathura/images/boys-hostel_img.webp'},
      {match:['sports facility','sports facilities','sports complex'],label:'Sports Facilities',src:'https://www.gla.ac.in/public/frontend/mathura/images/sports-faci.webp'},
      {match:['polytechnic'],label:'University Polytechnic',src:'https://www.gla.ac.in/public/frontend/mathura/images/uni-politec.webp'},
      {match:['applied science','humanities'],label:'Institute of Applied Science and Humanities',src:'https://www.gla.ac.in/public/frontend/mathura/images/applied-science.webp'}
    ];
    const reference=references.find(item=>item.match.some(term=>name.includes(term)));
    if(reference){
      buildingPhoto.src=reference.src;buildingPhoto.alt=reference.label+' — official GLA University reference';
      buildingPhotoCaption.textContent=reference.label+' · official GLA virtual-tour image';
      buildingPhotoWrap.hidden=false;
    }else{buildingPhotoWrap.hidden=true;buildingPhoto.removeAttribute('src');}
  }
}
function insidePlayableArea(x,z){
  if(practiceWorld)return Math.abs(x)<=104&&Math.abs(z)<=104;
  if(campusBoundaryPolygons.length)return campusBoundaryPolygons.some(poly=>pointInPolygon({x,z},poly));
  const west=localPoint(CENTER.lat,BOUNDS.west).x,east=localPoint(CENTER.lat,BOUNDS.east).x;
  const north=localPoint(BOUNDS.north,CENTER.lon).z,south=localPoint(BOUNDS.south,CENTER.lon).z;
  return x>=Math.min(west,east)+8&&x<=Math.max(west,east)-8&&z>=Math.min(north,south)+8&&z<=Math.max(north,south)-8;
}
function collides(x,z,radius=.72){
  const p={x,z},nearby=new Set();
  const minX=Math.floor((x-radius)/COLLISION_CELL_SIZE),maxX=Math.floor((x+radius)/COLLISION_CELL_SIZE);
  const minZ=Math.floor((z-radius)/COLLISION_CELL_SIZE),maxZ=Math.floor((z+radius)/COLLISION_CELL_SIZE);
  for(let gx=minX;gx<=maxX;gx++)for(let gz=minZ;gz<=maxZ;gz++)for(const poly of collisionGrid.get(gx+':'+gz)||[])nearby.add(poly);
  for(const poly of nearby){
    if(pointInPolygon(p,poly))return true;
    for(let i=0;i<poly.length;i++){
      const a=poly[i],b=poly[(i+1)%poly.length],dx=b.x-a.x,dz=b.z-a.z,len2=dx*dx+dz*dz||1;
      const t=Math.max(0,Math.min(1,((x-a.x)*dx+(z-a.z)*dz)/len2));
      if(Math.hypot(x-(a.x+t*dx),z-(a.z+t*dz))<radius)return true;
    }
  }
  return false;
}
function toggleVehicle(){
  if(!vehicleMode){
    car.position.copy(player.position);car.rotation.y=player.rotation.y;vehicleMode=true;
  }else{
    player.position.copy(car.position);player.rotation.y=car.rotation.y;vehicleMode=false;
  }
  player.visible=!vehicleMode;car.visible=vehicleMode;
  modeLabel.textContent=vehicleMode?'VEHICLE':'ON FOOT';
  selectedInfo.textContent=vehicleMode?'Vehicle mode · press V or tap Vehicle to return on foot.':'On foot · use WASD or the touch pad to explore.';
  buildingPhotoWrap.hidden=true;
}
function updateMovement(dt){
  if(activeNpc)return;
  const forward=keys.has('w')||keys.has('arrowup')||touch.has('forward');
  const back=keys.has('s')||keys.has('arrowdown')||touch.has('back');
  const left=keys.has('a')||keys.has('arrowleft')||touch.has('left');
  const right=keys.has('d')||keys.has('arrowright')||touch.has('right');
  let dx=0,dz=0;
  const sprint=!vehicleMode&&(keys.has('shift')||touch.has('sprint'));
  const speed=(vehicleMode?12:(sprint?8.2:5.3))*dt;
  const fwd=new THREE.Vector3(Math.sin(yaw),0,-Math.cos(yaw));
  const side=new THREE.Vector3(Math.cos(yaw),0,Math.sin(yaw));
  if(forward){dx+=fwd.x;dz+=fwd.z}if(back){dx-=fwd.x;dz-=fwd.z}
  if(left){dx-=side.x;dz-=side.z}if(right){dx+=side.x;dz+=side.z}
  const len=Math.hypot(dx,dz);
  if(len>0){
    dx=dx/len*speed;dz=dz/len*speed;
    const target=vehicleMode?car:player;
    const radius=vehicleMode?1.45:.58;
    const clearance=vehicleMode?1.8:.82;
    // Resolve each axis independently so the player can slide along walls
    // instead of becoming fully stuck when only one component is blocked.
    const canOccupy=(x,z)=>insidePlayableArea(x,z)&&!collides(x,z,radius)&&
      !ambientStudents.some(npc=>Math.hypot(npc.group.position.x-x,npc.group.position.z-z)<clearance);
    const nextX=target.position.x+dx;
    if(canOccupy(nextX,target.position.z))target.position.x=nextX;
    const nextZ=target.position.z+dz;
    if(canOccupy(target.position.x,nextZ))target.position.z=nextZ;
    target.rotation.y=yaw;
    if(vehicleMode)carWheels.forEach(w=>w.rotation.x-=dt*8);
  }
  if(!vehicleMode){
    if(len>0){walkPhase+=dt*10;leftLeg.rotation.x=Math.sin(walkPhase)*.48;rightLeg.rotation.x=-Math.sin(walkPhase)*.48;leftArm.rotation.x=-Math.sin(walkPhase)*.38;rightArm.rotation.x=Math.sin(walkPhase)*.38;torso.position.y=1.12+Math.abs(Math.sin(walkPhase*2))*.035;}
    else{leftLeg.rotation.x*=.78;rightLeg.rotation.x*=.78;leftArm.rotation.x*=.78;rightArm.rotation.x*=.78;torso.position.y=1.12;}
  }
}
function updateCamera(dt){
  const target=vehicleMode?car:player;
  const focus=new THREE.Vector3(target.position.x,vehicleMode?1.2:1.3,target.position.z);
  const distance=zoom;
  const horizontal=Math.cos(pitch)*distance;
  const desired=new THREE.Vector3(focus.x-Math.sin(yaw)*horizontal,focus.y+Math.sin(pitch)*distance+1.4,focus.z+Math.cos(yaw)*horizontal);
  // Sample the chase-camera boom against mapped footprints; avoid an expensive
  // per-frame raycast across every building mesh.
  const safeCamera=desired.clone(),dx=desired.x-focus.x,dz=desired.z-focus.z;
  let lastSafe=0,blocked=false;
  for(let step=1;step<=12;step++){
    const t=step/12,x=focus.x+dx*t,z=focus.z+dz*t;
    if(!insidePlayableArea(x,z)||collides(x,z,.32)){blocked=true;break;}
    lastSafe=t;
  }
  if(blocked){
    const safeDistance=Math.max(.6,distance*Math.max(0,lastSafe-.07));
    safeCamera.set(focus.x-Math.sin(yaw)*Math.cos(pitch)*safeDistance,
      focus.y+Math.sin(pitch)*safeDistance+1.4,
      focus.z+Math.cos(yaw)*Math.cos(pitch)*safeDistance);
    if(!insidePlayableArea(safeCamera.x,safeCamera.z)||collides(safeCamera.x,safeCamera.z,.28))safeCamera.copy(focus);
  }
  camera.position.lerp(safeCamera,1-Math.pow(.001,dt));
  if(!insidePlayableArea(camera.position.x,camera.position.z)||collides(camera.position.x,camera.position.z,.28))camera.position.copy(safeCamera);
  camera.lookAt(focus);
}
let lastTime=performance.now();
let qualityWindowStart=lastTime,qualityFrameCount=0,qualityLevel=0,statsWindowStart=lastTime,statsFrameCount=0;
function updateRenderQuality(now){
  qualityFrameCount++;
  const elapsed=now-qualityWindowStart;
  if(elapsed<2200)return;
  const fps=qualityFrameCount*1000/elapsed;qualityFrameCount=0;qualityWindowStart=now;
  const lowPower=innerWidth<760||(navigator.hardwareConcurrency&&navigator.hardwareConcurrency<=4)||(navigator.deviceMemory&&navigator.deviceMemory<=4);
  const nextLevel=fps<27?2:fps<38?1:fps>53?0:qualityLevel;
  if(nextLevel===qualityLevel)return;
  qualityLevel=nextLevel;
  const base=Math.min(devicePixelRatio||1,lowPower?1.05:1.5),scale=qualityLevel===2?.72:qualityLevel===1?.86:1;
  renderer.setPixelRatio(Math.max(.65,base*scale));renderer.shadowMap.enabled=!lowPower&&qualityLevel===0;renderer.setSize(innerWidth,innerHeight,false);
}
function animate(now){
  requestAnimationFrame(animate);
  const dt=Math.min((now-lastTime)/1000,.05);lastTime=now;
  // The map preview is a separate 2D experience. Do not spend CPU/GPU time
  // simulating NPCs or rendering a hidden WebGL canvas while it is active.
  if(activeView!=='3d'){
    qualityWindowStart=now;
    qualityFrameCount=0;
    return;
  }
  statsFrameCount++;
  updateRenderQuality(now);
  if(worldReady){updateCampusClock(dt);updateMovement(dt);updateMission(dt,now);updateAmbientStudents(dt);updateCampusTraffic(dt);updateNpcProximity();updateCamera(dt);}
  updateLocalShadowFocus();
  renderer.render(scene,camera);
  // Lightweight diagnostics are exposed for real-device profiling without
  // adding a permanent HUD or extra render pass.
  if(worldReady&&now-statsWindowStart>=2000){
    const statsElapsed=now-statsWindowStart;
    window.__gla3dStats={
      fps:Math.round(statsFrameCount*1000/Math.max(1,statsElapsed)),
      qualityLevel,
      drawCalls:renderer.info.render.calls,
      triangles:renderer.info.render.triangles,
      geometries:renderer.info.memory.geometries,
      textures:renderer.info.memory.textures,
      staticObjectsFrozen:staticCampusObjectsFrozen,
      shadows:renderer.shadowMap.enabled
    };
    statsFrameCount=0;statsWindowStart=now;
  }
}
requestAnimationFrame(animate);

window.addEventListener('keydown',e=>{
  const key=e.key.toLowerCase();
  if(['arrowup','arrowdown','arrowleft','arrowright',' '].includes(key))e.preventDefault();
  keys.add(key);
  if(key==='v'&&!e.repeat)toggleVehicle();
  if(key==='e'&&!e.repeat){if(activeNpc)nextNpcDialogue();else openNpcDialogue();}
  if(key==='escape'&&activeNpc)closeNpcDialogue();
});
window.addEventListener('keyup',e=>keys.delete(e.key.toLowerCase()));
window.addEventListener('blur',()=>{keys.clear();touch.clear();});
document.addEventListener('visibilitychange',()=>{if(document.hidden){keys.clear();touch.clear();isDragging=false;}lastTime=performance.now();qualityWindowStart=lastTime;qualityFrameCount=0;});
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
mapToggle?.addEventListener('click', () => setWorldView(activeView === '3d' ? 'map' : '3d'));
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
  const lowPower=innerWidth<760||(navigator.hardwareConcurrency&&navigator.hardwareConcurrency<=4)||(navigator.deviceMemory&&navigator.deviceMemory<=4);const base=Math.min(devicePixelRatio||1,lowPower?1.05:1.5),scale=qualityLevel===2?.72:qualityLevel===1?.86:1;renderer.setPixelRatio(Math.max(.65,base*scale));renderer.shadowMap.enabled=!lowPower&&qualityLevel===0;renderer.setSize(innerWidth,innerHeight);
});

function findOpenSpawn(origin){
  if(insidePlayableArea(origin.x,origin.z)&&!collides(origin.x,origin.z))return origin;
  for(let radius=5;radius<=140;radius+=5){
    const samples=Math.max(12,Math.ceil(radius*1.2));
    for(let i=0;i<samples;i++){
      const angle=i/samples*Math.PI*2;
      const candidate={x:origin.x+Math.cos(angle)*radius,z:origin.z+Math.sin(angle)*radius};
      if(insidePlayableArea(candidate.x,candidate.z)&&!collides(candidate.x,candidate.z))return candidate;
    }
  }
  return origin;
}
let practiceWorld=null;
function addPlayablePracticeWorld(){
  if(practiceWorld)return;
  practiceWorld=new THREE.Group();
  const grass=new THREE.Mesh(new THREE.PlaneGeometry(220,220),new THREE.MeshStandardMaterial({color:'#73966a',roughness:1}));
  grass.rotation.x=-Math.PI/2;grass.position.y=.01;practiceWorld.add(grass);
  const roadMat=new THREE.MeshStandardMaterial({color:'#4d5559',roughness:1}),pathMat=new THREE.MeshStandardMaterial({color:'#c8bfae',roughness:1});
  const road=new THREE.Mesh(new THREE.PlaneGeometry(18,150),roadMat);road.rotation.x=-Math.PI/2;road.position.set(0,.025,0);practiceWorld.add(road);
  const cross=new THREE.Mesh(new THREE.PlaneGeometry(150,18),roadMat);cross.rotation.x=-Math.PI/2;cross.position.set(0,.026,0);practiceWorld.add(cross);
  const plaza=new THREE.Mesh(new THREE.CircleGeometry(19,48),pathMat);plaza.rotation.x=-Math.PI/2;plaza.position.y=.04;practiceWorld.add(plaza);
  const ring=new THREE.Mesh(new THREE.RingGeometry(20,20.8,64),new THREE.MeshBasicMaterial({color:'#f0dfad',side:THREE.DoubleSide}));ring.rotation.x=-Math.PI/2;ring.position.y=.06;practiceWorld.add(ring);
  const markerMat=new THREE.MeshStandardMaterial({color:'#f2c35c',emissive:'#68430b',emissiveIntensity:.25});
  for(const [x,z] of [[0,-42],[42,0],[0,42],[-42,0]]){const marker=new THREE.Mesh(new THREE.CylinderGeometry(1.3,1.3,2.4,12),markerMat);marker.position.set(x,1.2,z);practiceWorld.add(marker);}
  world.add(practiceWorld);player.position.set(0,0,0);car.position.copy(player.position);startCampusMission(player.position);startAmbientStudents(player.position);worldReady=true;window.__gla3dReady=true;setWorldView('3d');
}
async function start(){
  try{
    statusEl.textContent='Requesting real mapped building footprints…';
    const elements=await fetchCampusData();
    if(practiceWorld){world.remove(practiceWorld);disposeObject3D(practiceWorld);practiceWorld=null;}
    const count=addCampus(elements);
    if(!count)throw new Error('The public map response did not contain usable building outlines in the campus area.');
    const start=findOpenSpawn(localPoint(27.605689,77.593325));
    player.position.set(start.x,0,start.z);
    car.position.copy(player.position);
    startCampusMission(start);
    startAmbientStudents(start);
    worldReady=true;
    window.__gla3dReady = true;
    setWorldView('3d');
    loadDot.classList.add('ready');
    statusEl.textContent='Mapped campus loaded · real footprints with enhanced exterior detail';
    selectedInfo.textContent='WASD to move · drag to look · click a building to inspect its mapped footprint.';
    loading.hidden=true;
  }catch(error){
    console.error(error);
    statusEl.textContent='Campus map service unavailable · playable practice world';
    loadDot.style.background='#f2bd55';
    errorToast.hidden=false;
    errorToast.textContent='Live OpenStreetMap is temporarily unavailable ('+(error?.message||'network error')+'). You can still play in Practice World. This is not the mapped GLA campus; no building locations are invented. Retry to load verified campus data.';
    if(!errorToast.querySelector('button')){const retry=document.createElement('button');retry.textContent='Retry real campus map';retry.className='glass-btn';retry.style.marginTop='12px';retry.addEventListener('click',()=>{errorToast.hidden=true;loading.hidden=false;statusEl.textContent='Retrying verified campus data…';start();});errorToast.append(document.createElement('br'),retry);}
    addPlayablePracticeWorld();
    placeName.textContent='Practice World';
    countEl.textContent='0';
    const worldDetails=document.querySelector('#world-details');if(worldDetails)worldDetails.textContent='Practice arena · map-independent, not a mapped campus';
    selectedInfo.textContent='Practice World · WASD / touch controls to move · drag to look · V to drive. Verified GLA building footprints will load when the map service responds.';
    loading.hidden=true;
  }
}
start();