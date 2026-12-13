// Atlas de Anatomía Humana — código fuente del visor (módulo ES).
// Se empaqueta en app.js con:  npm install && npm run build
// Datos: window.ANAT_DATA (data/anatomia.js) y window.ANAT_MODELS (models/*.js).
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { computeBoundsTree, disposeBoundsTree, acceleratedRaycast } from 'three-mesh-bvh';
import { LANGS, LANG_NAMES, STR, detectLang } from './i18n.js';

THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const norm = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();

// ---------------------------------------------------------------- idioma
// Español: texto base en data/anatomia.js. Otros idiomas: capa de traducción en data/anatomia.<código>.js
// (window.ANAT_I18N[código] = {systems:{k:{n,d}}, concepts:[[nombre, grupo, descripción, hechos], …]}, mismo orden que concepts).
let lang = detectLang();
const t = (k, ...a) => { const v = STR[lang][k] ?? STR.es[k]; return typeof v === 'function' ? v(...a) : v; };
const SIDE = {get D(){ return t('sideD'); }, get I(){ return t('sideI'); }, '':''};
const SIDE_SHORT = {get D(){ return t('sideDs'); }, get I(){ return t('sideIs'); }, '':''};
function loadOverlay(l){
  if (l === 'es' || (window.ANAT_I18N || {})[l]) return Promise.resolve();
  return new Promise((ok, fail) => { const sc = document.createElement('script'); sc.src = `data/anatomia.${l}.js`; sc.onload = ok; sc.onerror = fail; document.head.appendChild(sc); });
}

// ---------------------------------------------------------------- escena
const stage = $('#stage');
// Detección temprana del renderizador. Si el navegador dibuja por software
// (Chrome sin aceleración gráfica → WARP/SwiftShader, llvmpipe…) el modelo
// completo no puede ir fluido: se avisa y se recorta el coste de dibujado.
const GPU_INFO = (() => {
  const info = { name: '', software: false };
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    if (!gl) return info;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    info.name = String((ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) || '');
    const lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext();
  } catch {}
  info.software = /swiftshader|llvmpipe|softpipe|software|warp|basic render driver/i.test(info.name);
  return info;
})();
const SOFTWARE_GL = GPU_INFO.software;
// Presupuesto de píxeles: evita renderizar a 4K nativo cuando no hace falta.
// En pantallas grandes se reduce la resolución interna manteniendo la nitidez suficiente.
const MAX_RENDER_PIXELS = SOFTWARE_GL ? 1.8e6 : 3.5e6;
function basePixelRatio(){
  const area = Math.max(1, innerWidth * innerHeight);
  const byArea = Math.sqrt(MAX_RENDER_PIXELS / area);
  return Math.min(devicePixelRatio || 1, SOFTWARE_GL ? 1 : 1.25, Math.max(SOFTWARE_GL ? 0.5 : 0.6, byArea));
}
let renderScale = basePixelRatio();
const renderer = new THREE.WebGLRenderer({antialias: !SOFTWARE_GL, alpha:true, powerPreference:'high-performance'});
renderer.setPixelRatio(renderScale);
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.localClippingEnabled = true;
stage.appendChild(renderer.domElement);
renderer.domElement.addEventListener('webglcontextlost', e => { e.preventDefault(); }, false);
renderer.domElement.addEventListener('webglcontextrestored', () => { requestRender(); }, false);
const scene = new THREE.Scene();
const pmrem = new THREE.PMREMGenerator(renderer);
const envScene = new RoomEnvironment();
scene.environment = pmrem.fromScene(envScene, 0.04).texture;
envScene.dispose();
pmrem.dispose();
scene.environmentIntensity = 0.55;
const camera = new THREE.PerspectiveCamera(32, innerWidth/innerHeight, 0.01, 50);
const key = new THREE.DirectionalLight(0xfff4e6, 1.6); key.position.set(1.5, 3, 2.5); scene.add(key);
const rim = new THREE.DirectionalLight(0x9fd0ff, 1.1); rim.position.set(-2, 1.5, -2.5); scene.add(rim);
scene.add(new THREE.HemisphereLight(0xdfe9f2, 0x1a1410, 0.35));

let needsRender = true;
const requestRender = () => { needsRender = true; };

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true; controls.dampingFactor = 0.14;
controls.minDistance = 0.12; controls.maxDistance = 7;
controls.zoomToCursor = true;
controls.addEventListener('change', requestRender);

const root = new THREE.Group();
root.position.set(-0.0006, 0.0135, -0.0965);   // pies en y=0, cuerpo centrado
root.matrixAutoUpdate = false;
root.updateMatrix();
scene.add(root);

// ---------------------------------------------------------------- estado
let DATA, SYS = {}, CONC, PARTS = {};  // PARTS[id] = {p, mesh, worldMatrix, worldBox, range, sys}
let BASE_SYS, BASE_CONC;
const sysMats = new Map();     // sistema -> material compartido (una draw call por sistema)
const sysBatches = new Map();  // sistema -> lote de geometría fusionada
const pickMat = new THREE.MeshBasicMaterial({ side: THREE.FrontSide }); // solo para raycast
const sysState = {};   // k -> {on, op}
const hiddenGroups = new Set();
const hiddenParts = new Set();
let isolated = null;   // Set de ids o null
let selected = null, anchorLocal = null, focusMode = false;
let labelLeft = null;   // lado de la etiqueta; con margen para que no parpadee si el punto queda en el centro

// corte anatómico (planos de recorte globales)
const clipPlane = new THREE.Plane(new THREE.Vector3(-1,0,0), 0.6);
const clipPlanes = [clipPlane];
const sectionState = {on:false, axis:'sagital', pos:50};
let bodyBox = null;     // se calcula al terminar de cargar
const BODY_FALLBACK = {min:{x:-0.36, y:0.02, z:-0.22}, max:{x:0.36, y:1.7, z:0.24}};

// etiquetas sobre el modelo
let labelsOn = false, labelsAt = 0, labelsKey = '';
let activePanel = 'systems';

// práctica
const quiz = {on:false, target:null, hits:0, misses:0, streak:0, best:0, timer:0};

let labW = 140, labH = 44;
function syncLabelSize(){
  const lab = $('#label');
  labW = lab.offsetWidth || 140;
  labH = lab.offsetHeight || 44;
}

function glassify(mat){
  mat.userData.glass = {value: 0};
  mat.customProgramCacheKey = () => 'anat-std-glass';
  mat.onBeforeCompile = sh => {
    sh.uniforms.uGlass = mat.userData.glass;
    sh.fragmentShader = 'uniform float uGlass;\n' + sh.fragmentShader.replace('#include <opaque_fragment>',
      `#include <opaque_fragment>
       if (uGlass > 0.001) {
         float fres = pow(1.0 - abs(dot(normalize(normal), normalize(vViewPosition))), 2.2);
         gl_FragColor.a = mix(gl_FragColor.a, clamp(gl_FragColor.a * 0.55 + fres * 0.75 * sqrt(gl_FragColor.a), 0.0, 1.0), uGlass);
         gl_FragColor.rgb += uGlass * fres * 0.18 * vec3(0.75, 0.88, 1.0);
       }`);
  };
}
function systemMaterialFor(sysk){
  if (sysMats.has(sysk)) return sysMats.get(sysk);
  const rough = {esq:.58, teg:.52, mus:.44, car:.28, dig:.32, ner:.48, res:.38}[sysk] ?? .38;
  const glossy = ['car','dig','uri','res','lin','end','rep'].includes(sysk);
  const m = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: rough,
    metalness: glossy ? 0.06 : 0.02,
    envMapIntensity: glossy ? 0.95 : 0.65,
    side: THREE.FrontSide,
    clippingPlanes: sectionState.on ? clipPlanes : null,
  });
  m.userData.sys = sysk; glassify(m);
  sysMats.set(sysk, m); return m;
}
const hlMat = new THREE.MeshStandardMaterial({
  color:0xffc45c, emissive:0xff9b2f, emissiveIntensity:.35, roughness:.32, metalness:0.05,
  polygonOffset:true, polygonOffsetFactor:-1, polygonOffsetUnits:-1,
  clippingPlanes: sectionState.on ? clipPlanes : null,
});
const hlMesh = new THREE.Mesh(new THREE.BufferGeometry(), hlMat);
hlMesh.matrixAutoUpdate = false; hlMesh.frustumCulled = false; hlMesh.visible = false; scene.add(hlMesh);
// silueta visible a través de otras estructuras
const ghostMat = new THREE.MeshBasicMaterial({color:0xffc45c, transparent:true, opacity:.22, depthTest:false, depthWrite:false, clippingPlanes: sectionState.on ? clipPlanes : null});
const ghost = new THREE.Mesh(new THREE.BufferGeometry(), ghostMat);
ghost.matrixAutoUpdate = false; ghost.frustumCulled = false; ghost.renderOrder = 999; ghost.visible = false; scene.add(ghost);

function applyOpacity(){
  for (const [sys, m] of sysMats){
    let op = sysState[sys].op;
    if (focusMode && selected) op *= 0.12;
    m.opacity = op; const tr = op < 0.999;
    if (m.transparent !== tr){ m.transparent = tr; m.needsUpdate = true; }
    m.depthWrite = !tr; m.userData.glass.value = tr ? 1 : 0;
  }
  requestRender();
}
function isVisible(id){
  const P = PARTS[id]; const c = CONC[P.p.c];
  if (isolated) return isolated.has(id);
  return sysState[c.s].on && !hiddenGroups.has(c.s + '|' + c.gk) && !hiddenParts.has(id);
}
// Mantiene una única draw call por sistema ocultando triángulos mediante el índice.
// Si no hay nada oculto se usa el índice completo (sin copias); si lo hay se compacta.
function rebuildSystemIndices(){
  for (const entry of sysBatches.values()){
    let any = false, all = true;
    for (const P of entry.parts){
      if (P.mesh.visible) any = true; else all = false;
    }
    entry.mesh.visible = any;
    if (!any) continue;
    const geom = entry.mesh.geometry;
    if (all){
      if (geom.index !== entry.baseAttr) geom.setIndex(entry.baseAttr);
      geom.setDrawRange(0, entry.baseCount);
      continue;
    }
    let off = 0;
    for (const P of entry.parts){
      if (!P.mesh.visible) continue;
      const r = P.range;
      entry.workIndex.set(entry.baseIndex.subarray(r.start, r.start + r.count), off);
      off += r.count;
    }
    entry.workAttr.needsUpdate = true;
    if (geom.index !== entry.workAttr) geom.setIndex(entry.workAttr);
    geom.setDrawRange(0, off);
  }
}
function applyVisibility(){
  for (const id in PARTS){ const P = PARTS[id]; if (P.mesh) P.mesh.visible = isVisible(id); }
  rebuildSystemIndices();
  if (selected && PARTS[selected].mesh){
    const show = PARTS[selected].mesh.visible;
    hlMesh.visible = show; ghost.visible = show;
  }
  refreshListStates();
  requestRender();
}

// Fusiona todas las piezas de un sistema en una sola malla con colores por vértice.
// Así se pasa de ~934 draw calls a 11, manteniendo el picking por pieza y la
// visibilidad individual (se compacta el índice solo cuando hace falta).
function mergeSystem(sk, parts){
  let vCount = 0, iCount = 0;
  for (const P of parts){
    const g = P.mesh.geometry;
    vCount += g.attributes.position.count;
    iCount += g.index ? g.index.count : g.attributes.position.count;
  }
  const pos = new Float32Array(vCount * 3);
  const nor = new Float32Array(vCount * 3);
  const col = new Float32Array(vCount * 3);
  const baseIndex = new Uint32Array(iCount);
  let vo = 0, io = 0;
  const v = new THREE.Vector3(), n = new THREE.Vector3();
  const nm = new THREE.Matrix3(), color = new THREE.Color();
  for (const P of parts){
    const g = P.mesh.geometry, m = P.worldMatrix;
    nm.getNormalMatrix(m);
    const pa = g.attributes.position, na = g.attributes.normal;
    color.set(P.p.col);
    const base = vo;
    for (let i = 0; i < pa.count; i++){
      v.fromBufferAttribute(pa, i).applyMatrix4(m);
      pos[(vo + i) * 3] = v.x; pos[(vo + i) * 3 + 1] = v.y; pos[(vo + i) * 3 + 2] = v.z;
      n.fromBufferAttribute(na, i).applyMatrix3(nm).normalize();
      nor[(vo + i) * 3] = n.x; nor[(vo + i) * 3 + 1] = n.y; nor[(vo + i) * 3 + 2] = n.z;
      col[(vo + i) * 3] = color.r; col[(vo + i) * 3 + 1] = color.g; col[(vo + i) * 3 + 2] = color.b;
    }
    const start = io;
    if (g.index){
      const ia = g.index;
      for (let j = 0; j < ia.count; j++) baseIndex[io + j] = base + ia.getX(j);
      io += ia.count;
    } else {
      for (let j = 0; j < pa.count; j++) baseIndex[io + j] = base + j;
      io += pa.count;
    }
    P.range = { start, count: io - start };
    vo += pa.count;
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geom.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
  const baseAttr = new THREE.BufferAttribute(baseIndex, 1);
  const workIndex = new Uint32Array(iCount);
  const workAttr = new THREE.BufferAttribute(workIndex, 1).setUsage(THREE.DynamicDrawUsage);
  geom.setIndex(baseAttr);
  geom.setDrawRange(0, iCount);
  geom.computeBoundingSphere();
  const mat = systemMaterialFor(sk);
  const mesh = new THREE.Mesh(geom, mat);
  mesh.matrixAutoUpdate = false; mesh.updateMatrix();
  scene.add(mesh);
  sysBatches.set(sk, { sk, mesh, mat, parts, baseIndex, baseAttr, workIndex, workAttr, baseCount: iCount });
}

// ---------------------------------------------------------------- carga de datos
const loader = new GLTFLoader(); loader.setMeshoptDecoder(MeshoptDecoder);
const ORDER = ['esq','teg','car','res','dig','uri','rep','end','lin','ner','mus'];
const progress = {};
function loadScript(src){
  return new Promise((ok, fail) => {
    const sc = document.createElement('script');
    sc.src = src; sc.async = true; sc.onload = ok; sc.onerror = fail;
    document.head.appendChild(sc);
  });
}
async function decodeBase64Buffer(b64){
  const res = await fetch('data:application/octet-stream;base64,' + b64);
  return res.arrayBuffer();
}
async function boot(){
  DATA = window.ANAT_DATA;
  BASE_SYS = DATA.systems; BASE_CONC = DATA.concepts;
  BASE_CONC.forEach(c => c.gk = c.g);   // clave de grupo estable, independiente del idioma
  BASE_SYS.forEach(s => { sysState[s.k] = {on:true, op: s.k==='teg' ? 0.28 : 1}; });
  DATA.parts.forEach(p => PARTS[p.id] = {p, mesh:null, worldMatrix:null, worldBox:null, range:null, sys:null});
  root.updateMatrixWorld(true);
  try { await loadOverlay(lang); } catch (e) { console.warn('Sin traducción para', lang); lang = 'es'; }
  localize(); applyStatic();
  buildSystemsUI(); buildViewsUI(); renderInfo(); applyOpacity();
  refreshPanelTitle(); syncRail();
  const total = Object.values(DATA.files).reduce((a,f)=>a+f.bytes,0);
  const upd = () => { const got = Object.values(progress).reduce((a,b)=>a+b,0); const pct = Math.min(100, Math.round(got/total*100));
    $('#lbar').style.width = pct+'%'; $('#lpct').textContent = pct+' %'; };
  let done = 0;

  // En file:// fetch() está bloqueado por CORS; se usan directamente los scripts models/*.js.
  // La app de escritorio (Tauri) también usa los scripts empaquetados para no
  // depender del esquema interno del webview ni de un servidor HTTP.
  const canFetchGlb = !window.ANAT_EMBEDDED_MODELS && (location.protocol === 'http:' || location.protocol === 'https:');
  async function fetchModel(sk){
    const expectedBytes = DATA.files[sk].bytes;
    if (canFetchGlb) {
      try {
        const res = await fetch(`models/${sk}.glb`);
        if (res.ok){
          const rawLen = Number(res.headers.get('X-Raw-Length')) || Math.round(expectedBytes * 0.75);
          if (res.body){
            const reader = res.body.getReader();
            const chunks = [];
            let gotRaw = 0;
            while (true){
              const {done: fin, value} = await reader.read();
              if (fin) break;
              chunks.push(value);
              gotRaw += value.byteLength;
              progress[sk] = Math.min(expectedBytes, Math.round((gotRaw / rawLen) * expectedBytes));
              upd();
            }
            const merged = new Uint8Array(gotRaw);
            let off = 0;
            for (const ch of chunks){ merged.set(ch, off); off += ch.byteLength; }
            progress[sk] = expectedBytes; upd();
            return merged.buffer;
          }
          const buf = await res.arrayBuffer();
          progress[sk] = expectedBytes; upd();
          return buf;
        }
      } catch {}
    }
    // Fallback si no existe ruta .glb (p. ej. hosting estático puro)
    if (!(window.ANAT_MODELS || {})[sk]) await loadScript(`models/${sk}.js`);
    const txt = (window.ANAT_MODELS || {})[sk];
    if (!txt) throw new Error('falta models/' + sk + '.js');
    const buf = await decodeBase64Buffer(txt);
    delete window.ANAT_MODELS[sk];
    progress[sk] = expectedBytes; upd();
    return buf;
  }

  let parseChain = Promise.resolve();
  const queueParse = (sk, bufPromise) => {
    parseChain = parseChain.then(async () => {
      try {
        const buf = await bufPromise;
        const gltf = await loader.parseAsync(buf, '');
        gltf.scene.updateMatrixWorld(true);
        const parts = [], meshes = [];
        gltf.scene.traverse(o => {
          if (!o.isMesh) return;
          const id = PARTS[o.name] ? o.name : (o.parent && PARTS[o.parent.name] ? o.parent.name : null);
          if (!id) return;
          const P = PARTS[id];
          if (!o.geometry.attributes.normal) o.geometry.computeVertexNormals();
          o.geometry.computeBoundingBox();
          o.matrixAutoUpdate = false;
          const world = new THREE.Matrix4().multiplyMatrices(root.matrixWorld, o.matrixWorld);
          o.matrixWorld.copy(world);
          o.userData.id = id; o.material = pickMat;
          o.visible = isVisible(id);
          P.mesh = o; P.worldMatrix = world; P.sys = sk;
          P.worldBox = o.geometry.boundingBox.clone().applyMatrix4(world);
          parts.push(P); meshes.push(o);
        });
        for (const o of meshes) o.removeFromParent();
        mergeSystem(sk, parts);
        applyOpacity();
        requestRender();
        done++; $('#ltxt').textContent = t('systemReady', SYS[sk].n, done, ORDER.length);
        // Cede un frame para mantener la interfaz fluida y mostrar cada sistema al instante
        await new Promise(r => requestAnimationFrame(r));
      } catch (err) { $('#err').hidden = false; $('#err').textContent = t('errSystem', SYS[sk].n); console.error(err); }
    });
    return parseChain;
  };

  // Descarga en paralelo con límite de concurrencia para priorizar capas ligeras/visibles
  let nextIdx = 0;
  const parsedTasks = [];
  const workers = Array.from({length: 3}, async () => {
    while (nextIdx < ORDER.length){
      const sk = ORDER[nextIdx++];
      try {
        const buf = await fetchModel(sk);
        parsedTasks.push(queueParse(sk, Promise.resolve(buf)));
      } catch (err) {
        $('#err').hidden = false; $('#err').textContent = t('errSystem', SYS[sk].n); console.error(err);
      }
    }
  });
  await Promise.all(workers);
  await Promise.all(parsedTasks);
  // caja real del cuerpo para situar los planos de corte
  bodyBox = new THREE.Box3();
  for (const id in PARTS){ const P = PARTS[id]; if (P.worldBox) bodyBox.union(P.worldBox); }
  if (bodyBox.isEmpty()) bodyBox = new THREE.Box3(new THREE.Vector3(BODY_FALLBACK.min.x, BODY_FALLBACK.min.y, BODY_FALLBACK.min.z), new THREE.Vector3(BODY_FALLBACK.max.x, BODY_FALLBACK.max.y, BODY_FALLBACK.max.z));
  updateSectionPlane();
  applyVisibility();
  applyOpacity();
  renderer.compile(scene, camera);
  requestRender();
  $('#ltxt').textContent = t('modelDone'); setTimeout(()=>$('#loader').classList.add('done'), 700);
  if (SOFTWARE_GL) setTimeout(showGpuWarn, 1700);
  if (location.search.includes('debug')) window.__anat = { renderer, scene, camera, controls, root, PARTS, DATA, sysMats, sysBatches, sysState, hlMat, ghostMat, pick, select, deselect, applyOpacity, applyVisibility, rebuildSystemIndices, requestRender, gpu: GPU_INFO, softwareGL: SOFTWARE_GL, quiz, quizAnswer, sectionState, setSection, setView, setLang, labelsOn };
  // Preconstruye árboles BVH en ratos libres para que señalar cualquier estructura sea instantáneo
  const bvhQueue = Object.values(PARTS).map(p => p.mesh).filter(m => m && !m.geometry.boundsTree);
  const scheduleIdle = window.requestIdleCallback || (fn => setTimeout(() => fn({timeRemaining: () => 4}), 16));
  const buildIdleBVH = deadline => {
    while (bvhQueue.length && deadline.timeRemaining() > 1){
      const m = bvhQueue.pop();
      if (m && m.geometry && !m.geometry.boundsTree) m.geometry.computeBoundsTree();
    }
    if (bvhQueue.length) scheduleIdle(buildIdleBVH);
  };
  scheduleIdle(buildIdleBVH);
}

// ---------------------------------------------------------------- UI: sistemas
const EYE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4M6.2 6.3C3.6 8 2 12 2 12s3.6 7 10 7a9.6 9.6 0 0 0 4.3-1"/></svg>';
function localize(){
  const ov = (window.ANAT_I18N || {})[lang] || {};
  DATA.systems = BASE_SYS.map(s => ({...s, ...((ov.systems || {})[s.k] || {})}));
  DATA.systems.forEach(s => SYS[s.k] = s);
  CONC = DATA.concepts = BASE_CONC.map((c, i) => { const o = (ov.concepts || [])[i]; return o ? {...c, n:o[0], g:o[1], d:o[2], f:o[3] || []} : c; });
}
function applyStatic(){
  document.documentElement.lang = lang;
  document.title = t('title');
  document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll('[data-i18n-html]').forEach(el => { el.innerHTML = t(el.dataset.i18nHtml); });
  document.querySelectorAll('[data-i18n-attr]').forEach(el => el.dataset.i18nAttr.split(';').forEach(p => { const [a, k] = p.split(':'); el.setAttribute(a, t(k)); }));
  const next = LANGS[(LANGS.indexOf(lang) + 1) % LANGS.length];
  $('#lang').textContent = next.toUpperCase(); $('#lang').title = LANG_NAMES[next];
  const st = $('#statusText');
  if (DATA && st) st.textContent = t('statusHint');
  syncDockToggleLabel();
  syncToolButtons();
  refreshPanelTitle();
  renderGpuWarn();
}
// Aviso (solo si el 3D se está dibujando por software): explica por qué va lento.
function renderGpuWarn(){
  const el = $('#gpuWarn'); if (!el) return;
  $('#gpuWarnTitle').textContent = t('gpuWarnTitle');
  $('#gpuWarnBody').textContent = t('gpuWarnBody');
  const close = $('#gpuWarnClose');
  close.setAttribute('aria-label', t('gpuWarnClose'));
  close.title = t('gpuWarnClose');
}
function showGpuWarn(){
  renderGpuWarn();
  const el = $('#gpuWarn'); if (!el) return;
  el.hidden = false;
  $('#gpuWarnClose').onclick = () => { el.hidden = true; };
}
async function setLang(l){
  try { await loadOverlay(l); } catch (e) { console.warn('Sin traducción para', l); return; }
  lang = l; try { localStorage.setItem('lang', l); } catch (e) {}
  const openSys = [...document.querySelectorAll('.sys.open')].map(el => el.dataset.sys);
  const openGrp = [...document.querySelectorAll('.grp.open')].map(el => el.dataset.gid);
  localize(); applyStatic(); buildSystemsUI(); buildViewsUI();
  openSys.forEach(k => { const el = document.querySelector(`.sys[data-sys="${k}"]`); if (el){ el.classList.add('open'); el.querySelector('.sysname').setAttribute('aria-expanded', 'true'); } });
  openGrp.forEach(g => document.querySelector(`.grp[data-gid="${CSS.escape(g)}"] .grow button`)?.click());
  if (selected){ const c = CONC[PARTS[selected].p.c]; $('#label .ln').textContent = c.n; $('#label .ls').textContent = [SYS[c.s].n, SIDE[PARTS[selected].p.sd]].filter(Boolean).join(' · '); syncLabelSize(); }
  labelsKey = '';
  renderInfo(); refreshListStates(); renderQuiz(); refreshPanelTitle();
  if ($('#q').value) $('#q').dispatchEvent(new Event('input'));
}
$('#lang').addEventListener('click', () => setLang(LANGS[(LANGS.indexOf(lang) + 1) % LANGS.length]));
const CHEV = '<svg class="chev" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="m9 6 6 6-6 6"/></svg>';
function buildSystemsUI(){
  const box = $('#systems'); box.innerHTML = '';
  for (const s of DATA.systems){
    const parts = DATA.parts.filter(p => CONC[p.c].s === s.k);
    const groups = {}, gname = {};   // clave estable -> partes / nombre en el idioma actual
    parts.forEach(p => { const c = CONC[p.c]; (groups[c.gk] ||= []).push(p); gname[c.gk] = c.g; });
    const el = document.createElement('div'); el.className = 'sys'; el.dataset.sys = s.k;
    el.innerHTML = `<div class="sysrow"><span class="sw" style="background:${s.c}"></span>
      <button class="sysname" aria-expanded="false">${CHEV}${esc(s.n)}</button>
      <span class="count">${parts.length}</span>
      <button class="eye" aria-pressed="true" aria-label="${esc(t('toggleSys', s.n))}">${EYE}</button></div>
      <div class="oprow"><label for="op-${s.k}">${t('opacity')}</label><input type="range" id="op-${s.k}" min="0" max="100" value="${Math.round(sysState[s.k].op*100)}" style="--c:${s.c}"><output>${Math.round(sysState[s.k].op*100)} %</output></div>
      <div class="groups"></div>`;
    const gbox = el.querySelector('.groups');
    Object.keys(groups).sort((a,b)=>gname[a].localeCompare(gname[b],lang)).forEach(g => {
      const gid = s.k + '|' + g;
      const ge = document.createElement('div'); ge.className = 'grp'; ge.dataset.gid = gid;
      ge.innerHTML = `<div class="grow"><input type="checkbox" ${hiddenGroups.has(gid) ? '' : 'checked'} aria-label="${esc(t('showGroup', gname[g]))}"><button>${esc(gname[g])}</button><span class="count">${groups[g].length}</span></div><div class="plist"></div>`;
      ge.querySelector('input').addEventListener('change', e => { e.target.checked ? hiddenGroups.delete(gid) : hiddenGroups.add(gid); exitIsolate(); applyVisibility(); });
      ge.querySelector('button').addEventListener('click', () => {
        const pl = ge.querySelector('.plist');
        if (!pl.childElementCount){
          groups[g].sort((a,b)=> CONC[a.c].n.localeCompare(CONC[b.c].n,lang) || a.sd.localeCompare(b.sd)).forEach(p => pl.appendChild(partButton(p)));
          refreshListStates();
        }
        ge.classList.toggle('open');
      });
      gbox.appendChild(ge);
    });
    el.querySelector('.sysname').addEventListener('click', e => { el.classList.toggle('open'); e.currentTarget.setAttribute('aria-expanded', el.classList.contains('open')); });
    el.querySelector('.eye').addEventListener('click', () => { setSys(s.k, !sysState[s.k].on); markPeel(-1); });
    const r = el.querySelector('input[type=range]');
    const paint = () => r.style.setProperty('--p', r.value + '%');
    paint();
    r.addEventListener('input', () => { sysState[s.k].op = r.value/100; r.nextElementSibling.textContent = r.value + ' %'; paint(); applyOpacity(); });
    box.appendChild(el);
  }
}
function partButton(p){
  const b = document.createElement('button'); b.className = 'pitem'; b.dataset.id = p.id;
  b.innerHTML = `<span class="dot" style="background:${p.col}"></span><span>${esc(CONC[p.c].n)}</span><span class="sd">${SIDE_SHORT[p.sd]}</span>`;
  b.addEventListener('click', () => { select(p.id, null, true); });
  return b;
}
function refreshListStates(){
  document.querySelectorAll('.pitem').forEach(b => { b.classList.toggle('sel', b.dataset.id === selected); b.classList.toggle('hid', !isVisible(b.dataset.id)); });
  document.querySelectorAll('.sys').forEach(el => { const on = sysState[el.dataset.sys].on; el.classList.toggle('off', !on);
    const e = el.querySelector('.eye'); e.setAttribute('aria-pressed', on); e.innerHTML = on ? EYE : EYE_OFF; });
}
function setSys(k, on){ sysState[k].on = on; exitIsolate(); applyVisibility(); }
function markPeel(n){ document.querySelectorAll('[data-peel]').forEach(b => b.setAttribute('aria-pressed', String(+b.dataset.peel === n))); }
document.querySelectorAll('#showAllBtn, #hideAllBtn').forEach(b => b.addEventListener('click', () => {
  const show = b.id === 'showAllBtn';
  if (show){ hiddenParts.clear(); hiddenGroups.clear(); }
  DATA.systems.forEach(s => sysState[s.k].on = show);
  if (selected && !isVisible(selected)) deselect();
  exitIsolate(); applyVisibility(); markPeel(-1);
}));
document.querySelectorAll('[data-peel]').forEach(b => b.addEventListener('click', () => {
  const lvl = +b.dataset.peel;
  DATA.systems.forEach(s => sysState[s.k].on = s.layer >= lvl);
  if (lvl === 3) DATA.systems.forEach(s => { if (s.k === 'esq') sysState[s.k].on = false; });
  if (lvl >= 1 && selected && !isVisible(selected)) deselect();
  exitIsolate(); applyVisibility(); markPeel(lvl);
}));

// ---------------------------------------------------------------- búsqueda
$('#q').addEventListener('input', e => {
  const q = norm(e.target.value.trim()); const box = $('#results');
  if (q.length < 2){ box.hidden = true; $('#systems').hidden = false; return; }
  const words = q.split(/\s+/);
  const hits = DATA.parts.filter(p => { const h = norm(CONC[p.c].n + ' ' + p.en + ' ' + CONC[p.c].g + ' ' + BASE_CONC[p.c].n); return words.every(w => h.includes(w)); })
    .sort((a,b) => norm(CONC[a.c].n).indexOf(words[0]) - norm(CONC[b.c].n).indexOf(words[0]) || CONC[a.c].n.length - CONC[b.c].n.length).slice(0, 40);
  box.innerHTML = hits.length ? '' : `<div class="eyebrow" style="padding:10px 8px">${t('noResults')}</div>`;
  hits.forEach(p => box.appendChild(partButton(p)));
  box.hidden = false; $('#systems').hidden = true; refreshListStates();
});

// ---------------------------------------------------------------- ficha
function renderInfo(){
  const box = $('#info');
  if (!selected){
    const nConc = DATA ? new Set(DATA.parts.map(p => p.c)).size : 0;
    const statsHtml = DATA ? `<div class="guide-stats" id="stats">${esc(t('stats', DATA.parts.length, nConc, DATA.systems.length))}</div>` : '';
    box.innerHTML = `<div class="empty" style="display:flex;flex-direction:column;gap:14px">
      <div class="eyebrow">${t('howTo')}</div>
      <h2>${t('selectAny')}</h2>
      ${statsHtml}
      <ul class="howto">
        <li><span>①</span><span>${t('how1')}</span></li>
        <li><span>②</span><span>${t('how2')}</span></li>
        <li><span>③</span><span>${t('how3')}</span></li>
        <li><span>④</span><span>${t('how4')}</span></li>
      </ul>
      <div class="eyebrow" style="margin-top:6px">${t('systemsIncluded')}</div>
      <div class="syslist">${DATA.systems.map(s => `<div><span class="sw" style="background:${s.c}"></span><span><b>${esc(s.n)}.</b> ${esc(s.d)}</span></div>`).join('')}</div>
      <details class="about"><summary>${t('aboutTitle')}</summary>
        ${t('about')}
      </details></div>`;
    const rt = $('#right .phead-title'); if (rt) rt.textContent = t('howTo');
    const re = $('#right .phead-titles .eyebrow'); if (re) re.textContent = t('guideBtn');
    syncToolButtons(); syncDrawerButtons();
    return;
  }
  const P = PARTS[selected], c = CONC[P.p.c], s = SYS[c.s];
  const seenC = new Set([P.p.c]), related = [];
  for (const p of DATA.parts){
    if (related.length >= 8) break;
    if (seenC.has(p.c) || CONC[p.c].gk !== c.gk) continue;
    seenC.add(p.c); related.push({id: p.id, name: CONC[p.c].n});
  }
  box.innerHTML = `<div class="meta-line"><span class="sw" style="background:${s.c}"></span><span>${esc(s.n)}</span>${P.p.sd ? `<span class="meta-sep">·</span><span>${esc(SIDE[P.p.sd])}</span>` : ''}</div>
    <h2>${esc(c.n)}</h2>
    <div class="grpname">${esc(c.g)}</div>
    <div class="read-actions">
      <button class="btn primary" data-act="listen"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 10v4h3l4 3V7l-4 3H4Z"/><path d="M15 9.5a4 4 0 0 1 0 5M17.5 7a7.5 7.5 0 0 1 0 10"/></svg>${t('listen')}</button>
      <button class="btn" data-act="focus">${t('focus')}</button>
      <button class="btn" data-act="iso">${isolated ? t('showAll') : t('isolate')}</button>
    </div>
    <div class="read-actions">
      <button class="btn ghost" data-act="hide">${t('hide')}</button>
      <button class="btn ghost" data-act="resetview">${t('fitView')}</button>
    </div>
    <p class="desc">${esc(c.d)}</p>
    ${c.f.length ? `<dl class="facts">${c.f.map(([k,v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>` : ''}
    ${related.length ? `<div><div class="eyebrow" style="margin-bottom:7px">${t('related')}</div><div class="related">${related.map(r => `<button type="button" data-rel="${esc(r.id)}">${esc(r.name)}</button>`).join('')}</div></div>` : ''}
    <label style="display:flex;gap:8px;align-items:center;font-size:12.5px;color:var(--mut);cursor:pointer"><input type="checkbox" id="focusmode" ${focusMode?'checked':''} style="accent-color:var(--acc)"> ${t('dimRest')}</label>
    <div class="src">${t('source', esc(selected), esc(P.p.en))}</div>`;
  box.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', () => ({
    listen: () => speak(c.n + '. ' + c.g),
    focus: focusSel, iso: toggleIsolate, hide: hideSel,
    resetview: () => setView('front'),
  })[b.dataset.act]()));
  box.querySelectorAll('[data-rel]').forEach(b => b.addEventListener('click', () => select(b.dataset.rel, null, true)));
  box.querySelector('#focusmode').addEventListener('change', e => { focusMode = e.target.checked; applyOpacity(); });
  const rt = $('#right .phead-title'); if (rt) rt.textContent = c.n;
  const re = $('#right .phead-titles .eyebrow'); if (re) re.textContent = t('readEyebrow');
  syncToolButtons(); syncDrawerButtons();
}

// ---------------------------------------------------------------- selección
function select(id, hitPoint, fly){
  const P = PARTS[id]; if (!P || !P.mesh) return;
  selected = id; labelLeft = null;
  const c = CONC[P.p.c];
  // asegurar visibilidad
  if (!isVisible(id)){ if (isolated) isolated.add(id); sysState[c.s].on = true; hiddenParts.delete(id); hiddenGroups.delete(c.s+'|'+c.gk); applyVisibility(); }
  hlMesh.geometry = P.mesh.geometry;
  hlMesh.matrix.copy(P.worldMatrix); hlMesh.matrixWorld.copy(P.worldMatrix);
  hlMesh.visible = true;
  ghost.geometry = P.mesh.geometry;
  ghost.matrix.copy(P.worldMatrix); ghost.matrixWorld.copy(P.worldMatrix);
  ghost.visible = true;
  if (SOFTWARE_GL){ hlMat.emissiveIntensity = .35; ghostMat.opacity = .2; }
  if (hitPoint) anchorLocal = P.mesh.worldToLocal(hitPoint.clone());
  else { P.mesh.geometry.computeBoundingBox(); anchorLocal = P.mesh.geometry.boundingBox.getCenter(new THREE.Vector3()); }
  $('#label .ln').textContent = c.n;
  $('#label .ls').textContent = [SYS[c.s].n, SIDE[P.p.sd]].filter(Boolean).join(' · ');
  syncLabelSize();
  if (fly) focusMode = true;
  renderInfo(); refreshListStates(); applyOpacity(); syncToolButtons(); requestRender();
  setDrawer('right', true);
  if (fly) focusSel();
}
function deselect(){
  if (!selected) return;
  hlMesh.visible = false; ghost.visible = false;
  focusMode = false;
  selected = null; anchorLocal = null; renderInfo(); refreshListStates(); applyOpacity(); syncToolButtons(); requestRender();
  setDrawer('right', false);
}
function focusSel(){
  if (!selected) return;
  const P = PARTS[selected];
  let box = P.worldBox;
  if (!box){ P.mesh.geometry.computeBoundingBox(); box = P.mesh.geometry.boundingBox.clone().applyMatrix4(P.worldMatrix); }
  const ctr = box.getCenter(new THREE.Vector3()); const size = box.getSize(new THREE.Vector3()).length();
  const dir = camera.position.clone().sub(controls.target).normalize();
  const dist = Math.max(0.5, size * 2.8);
  flyTo(ctr.clone().add(dir.multiplyScalar(dist)), ctr);
}
function hideSel(){ if (!selected) return; const id = selected; if (isolated) isolated.delete(id); else hiddenParts.add(id); deselect(); applyVisibility(); }
function toggleIsolate(){
  if (isolated){ exitIsolate(); applyVisibility(); renderInfo(); return; }
  if (!selected) return;
  const c = PARTS[selected].p.c;
  isolated = new Set(DATA.parts.filter(p => p.c === c).map(p => p.id));   // incluye ambos lados
  applyVisibility(); renderInfo(); focusSel();
}
function exitIsolate(){ isolated = null; }

// ---------------------------------------------------------------- cámara
let fly = null;
function flyTo(pos, target, ms = 480){
  fly = {p0:camera.position.clone(), t0:controls.target.clone(), p1:pos, t1:target, s:performance.now(), ms: matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : ms};
  requestRender();
}
const VIEWS = {front:[0,0.95,3.3], back:[0,0.95,-3.3], right:[-3.3,0.95,0], left:[3.3,0.95,0], top:[0,4.2,0.35], inferior:[0,-3.6,0.35]};
const VIEW_FIG = {
  front:'<svg class="fig" viewBox="0 0 32 44" aria-hidden="true"><circle cx="16" cy="6" r="3.2"/><path d="M16 9.5v12M16 21.5 11.5 40M16 21.5 20.5 40M9 13.5 16 12l7 1.5M6.5 20l2.5-5.5M25.5 20 23 14.5"/></svg>',
  back:'<svg class="fig" viewBox="0 0 32 44" aria-hidden="true"><circle cx="16" cy="6" r="3.2"/><path d="M16 9.5v12M16 13v11M16 21.5 11.5 40M16 21.5 20.5 40M9 13.5 16 12l7 1.5M6.5 20l2.5-5.5M25.5 20 23 14.5"/></svg>',
  right:'<svg class="fig" viewBox="0 0 32 44" aria-hidden="true"><circle cx="17" cy="6" r="3.2"/><path d="M17 9.5c-1.5 4-1.5 8 0 12M17 21.5 14 31l-2.5 9M17 21.5l2 10 1.5 8.5M17 12l-4 4-2.5 6M17 12l3 5 2.5 5"/></svg>',
  left:'<svg class="fig" viewBox="0 0 32 44" aria-hidden="true"><circle cx="15" cy="6" r="3.2"/><path d="M15 9.5c1.5 4 1.5 8 0 12M15 21.5 12 31l-2.5 9M15 21.5l2 10 1.5 8.5M15 12l-4 4-2.5 6M15 12l3 5 2.5 5"/></svg>',
  top:'<svg class="fig" viewBox="0 0 32 44" aria-hidden="true"><circle cx="16" cy="15" r="7"/><path d="M16 5v4M16 21v4M6 15h4M22 15h4M11 10l2.5 2.5M21 10l-2.5 2.5M11 20l2.5-2.5M21 20l-2.5-2.5"/></svg>',
  inferior:'<svg class="fig" viewBox="0 0 32 44" aria-hidden="true"><circle cx="16" cy="15" r="7"/><path d="M16 2v7M16 21v7M4 15h6M22 15h6M8 7l4 4M24 7l-4 4M8 23l4-4M24 23l-4-4"/></svg>',
};
const VIEW_BADGE = {front:'A', back:'P', right:'D', left:'I', top:'S', inferior:'Inf'};
const VIEW_KEY = {front:'front', back:'back', right:'right', left:'left', top:'top', inferior:'inferior'};
function buildViewsUI(){
  const grid = $('#viewsGrid'); if (!grid) return;
  grid.innerHTML = '';
  for (const v of ['front','back','right','left','top','inferior']){
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'view-card'; b.dataset.view = v;
    b.setAttribute('aria-pressed', 'false');
    b.innerHTML = `${VIEW_FIG[v]}<span class="vname">${esc(t(VIEW_KEY[v]))}</span><span class="vb">${VIEW_BADGE[v]}</span>`;
    b.addEventListener('click', () => setView(v));
    grid.appendChild(b);
  }
}
function setView(v){
  if (!VIEWS[v]) return;
  const tv = new THREE.Vector3(0, v==='top' ? 0.9 : 0.88, 0);
  flyTo(new THREE.Vector3(...VIEWS[v]), tv);
  document.querySelectorAll('.view-card').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === v)));
}
camera.position.set(0.9, 1.15, 3.1); controls.target.set(0, 0.9, 0); controls.update();
$('#spin').addEventListener('click', e => { controls.autoRotate = !controls.autoRotate; controls.autoRotateSpeed = 1.2; e.currentTarget.setAttribute('aria-pressed', controls.autoRotate); requestRender(); });
$('#reset').addEventListener('click', () => {
  hiddenGroups.clear(); hiddenParts.clear(); isolated = null; focusMode = false;
  DATA.systems.forEach(s => { sysState[s.k] = {on:true, op: s.k==='teg' ? .28 : 1}; });
  document.querySelectorAll('.sys').forEach(el => { const r = el.querySelector('input[type=range]'); r.value = Math.round(sysState[el.dataset.sys].op*100); r.nextElementSibling.textContent = r.value + ' %'; r.style.setProperty('--p', r.value+'%'); });
  document.querySelectorAll('.grow input').forEach(i => i.checked = true);
  markPeel(0); deselect(); applyVisibility(); applyOpacity(); setView('front');
});

// ---------------------------------------------------------------- picking
const ray = new THREE.Raycaster(); ray.firstHitOnly = true; const ndc = new THREE.Vector2(); const _boxPt = new THREE.Vector3();
function pick(x, y){
  const r = renderer.domElement.getBoundingClientRect();
  ndc.set((x - r.left)/r.width*2-1, -(y - r.top)/r.height*2+1);
  ray.setFromCamera(ndc, camera);
  const opaque = [], semi = [];
  for (const id in PARTS){
    const P = PARTS[id], m = P.mesh;
    if (!m || !m.visible) continue;
    const op = sysState[P.sys].op;
    if (op < 0.15) continue;
    if (P.worldBox && !ray.ray.intersectBox(P.worldBox, _boxPt)) continue;
    const boxDist = P.worldBox ? ray.ray.origin.distanceTo(_boxPt) : 0;
    (op >= 0.6 ? opaque : semi).push({m, boxDist});
  }
  const testList = list => {
    list.sort((a, b) => a.boxDist - b.boxDist);
    let best = null, bestDist = Infinity;
    for (let i = 0; i < list.length; i++){
      if (list[i].boxDist > bestDist) break;
      const m = list[i].m;
      if (!m.geometry.boundsTree) m.geometry.computeBoundsTree();
      const hits = ray.intersectObject(m, false);
      if (hits.length && hits[0].distance < bestDist){
        best = hits[0]; bestDist = best.distance;
      }
    }
    return best;
  };
  return testList(opaque) || testList(semi) || null;
}
let down = null, hoverPending = false, lastMove = null;
renderer.domElement.addEventListener('pointerdown', e => { down = {x:e.clientX, y:e.clientY}; $('#tip').style.transform = 'translate(-9999px,0)'; });
renderer.domElement.addEventListener('pointerup', e => {
  if (!down) return; const d = Math.hypot(e.clientX-down.x, e.clientY-down.y); down = null;
  if (d > 5) return;
  const h = pick(e.clientX, e.clientY);
  if (quiz.on){ quizAnswer(h ? h.object.userData.id : null); return; }
  if (h) select(h.object.userData.id, h.point, false);
  else { deselect(); setDrawer('right', false); }
});
renderer.domElement.addEventListener('pointermove', e => {
  if (e.pointerType !== 'mouse' || down) return;
  lastMove = e;
  if (!hoverPending){ hoverPending = true; requestAnimationFrame(doHover); }
});
renderer.domElement.addEventListener('pointerleave', () => { lastMove = null; $('#tip').style.transform = 'translate(-9999px,0)'; });
function doHover(){
  hoverPending = false;
  const e = lastMove; const tip = $('#tip');
  if (!e || e.buttons || down || !DATA) { tip.style.transform = 'translate(-9999px,0)'; return; }
  const h = pick(e.clientX, e.clientY);
  if (!h){ tip.style.transform = 'translate(-9999px,0)'; renderer.domElement.style.cursor = ''; return; }
  const P = PARTS[h.object.userData.id];
  tip.innerHTML = esc(CONC[P.p.c].n) + (P.p.sd ? `<i>${SIDE_SHORT[P.p.sd]}</i>` : '');
  tip.style.transform = `translate(${e.clientX+14}px, ${e.clientY+14}px)`;
  renderer.domElement.style.cursor = 'pointer';
}
addEventListener('keydown', e => {
  if (e.target.matches('input')) return;
  if (e.key === 'Escape'){
    if (sectionState.on){ setSection(false); }
    else if (quiz.on){ stopQuiz(); }
    else if (selected) deselect();
    else if ($('#right').classList.contains('open')) setDrawer('right', false);
    else if ($('#left').classList.contains('open')) setDrawer('left', false);
  }
  else if (e.key === '/'){ e.preventDefault(); openPanel('search'); }
  else if (e.key === 'l' || e.key === 'L') toggleLabels();
  else if (e.key === 't' || e.key === 'T') toggleLabels();
  else if (e.key === 'c' || e.key === 'C') setSection(!sectionState.on);
  else if (e.key === 'f' || e.key === 'F') focusSel();
  else if (e.key === 'h' || e.key === 'H') hideSel();
  else if (e.key === 'i' || e.key === 'I') toggleIsolate();
  else if (e.key === 'r' || e.key === 'R') $('#reset').click();
});

// ---------------------------------------------------------------- paneles, carril y barra inferior
function syncDrawerButtons(){
  const lOpen = $('#left').classList.contains('open');
  const rOpen = $('#right').classList.contains('open');
  $('#helpBtn').setAttribute('aria-pressed', String(rOpen && !selected));
  document.querySelectorAll('.rail-btn').forEach(b => b.setAttribute('aria-pressed', String(lOpen && b.dataset.panel === activePanel)));
}
function setDrawer(side, open){
  const el = $('#' + side);
  if (!el) return;
  if (open && innerWidth <= 900){
    const other = side === 'left' ? 'right' : 'left';
    const oel = $('#' + other);
    if (oel){ oel.classList.remove('open'); oel.setAttribute('aria-hidden', 'true'); }
  }
  el.classList.toggle('open', open);
  el.setAttribute('aria-hidden', String(!open));
  syncDrawerButtons();
  fitView();
  requestRender();
}
function refreshPanelTitle(){
  const eyebrow = $('#leftEyebrow'), title = $('#leftTitle');
  if (!eyebrow || !title) return;
  const map = {systems:['railSystems','panelSystems'], views:['railViews','panelViews'], search:['railSearch','panelSearch'], study:['railStudy','panelStudy']};
  const [e, k] = map[activePanel] || map.systems;
  eyebrow.textContent = t(e); title.textContent = t(k);
}
function openPanel(name){
  activePanel = name;
  const pane = name === 'search' ? 'Systems' : name[0].toUpperCase() + name.slice(1);
  document.querySelectorAll('.pane').forEach(p => { p.hidden = p.id !== 'pane' + pane; });
  setDrawer('left', true);
  refreshPanelTitle();
  if (name === 'search') setTimeout(() => { const q = $('#q'); if (q){ q.focus(); q.select(); } }, 80);
  if (name === 'study') renderQuiz();
}
function syncRail(){
  const lOpen = $('#left').classList.contains('open');
  document.querySelectorAll('.rail-btn').forEach(b => b.setAttribute('aria-pressed', String(lOpen && b.dataset.panel === activePanel)));
}
function syncDockToggleLabel(){
  const btn = $('#dockToggle'), dock = $('#dock');
  if (!btn || !dock) return;
  const col = dock.classList.contains('collapsed');
  const label = t(col ? 'showDock' : 'hideDock');
  btn.setAttribute('aria-pressed', String(col));
  btn.setAttribute('aria-label', label);
  btn.title = label;
}
function syncToolButtons(){
  const has = !!selected;
  ['#btnIsolate','#btnHide','#btnFocus'].forEach(s => { const b = $(s); if (b) b.disabled = !has; });
  const iso = $('#btnIsolate span'); if (iso) iso.textContent = isolated ? t('showAll') : t('isolate');
}
let toastTimer = 0;
function toast(msg, kind){
  const el = $('#toast'); if (!el) return;
  el.textContent = msg;
  el.className = 'show' + (kind ? ' ' + kind : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

document.querySelectorAll('.rail-btn').forEach(b => b.addEventListener('click', () => {
  const name = b.dataset.panel;
  if (activePanel === name && $('#left').classList.contains('open')) setDrawer('left', false);
  else openPanel(name);
}));
$('#closeLeft').addEventListener('click', () => setDrawer('left', false));
$('#closeRight').addEventListener('click', () => setDrawer('right', false));
$('#helpBtn').addEventListener('click', () => {
  const rOpen = $('#right').classList.contains('open');
  if (rOpen && !selected) { setDrawer('right', false); return; }
  if (selected) deselect();
  setDrawer('right', true);
});
$('#dockToggle').addEventListener('click', () => {
  $('#dock').classList.toggle('collapsed');
  syncDockToggleLabel();
  fitView();
});
['#btnFocus','#btnIsolate','#btnHide'].forEach(s => $(s).addEventListener('click', () => {
  if (s === '#btnFocus') focusSel();
  else if (s === '#btnIsolate') toggleIsolate();
  else hideSel();
}));

// ---------------------------------------------------------------- corte anatómico
function updateSectionPlane(){
  const box = bodyBox && !bodyBox.isEmpty() ? bodyBox : new THREE.Box3(new THREE.Vector3(BODY_FALLBACK.min.x, BODY_FALLBACK.min.y, BODY_FALLBACK.min.z), new THREE.Vector3(BODY_FALLBACK.max.x, BODY_FALLBACK.max.y, BODY_FALLBACK.max.z));
  const p = sectionState.pos / 100;
  const ax = sectionState.axis;
  if (ax === 'sagital'){
    const v = box.min.x + (box.max.x - box.min.x) * p;
    clipPlane.normal.set(-1, 0, 0); clipPlane.constant = v;
  } else if (ax === 'coronal'){
    const v = box.min.z + (box.max.z - box.min.z) * p;
    clipPlane.normal.set(0, 0, -1); clipPlane.constant = v;
  } else {
    const v = box.min.y + (box.max.y - box.min.y) * p;
    clipPlane.normal.set(0, -1, 0); clipPlane.constant = v;
  }
  const out = $('#sectionValue'); if (out) out.textContent = Math.round(p * 100) + ' %';
  requestRender();
}
function setSection(on){
  sectionState.on = on;
  const b = $('#btnSection'); if (b) b.setAttribute('aria-pressed', String(on));
  for (const m of sysMats.values()){ m.clippingPlanes = on ? clipPlanes : null; m.needsUpdate = true; }
  for (const m of [hlMat, ghostMat]){ m.clippingPlanes = on ? clipPlanes : null; m.needsUpdate = true; }
  const panel = $('#sectionPanel'); if (panel) panel.classList.toggle('open', on);
  if (on && innerWidth <= 900 && $('#left').classList.contains('open')) setDrawer('left', false);
  updateSectionPlane();
  if (on) toast(t('sectionOn')); else toast(t('sectionOff'));
  requestRender();
}
$('#btnSection').addEventListener('click', () => setSection(!sectionState.on));
$('#sectionClose').addEventListener('click', () => setSection(false));
document.querySelectorAll('#sectionAxes button').forEach(b => b.addEventListener('click', () => {
  sectionState.axis = b.dataset.axis;
  document.querySelectorAll('#sectionAxes button').forEach(o => o.setAttribute('aria-pressed', String(o === b)));
  updateSectionPlane();
}));
$('#sectionSlider').addEventListener('input', e => { sectionState.pos = +e.target.value; updateSectionPlane(); });
$('#sectionSlider').value = String(sectionState.pos);

// ---------------------------------------------------------------- etiquetas del modelo
function hideLabels(){
  const host = $('#multiLabels'), g = $('#multiLeaders');
  if (host) host.innerHTML = '';
  if (g) g.innerHTML = '';
}
function toggleLabels(){
  labelsOn = !labelsOn; labelsKey = '';
  const b = $('#btnLabels'); if (b) b.setAttribute('aria-pressed', String(labelsOn));
  if (!labelsOn) hideLabels();
  requestRender();
  toast(t(labelsOn ? 'labelsOn' : 'labelsOff'));
}
const lv = new THREE.Vector3();
function updateLabels(now){
  if (!labelsOn){ return; }
  if (now - labelsAt < 220) return;
  labelsAt = now;
  if (!DATA) return;
  const host = $('#multiLabels'), g = $('#multiLeaders');
  if (!host || !g) return;
  const seen = new Set(), items = [];
  const cw = innerWidth, ch = innerHeight;
  const selC = selected && PARTS[selected] ? PARTS[selected].p.c : -1;
  for (const id in PARTS){
    const P = PARTS[id];
    if (!P.mesh || !P.mesh.visible || !P.worldBox) continue;
    if (seen.has(P.p.c) || P.p.c === selC) continue;
    const op = (sysState[P.sys] || {}).op ?? 1;
    if (op < 0.2 || (isolated && !isolated.has(id))) continue;
    seen.add(P.p.c);
    P.worldBox.getCenter(lv);
    lv.project(camera);
    if (lv.z > 1) continue;
    const x = (lv.x * .5 + .5) * cw, y = (-lv.y * .5 + .5) * ch;
    if (x < 24 || x > cw - 24 || y < 68 || y > ch - 84) continue;
    items.push({x, y, name: CONC[P.p.c].n, col: SYS[CONC[P.p.c].s].c, id});
  }
  items.sort((a, b) => Math.hypot(a.x - cw/2, a.y - ch*0.42) - Math.hypot(b.x - cw/2, b.y - ch*0.42));
  const maxLabels = cw < 700 ? 10 : cw < 1100 ? 18 : 26;
  const list = items.slice(0, maxLabels);
  host.innerHTML = ''; g.innerHTML = '';
  const NS = 'http://www.w3.org/2000/svg';
  list.forEach((it, i) => {
    const side = it.x < cw / 2 ? -1 : 1;
    const w = Math.max(54, 16 + it.name.length * 5.3);
    let lx = it.x + side * 34 - (side < 0 ? w : 0);
    let ly = it.y - 13 + ((i % 3) - 1) * 4;
    lx = Math.max(8, Math.min(cw - w - 8, lx));
    ly = Math.max(64, Math.min(ch - 92, ly));
    const el = document.createElement('div');
    el.className = 'mlabel' + (it.id === selected ? ' sel' : '');
    el.style.transform = `translate(${lx}px, ${ly}px)`;
    el.innerHTML = `<i style="background:${it.col}"></i><span>${esc(it.name)}</span>`;
    host.appendChild(el);
    const ax = side < 0 ? lx + w : lx, ay = ly + 10;
    const ln = document.createElementNS(NS, 'line');
    ln.setAttribute('x1', it.x.toFixed(1)); ln.setAttribute('y1', it.y.toFixed(1));
    ln.setAttribute('x2', ax.toFixed(1)); ln.setAttribute('y2', ay.toFixed(1));
    ln.setAttribute('stroke', it.col); ln.setAttribute('stroke-width', '0.9'); ln.setAttribute('opacity', '0.7');
    g.appendChild(ln);
    const dt = document.createElementNS(NS, 'circle');
    dt.setAttribute('cx', it.x.toFixed(1)); dt.setAttribute('cy', it.y.toFixed(1)); dt.setAttribute('r', '2.1');
    dt.setAttribute('fill', it.col);
    g.appendChild(dt);
  });
}

// ---------------------------------------------------------------- lectura en voz alta
function speak(text){
  if (!('speechSynthesis' in window)){ toast(t('listenUnavailable'), 'bad'); return; }
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang === 'es' ? 'es-ES' : 'en-US';
    u.rate = 0.92; u.pitch = 1;
    speechSynthesis.speak(u);
  } catch (e) { toast(t('listenUnavailable'), 'bad'); }
}

// ---------------------------------------------------------------- modo práctica
function quizPool(){
  if (!DATA) return [];
  return DATA.parts.filter(p => { const P = PARTS[p.id]; if (!P || !P.mesh || !isVisible(p.id)) return false; const op = (sysState[P.sys] || {}).op ?? 1; return op >= 0.2; });
}
function quizStats(){
  const set = (id, v) => { const e = $('#' + id); if (e) e.textContent = String(v); };
  set('quizBest', quiz.best); set('quizHits', quiz.hits); set('quizMisses', quiz.misses);
  set('quizBest2', quiz.best); set('quizHits2', quiz.hits); set('quizMisses2', quiz.misses);
  set('quizScore', `${quiz.hits}/${quiz.hits + quiz.misses}`);
}
function renderQuiz(){
  if (!quiz.on){
    $('#quizCard').classList.remove('on');
    $('#quizIntro').hidden = false;
    $('#quizBar').hidden = true;
    quizStats();
    return;
  }
  const P = quiz.target && PARTS[quiz.target];
  if (!P) return;
  const name = CONC[P.p.c].n;
  const q = $('#quizQuestion'); if (q) q.innerHTML = esc(t('quizQuestion', name)).replace(/«(.+?)»|"(.+?)"/, m => `<span>${m}</span>`);
  const bt = $('#quizBarText'); if (bt) bt.textContent = name;
  $('#quizCard').classList.add('on');
  $('#quizIntro').hidden = true;
  $('#quizBar').hidden = false;
  quizStats();
}
function nextQuiz(){
  if (!quiz.on) return;
  clearTimeout(quiz.timer);
  const pool = quizPool();
  if (!pool.length){ stopQuiz(); toast(t('quizEmpty'), 'bad'); return; }
  quiz.target = pool[Math.floor(Math.random() * pool.length)].id;
  const fb = $('#quizFeedback'); if (fb){ fb.textContent = ''; fb.className = 'quiz-feedback'; }
  renderQuiz();
}
function startQuiz(){
  if (!DATA) return;
  if (!quizPool().length){ toast(t('quizEmpty'), 'bad'); if (activePanel !== 'study') openPanel('study'); renderQuiz(); return; }
  quiz.on = true; quiz.hits = 0; quiz.misses = 0; quiz.streak = 0;
  nextQuiz();
  toast(t('studyEyebrow'));
}
function stopQuiz(){
  if (!quiz.on) return;
  quiz.on = false; quiz.target = null;
  clearTimeout(quiz.timer);
  $('#quizCard').classList.remove('on');
  $('#quizIntro').hidden = false;
  $('#quizBar').hidden = true;
  quizStats();
  toast(t('quizDone', quiz.hits, quiz.misses));
}
function quizAnswer(id){
  if (!quiz.on || !quiz.target || !id) return;
  const target = PARTS[quiz.target];
  const clicked = PARTS[id];
  if (!target || !clicked) return;
  const fb = $('#quizFeedback');
  if (clicked.p.c === target.p.c){
    quiz.hits++; quiz.streak++; quiz.best = Math.max(quiz.best, quiz.streak);
    if (fb){ fb.className = 'quiz-feedback ok'; fb.textContent = t('quizCorrect', CONC[target.p.c].n); }
    quizStats();
    clearTimeout(quiz.timer);
    quiz.timer = setTimeout(nextQuiz, 850);
  } else {
    quiz.misses++; quiz.streak = 0;
    if (fb){ fb.className = 'quiz-feedback bad'; fb.textContent = t('quizWrong', CONC[clicked.p.c].n); }
    quizStats();
  }
}
function skipQuiz(){
  if (!quiz.on || !quiz.target) return;
  quiz.misses++; quiz.streak = 0;
  const name = CONC[PARTS[quiz.target].p.c].n;
  const fb = $('#quizFeedback'); if (fb){ fb.className = 'quiz-feedback bad'; fb.textContent = t('quizReveal', name); }
  quizStats();
  clearTimeout(quiz.timer);
  quiz.timer = setTimeout(nextQuiz, 900);
}
$('#quizStart').addEventListener('click', startQuiz);
$('#quizSkip').addEventListener('click', skipQuiz);
$('#quizStop').addEventListener('click', stopQuiz);
$('#quizBarSkip').addEventListener('click', skipQuiz);
$('#btnLabels').addEventListener('click', toggleLabels);

// en móvil, encaja el cuerpo en la zona libre entre la cabecera y el panel o barra inferior
function fitView(){
  const W = innerWidth, H = innerHeight;
  if (W > 900){ camera.clearViewOffset(); camera.zoom = 1; camera.updateProjectionMatrix(); return; }
  const topbar = document.querySelector('.topbar');
  const topH = (topbar ? topbar.getBoundingClientRect().bottom : 60) + 8;
  const pan = document.querySelector('.panel.open');
  const dock = $('#dock');
  const botLimit = pan ? pan.getBoundingClientRect().top : (dock && !dock.classList.contains('collapsed') ? dock.getBoundingClientRect().top : H - 24);
  const botH = Math.max(24, H - botLimit + 8);
  const free = Math.max(120, H - topH - botH);
  camera.zoom = Math.min(1, free / H * 1.08);
  camera.setViewOffset(W, H, 0, (botH - topH) / 2, W, H);
  camera.updateProjectionMatrix();
  requestRender();
}
syncDrawerButtons();
syncDockToggleLabel();
syncToolButtons();
fitView();

// ---------------------------------------------------------------- bucle
addEventListener('resize', () => {
  renderScale = basePixelRatio();
  renderer.setPixelRatio(renderScale);
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth/innerHeight; camera.updateProjectionMatrix();
  if (innerWidth <= 900 && $('#left').classList.contains('open') && $('#right').classList.contains('open')) setDrawer('left', false);
  fitView(); if (selected) syncLabelSize(); requestRender();
});
const v3 = new THREE.Vector3(), T0 = performance.now();
let lastPulseAt = 0, lastTickAt = performance.now(), perfAcc = 0, perfN = 0, lastQualityAt = 0;
function tick(){
  requestAnimationFrame(tick);
  const now = performance.now();
  const dt = now - lastTickAt; lastTickAt = now;
  let moved = false;
  if (fly){
    let k = Math.min(1, (now - fly.s) / fly.ms);
    k = k < .5 ? 4*k*k*k : 1 - Math.pow(-2*k + 2, 3) / 2;
    camera.position.lerpVectors(fly.p0, fly.p1, k);
    controls.target.lerpVectors(fly.t0, fly.t1, k);
    if (k >= 1) fly = null;
    moved = true;
  }
  if (controls.update()) moved = true;
  if (controls.autoRotate) moved = true;
  // El pulso de selección obliga a repintar cada frame. Con renderizado por
  // software eso mantiene la CPU ocupada sin ganar fluidez: se deja estático.
  const pulseDue = selected && !SOFTWARE_GL && (now - lastPulseAt >= 16);
  const labelsDue = labelsOn && (now - labelsAt >= 220);
  if (!moved && !needsRender && !pulseDue && !labelsDue) return;
  needsRender = false;
  if (selected){
    lastPulseAt = now;
    const t = (now - T0) / 1000;
    hlMat.emissiveIntensity = 0.28 + 0.14 * Math.sin(t * 3.2);
    ghostMat.opacity = 0.16 + 0.08 * Math.sin(t * 3.2);
  }
  renderer.render(scene, camera);
  // Resolución dinámica: si el dispositivo no llega a 60 fps se baja el
  // framebuffer; si sobra margen se vuelve a subir. Solo actúa mientras se
  // está renderizando de forma continua (órbita, giro o pulso de selección).
  if (!document.hidden && dt > 0 && dt < 100 && (moved || pulseDue)){
    perfAcc += dt; perfN++;
  }
  if (perfN >= 45 && now - lastQualityAt > 900){
    const avg = perfAcc / perfN; perfAcc = 0; perfN = 0;
    const base = basePixelRatio();
    let next = renderScale;
    if (avg > 20 && renderScale > 0.55) next = Math.max(0.5, renderScale * 0.88);
    else if (avg < 17.6 && renderScale < base - 0.01) next = Math.min(base, renderScale * 1.06);
    if (Math.abs(next - renderScale) > 0.01){
      renderScale = next; lastQualityAt = now;
      renderer.setPixelRatio(renderScale);
      requestRender();
    }
  }
  // etiqueta
  const lab = $('#label'), line = $('#lline'), dot = $('#ldot');
  if (selected && anchorLocal && PARTS[selected].mesh.visible){
    v3.copy(anchorLocal); PARTS[selected].mesh.localToWorld(v3); v3.project(camera);
    const x = (v3.x*.5+.5)*innerWidth, y = (-v3.y*.5+.5)*innerHeight;
    if (v3.z < 1){
      const w = labW, hgt = labH;
      if (labelLeft === null || Math.abs(x - innerWidth*0.5) > 40) labelLeft = x > innerWidth*0.5;
      const leftSide = labelLeft;
      let lx = leftSide ? x - 70 - w : x + 70, ly = y - 70 - hgt/2;
      const leftOpen = innerWidth > 900 && $('#left').classList.contains('open');
      const rightOpen = innerWidth > 900 && $('#right').classList.contains('open');
      const minX = leftOpen ? 368 : 16, maxX = rightOpen ? innerWidth - 396 : innerWidth - 16;
      const dockEl = $('#dock');
      const botPad = dockEl && !dockEl.classList.contains('collapsed') ? 96 : 34;
      lx = Math.max(minX, Math.min(maxX - w, lx)); ly = Math.max(68, Math.min(innerHeight - hgt - botPad, ly));
      lab.style.transform = `translate(${lx}px, ${ly}px)`;
      const ax = leftSide ? lx + w : lx, ay = ly + hgt/2;
      line.setAttribute('x1', x); line.setAttribute('y1', y); line.setAttribute('x2', ax); line.setAttribute('y2', ay);
      dot.setAttribute('cx', x); dot.setAttribute('cy', y);
    }
  } else { lab.style.transform = 'translate(-9999px,0)'; line.setAttribute('x1',-99); line.setAttribute('x2',-99); line.setAttribute('y1',-99); line.setAttribute('y2',-99); dot.setAttribute('cx',-99); }
  updateLabels(now);
}
tick();
boot().catch(err => { $('#err').hidden = false; $('#err').textContent = t('errData', err.message); console.error(err); });
