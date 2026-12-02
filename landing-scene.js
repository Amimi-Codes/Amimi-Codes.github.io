import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { mergeVertices, mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// Loaded by index.html once the puzzle is complete; see the launch order notes there.
const canvas = document.getElementById('scene');
const portal = window.__portal || {};
if (portal.dissolving) await portal.revealed; // arrived late: don't build while the name dissolves
const MOTION = !matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ---------- tuning: the whole look in one place ---------- */
const CONFIG = {
  exposure: 1.0,
  water: {
    near: '#0b4a5c',  // what things fade to a few metres away
    far: '#06374d',   // what they fade to in the distance, and the horizon (the original navy-teal)
    top: '#2a9cc0',   // the water towards the surface overhead
    deep: '#021219',  // below the horizon
  },
  fog: { density: 0.042, start: 6, heightFalloff: 0.12 }, // start: metres of clear water before fog
  absorb: [0.07, 0.025, 0.018], // per metre past fog.start: red is absorbed first
  caustics: { strength: 1.0, speed: 0.45 }, // speed 1 = the old site's pace
  rays: { intensity: 0.45, drift: 0.04 },
  sun: { color: '#a6ecff', intensity: 2.6, dir: [0.22, 1, 0.16] },
  sky: { color: '#5fd0ef', ground: '#06202a', intensity: 0.8 },
  bloom: { strength: 0.55, radius: 0.5, threshold: 0.9 },
  grade: { vignette: 0.5, aberration: 0.004, grain: 0.03, wobble: 0.0012, saturation: 1.08 },
};
// phones, tablets and small laptops: fewer particles and blades, no glass refraction, smaller shadows
const LOW = matchMedia('(max-width: 780px), (pointer: coarse)').matches || (navigator.hardwareConcurrency || 8) <= 4;
const SUN_DIR = new THREE.Vector3(...CONFIG.sun.dir).normalize();
const lin = (hex) => new THREE.Color(hex); // hex is sRGB, shader math is linear
const glsl = (c) => `vec3(${c.r.toFixed(4)},${c.g.toFixed(4)},${c.b.toFixed(4)})`;
const WATER = Object.fromEntries(Object.entries(CONFIG.water).map(([k, v]) => [k, lin(v)]));

// distance + height fog with red absorbed first, for every built-in material
THREE.ShaderChunk.fog_pars_vertex = '#ifdef USE_FOG\nvarying float vFogDepth; varying vec3 vFogWorld;\n#endif';
THREE.ShaderChunk.fog_vertex = `#ifdef USE_FOG
  vFogDepth = length(mvPosition.xyz);
  vFogWorld = transpose(mat3(viewMatrix)) * (mvPosition.xyz - viewMatrix[3].xyz);
#endif`;
THREE.ShaderChunk.fog_pars_fragment = '#ifdef USE_FOG\nuniform vec3 fogColor; uniform float fogDensity; varying float vFogDepth; varying vec3 vFogWorld;\n#endif';
THREE.ShaderChunk.fog_fragment = `#ifdef USE_FOG
  float fogD = max(vFogDepth - ${CONFIG.fog.start.toFixed(2)}, 0.0);
  float fogH = exp(-max(vFogWorld.y + 1.0, 0.0) * ${CONFIG.fog.heightFalloff.toFixed(3)});
  float fogF = 1.0 - exp(-pow(fogD * fogDensity * (0.6 + 0.4 * fogH), 1.35));
  vec3 fogC = mix(fogColor, ${glsl(WATER.far)}, smoothstep(6.0, 45.0, vFogDepth));
  fogC = mix(fogC, ${glsl(WATER.top)}, smoothstep(3.0, 16.0, vFogWorld.y) * 0.45);
  gl_FragColor.rgb *= exp(-vec3(${CONFIG.absorb.join(',')}) * fogD);
  gl_FragColor.rgb = mix(gl_FragColor.rgb, fogC, fogF);
#endif`;

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
} catch (e) {
  canvas.remove(); // CSS gradient behind stays as the fallback
  portal.resolveScene();
  throw e;
}
renderer.setPixelRatio(Math.min(devicePixelRatio, LOW ? 1.25 : 1.5));
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = CONFIG.exposure;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(WATER.near, CONFIG.fog.density);

const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 400);
const camBase = new THREE.Vector3(0, 1.6, 10);
const camTarget = new THREE.Vector3(0, 0.95, 0);

const uTime = { value: 0 };

/* ---------- noise ---------- */
function hash(x, y) {
  let h = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}
function noise(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = hash(xi, yi), b = hash(xi + 1, yi), c = hash(xi, yi + 1), d = hash(xi + 1, yi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
function fbm(x, y, oct = 4) {
  let s = 0, a = 0.5, f = 1;
  for (let i = 0; i < oct; i++) { s += a * noise(x * f, y * f); f *= 2.03; a *= 0.5; }
  return s;
}
const rand = (() => { let s = 7; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();

/* ---------- caustics patch for lit materials ---------- */
// the site's original caustic pattern, slowed down by CONFIG.caustics.speed
const CAUSTIC_GLSL = `
uniform float uTime; uniform float uCaustic;
varying vec3 vCWorld; varying float vCUp;
float caustic(vec2 uv, float time){
  vec2 p = mod(uv*6.28318, 6.28318) - 250.0;
  vec2 i = p; float c = 1.0; float inten = .005;
  for (int n = 0; n < 4; n++) {
    float t = time * (1.0 - (3.5 / float(n+1)));
    i = p + vec2(cos(t - i.x) + sin(t + i.y), sin(t - i.y) + cos(t + i.x));
    c += 1.0/length(vec2(p.x / (sin(i.x+t)/inten), p.y / (cos(i.y+t)/inten)));
  }
  c /= 4.0; c = 1.17 - pow(c, 1.4);
  return pow(abs(c), 8.0);
}
`;
function withCaustics(mat, strength = 1, extra) {
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = uTime;
    sh.uniforms.uCaustic = { value: strength * CONFIG.caustics.strength };
    sh.vertexShader = `varying vec3 vCWorld; varying float vCUp;
` + sh.vertexShader.replace(
      '#include <project_vertex>',
      `#include <project_vertex>
       vCWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;
       vCUp = normalize(mat3(modelMatrix) * objectNormal).y;`);
    sh.fragmentShader = CAUSTIC_GLSL + sh.fragmentShader.replace(
      '#include <opaque_fragment>',
      `float ct = uTime * ${CONFIG.caustics.speed.toFixed(3)};
       float cz = caustic(vCWorld.xz*0.16, ct*0.55) + 0.6*caustic(vCWorld.xz*0.29 + 3.1, ct*0.4);
       float depthFade = clamp(1.0 - (2.0 - vCWorld.y)*0.08, 0.35, 1.2);
       outgoingLight += diffuseColor.rgb * uCaustic * cz * depthFade * smoothstep(-0.3, 0.9, vCUp) * vec3(0.55, 0.95, 1.0);
       #include <opaque_fragment>`);
    extra?.(sh);
  };
  return mat;
}

/* ---------- canvas textures ---------- */
function canvasTex(w, h, draw, srgb = true) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 8;
  return t;
}
function sandDraw(g, w, h) {
  const img = g.createImageData(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const n = fbm(x * 0.05, y * 0.05, 3) * 0.6 + hash(x, y) * 0.4;
    const shell = hash(x * 3 + 11, y * 7) > 0.996 ? 60 : 0;
    const v = 120 + n * 90 + shell;
    const i = (y * w + x) * 4;
    img.data[i] = v; img.data[i + 1] = v * 0.94; img.data[i + 2] = v * 0.8; img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
}
// step: texture pixels per pattern pixel (2 = half resolution, same pattern);
// x0: first pattern column, to draw only the slice a mesh actually shows
function woodDraw(horizontal, stainBottom, step = 1, x0 = 0) {
  return (g, w, h) => {
    const img = g.createImageData(w, h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const px = (x + x0) * step, py = y * step;
      const a = horizontal ? px : py, b = horizontal ? py : px;
      const grain = Math.sin(b * 0.09 + fbm(a * 0.004, b * 0.03, 4) * 9) * 0.5 + 0.5;
      const fine = hash(a >> 2, b) * 0.25;
      const rot = fbm(a * 0.01 + 40, b * 0.02, 4);
      let v = 0.35 + grain * 0.3 + fine - Math.max(0, rot - 0.55) * 1.4;
      if (stainBottom) v *= 0.45 + 0.55 * Math.min(1, (h - y) / (h * 0.35));
      const i = (y * w + x) * 4;
      img.data[i] = 110 * v; img.data[i + 1] = 78 * v; img.data[i + 2] = 52 * v; img.data[i + 3] = 255;
    }
    g.putImageData(img, 0, 0);
  };
}

/* ---------- sky / water volume ---------- */
const sky = new THREE.Mesh(
  new THREE.SphereGeometry(200, 48, 24),
  new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: { uTop: { value: WATER.top }, uHorizon: { value: WATER.far }, uBottom: { value: WATER.deep } },
    vertexShader: `varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
    fragmentShader: `uniform vec3 uTop, uHorizon, uBottom; varying vec3 vDir;
      void main(){
        float h = vDir.y;
        vec3 col = mix(uHorizon, uTop, pow(smoothstep(-0.02, 0.9, h), 0.8));
        col = mix(col, uBottom, smoothstep(0.0, -0.3, h));
        col += uTop * pow(max(dot(vDir, vec3(${SUN_DIR.toArray().map((v) => v.toFixed(4))})), 0.0), 6.0) * 0.8;
        gl_FragColor = vec4(col, 1.0);
      }`
  })
);
sky.renderOrder = -1;
scene.add(sky);

/* ---------- the water surface overhead ---------- */
// rippled underside: Snell's window lets the sky and the sun through, outside it the surface
// mirrors the water, which shows as bright shimmering bands far away
{
  const surf = new THREE.Mesh(
    new THREE.PlaneGeometry(500, 500, 1, 1).rotateX(Math.PI / 2), // faces down
    new THREE.ShaderMaterial({
      depthWrite: false, fog: false,
      uniforms: { uTime },
      vertexShader: `varying vec3 vW; void main(){ vW = (modelMatrix*vec4(position,1.0)).xyz; gl_Position = projectionMatrix*viewMatrix*vec4(vW,1.0); }`,
      fragmentShader: `uniform float uTime; varying vec3 vW;
        void main(){
          vec2 p = vW.xz; float t = uTime;
          vec2 g = vec2(0.0);
          g += vec2(0.8, 0.6) * cos(dot(p, vec2(0.8, 0.6)) * 0.9 + t * 0.9) * 0.9;
          g += vec2(-0.5, 0.86) * cos(dot(p, vec2(-0.5, 0.86)) * 1.7 - t * 1.2) * 0.55;
          g += vec2(0.2, -0.98) * cos(dot(p, vec2(0.2, -0.98)) * 3.1 + t * 1.6) * 0.3;
          g += vec2(-0.9, -0.3) * cos(dot(p, vec2(-0.9, -0.3)) * 5.3 - t * 2.1) * 0.18;
          vec3 n = normalize(vec3(g.x * 0.25, -1.0, g.y * 0.25));
          vec3 v = normalize(vW - cameraPosition);
          float dist = length(vW - cameraPosition);
          vec3 r = refract(v, n, 1.33);
          vec3 col;
          if (dot(r, r) < 0.001) {                     // total internal reflection
            float shimmer = pow(abs(g.x + g.y) * 0.5, 2.0);
            col = ${glsl(WATER.top)} * (0.95 + shimmer * 0.9);
          } else {
            col = ${glsl(WATER.top)} * 1.7 + vec3(1.0, 0.97, 0.88) * pow(max(dot(r, vec3(${SUN_DIR.toArray().map((x) => x.toFixed(4))})), 0.0), 60.0) * 6.0;
          }
          col = mix(col, ${glsl(WATER.top)} * 1.05, 1.0 - exp(-dist * 0.012));
          gl_FragColor = vec4(col, 1.0);
        }`
    })
  );
  surf.position.y = 12;
  surf.renderOrder = -1;
  scene.add(surf);
}

/* ---------- lights ---------- */
scene.add(new THREE.HemisphereLight(CONFIG.sky.color, CONFIG.sky.ground, CONFIG.sky.intensity));
const sun = new THREE.DirectionalLight(CONFIG.sun.color, CONFIG.sun.intensity);
sun.position.copy(SUN_DIR).multiplyScalar(20);
sun.castShadow = true;
sun.shadow.mapSize.setScalar(LOW ? 1024 : 2048);
Object.assign(sun.shadow.camera, { left: -9, right: 9, top: 9, bottom: -9, near: 1, far: 40 });
sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.03; sun.shadow.radius = 4;
scene.add(sun);
// reflections for wet and glossy surfaces: the water dome and a bright sun patch, baked once
{
  const env = new THREE.Scene();
  env.add(new THREE.Mesh(new THREE.SphereGeometry(10, 32, 16), sky.material));
  const sunPatch = new THREE.Mesh(new THREE.SphereGeometry(1.2, 16, 8), new THREE.MeshBasicMaterial({ color: WATER.top.clone().multiplyScalar(4) }));
  sunPatch.position.copy(SUN_DIR).multiplyScalar(8);
  env.add(sunPatch);
  const pm = new THREE.PMREMGenerator(renderer);
  scene.environment = pm.fromScene(env, 0.04).texture;
  scene.environmentIntensity = 0.55;
  pm.dispose();
}

/* ---------- seabed ---------- */
function groundHeight(x, z) {
  const d = Math.hypot(x, z);
  let h = (fbm(x * 0.05 + 10, z * 0.05, 4) - 0.5) * 1.6;
  h += Math.sin(x * 2.1 + fbm(x * 0.2, z * 0.2) * 4) * 0.025;            // sand ripples
  h += Math.max(0, d - 16) * 0.12 * fbm(x * 0.03, z * 0.03 + 5, 3) * 2;    // far ridges
  h *= THREE.MathUtils.smoothstep(d, 1.5, 7) * 0.8 + 0.2;                   // flatter around the sign
  return h;
}
const NOISE_GLSL = `
float sHash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float sNoise(vec2 p){ vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(sHash(i), sHash(i + vec2(1, 0)), u.x), mix(sHash(i + vec2(0, 1)), sHash(i + vec2(1, 1)), u.x), u.y); }
`;
{
  const seg = LOW ? 180 : 300;
  const geo = new THREE.PlaneGeometry(240, 240, seg, seg);
  geo.rotateX(-Math.PI / 2);
  const p = geo.attributes.position;
  for (let i = 0; i < p.count; i++) p.setY(i, groundHeight(p.getX(i), p.getZ(i)));
  geo.computeVertexNormals();
  const tex = canvasTex(512, 512, sandDraw);
  tex.repeat.set(70, 70);
  const bump = new THREE.CanvasTexture(tex.image); // same pattern, drawn once
  bump.wrapS = bump.wrapT = THREE.RepeatWrapping;
  bump.anisotropy = 8;
  bump.repeat.set(70, 70);
  // large light and dark patches, and current-blown ripples as procedural normal detail
  const sand = new THREE.Mesh(geo, withCaustics(new THREE.MeshStandardMaterial({
    map: tex, bumpMap: bump, bumpScale: 0.6, roughness: 0.94, color: '#b3a98f'
  }), 2.4, (sh) => {
    sh.fragmentShader = NOISE_GLSL + sh.fragmentShader
      .replace('#include <color_fragment>', `#include <color_fragment>
        float pn = sNoise(vCWorld.xz * 0.09) * 0.6 + sNoise(vCWorld.xz * 0.23 + 5.0) * 0.4;
        diffuseColor.rgb *= mix(0.62, 1.12, smoothstep(0.25, 0.75, pn));
        diffuseColor.rgb *= mix(vec3(1.0), vec3(0.8, 0.93, 0.76), smoothstep(0.5, 0.2, pn) * 0.6);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        {
          vec2 q = vCWorld.xz;
          float ph = q.x * 2.6 + q.y * 0.8 + sNoise(q * 0.35) * 3.5;
          float amp = 0.3 * smoothstep(0.25, 0.7, sNoise(q * 0.13 + 9.0)) * clamp(1.0 - fwidth(ph) * 0.6, 0.0, 1.0);
          vec2 grad = vec2(2.6, 0.8) * cos(ph) * (1.0 + 0.6 * sin(ph)) * amp; // a little sharper on the crests
          normal = normalize(normal + (viewMatrix * vec4(-grad.x, 0.0, -grad.y, 0.0)).xyz);
        }`);
  }));
  sand.receiveShadow = true;
  scene.add(sand);
}

/* ---------- rocks & distant arches ---------- */
function hash3(x, y, z) {
  let h = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(z | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}
function noise3(x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const s = (t) => t * t * (3 - 2 * t), u = s(x - xi), v = s(y - yi), w = s(z - zi);
  const L = (a, b, t) => a + (b - a) * t;
  const c = (dx, dy, dz) => hash3(xi + dx, yi + dy, zi + dz);
  return L(L(L(c(0, 0, 0), c(1, 0, 0), u), L(c(0, 1, 0), c(1, 1, 0), u), v),
           L(L(c(0, 0, 1), c(1, 0, 1), u), L(c(0, 1, 1), c(1, 1, 1), u), v), w);
}
function fbm3(x, y, z, oct = 4) {
  let s = 0, a = 0.5, f = 1;
  for (let i = 0; i < oct; i++) { s += a * noise3(x * f, y * f, z * f); f *= 2.03; a *= 0.5; }
  return s;
}
// vertex colours: dark undersides, algae on the tops, mottled in between
const ROCK = lin('#8b8a7c'), ALGAE = lin('#5d7f3a'), UNDER = lin('#2d3a37');
function paintRock(g, seed) {
  const p = g.attributes.position, n = g.attributes.normal, col = new Float32Array(p.count * 3), c = new THREE.Color();
  for (let i = 0; i < p.count; i++) {
    const ny = n.getY(i), x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    c.copy(ROCK).multiplyScalar(0.75 + noise3(x * 4 + seed, y * 4, z * 4) * 0.4);
    c.lerp(UNDER, THREE.MathUtils.smoothstep(-ny, 0.1, 0.8) * 0.85);
    c.lerp(ALGAE, THREE.MathUtils.smoothstep(ny, 0.45, 0.85) * (0.4 + 0.6 * noise3(x * 1.5, y * 1.5 + seed, z * 1.5)));
    col.set([c.r, c.g, c.b], i * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
}
const rockMat = withCaustics(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82 }), 1.1);
function makeRock(seed, detail = 4) {
  let g = new THREE.IcosahedronGeometry(1, detail);
  g.deleteAttribute('normal'); g.deleteAttribute('uv');
  g = mergeVertices(g);
  const p = g.attributes.position, v = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    const big = fbm3(v.x * 1.1 + seed, v.y * 1.1, v.z * 1.1 - seed, 3);
    const fine = Math.abs(noise3(v.x * 6 + seed, v.y * 6, v.z * 6) - 0.5);
    v.multiplyScalar(0.62 + big * 0.85 + fine * 0.08);
    if (v.y < -0.15) v.y = -0.15 + (v.y + 0.15) * 0.25; // flat base, sunk into the sand
    p.setXYZ(i, v.x, v.y, v.z);
  }
  g.computeVertexNormals();
  paintRock(g, seed);
  const m = new THREE.Mesh(g, rockMat);
  m.castShadow = m.receiveShadow = true;
  return m;
}
for (let i = 0; i < 34; i++) {
  const ang = rand() * Math.PI * 2, dist = 4.5 + rand() * 22;
  const x = Math.cos(ang) * dist, z = Math.sin(ang) * dist - 4;
  if (z > 1.5 || Math.hypot(x - 3.9, z + 1.2) < 3 || (Math.abs(x) < 3.5 && z > -4)) continue; // keep sign, clam and foreground clear
  const r = makeRock(i * 3.7, LOW ? (dist > 12 ? 3 : 4) : dist > 12 ? 4 : 5);
  const s = 0.35 + rand() * (dist > 12 ? 2.4 : 1.1);
  r.scale.set(s * (1 + rand() * 0.6), s * (0.5 + rand() * 0.6), s);
  r.rotation.y = rand() * 6.28;
  r.position.set(x, groundHeight(x, z) - 0.12 * r.scale.y, z);
  scene.add(r);
}
// distant rock arch + pillars for scale
{
  let g = new THREE.TorusGeometry(7, 1.6, 24, 90, Math.PI);
  g.deleteAttribute('normal'); g.deleteAttribute('uv');
  g = mergeVertices(g);
  const p = g.attributes.position, v = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    const n = fbm3(v.x * 0.3, v.y * 0.3, v.z * 0.3, 4);
    v.addScaledVector(v.clone().setZ(0).normalize(), (n - 0.5) * 2.2);
    v.z += (n - 0.5) * 1.5;
    p.setXYZ(i, v.x, v.y, v.z);
  }
  g.computeVertexNormals();
  paintRock(g, 3);
  const arch = new THREE.Mesh(g, rockMat);
  arch.position.set(-9, -1, -24);
  arch.rotation.y = 0.35;
  scene.add(arch);
  [[11, -20, 7], [15, -27, 11], [-21, -16, 6]].forEach(([x, z, h], i) => {
    const r = makeRock(50 + i, 4);
    r.scale.set(1.6, h, 1.8);
    r.position.set(x, groundHeight(x, z) + h * 0.35, z);
    scene.add(r);
  });
}

/* ---------- seagrass & kelp ---------- */
// thin tapered blades, instanced. No shared wave: each blade wanders on its own noise track at its
// own speed (never repeats), and gusts of current roll across the seabed and push whole patches
function swayMaterial(amount) {
  const m = new THREE.MeshStandardMaterial({ roughness: 0.55, side: THREE.DoubleSide });
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = uTime;
    sh.vertexShader = 'uniform float uTime;\n' + NOISE_GLSL + sh.vertexShader.replace('#include <project_vertex>', `
      vec4 mvPosition = instanceMatrix * vec4(transformed, 1.0);
      float kh = uv.y;
      vec3 ip = instanceMatrix[3].xyz;
      float id = float(gl_InstanceID);
      float h1 = sHash(vec2(id, 1.7)), h2 = sHash(vec2(id, 9.3));
      float sp = 0.1 + h1 * 0.18;                                   // each blade its own pace
      float tt = uTime * sp - kh * (0.35 + h2 * 0.4);                // the tip lags the base
      vec2 wander = vec2(sNoise(vec2(tt, h1 * 97.0)), sNoise(vec2(tt * 1.13, h2 * 61.0 + 13.0))) - 0.5;
      float flutter = sNoise(vec2(uTime * (0.5 + h2 * 0.4), id * 3.1)) - 0.5;
      float gust = sNoise(ip.xz * 0.16 - vec2(uTime * 0.14, uTime * 0.05)); // patches of current drifting through
      float bend = kh * kh * ${amount.toFixed(2)};
      mvPosition.x += (wander.x * 1.6 + flutter * 0.35 + gust * 0.9 - 0.25) * bend;
      mvPosition.z += (wander.y * 1.2 + flutter * 0.25) * bend;
      mvPosition = modelViewMatrix * mvPosition;
      gl_Position = projectionMatrix * mvPosition;`);
  };
  return m;
}
function blades(geo, mat, spots, palette) {
  const mesh = new THREE.InstancedMesh(geo, mat, spots.length);
  const d = new THREE.Object3D(), c = new THREE.Color();
  spots.forEach(([x, z, h, w], i) => {
    d.position.set(x, groundHeight(x, z) - 0.05, z);
    d.rotation.set((rand() - 0.5) * 0.25, rand() * 6.28, (rand() - 0.5) * 0.25);
    d.scale.set(w, h, w);
    d.updateMatrix();
    mesh.setMatrixAt(i, d.matrix);
    mesh.setColorAt(i, c.set(palette[(rand() * palette.length) | 0]).multiplyScalar(0.75 + rand() * 0.45));
  });
  mesh.frustumCulled = false; // the sway can push tips outside the bounds
  scene.add(mesh);
}
{
  // kelp: wide wavy fronds in tall clusters at the sides
  const frond = new THREE.PlaneGeometry(0.15, 1, 2, 28).translate(0, 0.5, 0);
  let p = frond.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const y = p.getY(i);
    p.setX(i, p.getX(i) * (1 - y * 0.6) * (1 + Math.sin(y * 22) * 0.14));
    p.setZ(i, Math.sin(y * 3) * 0.06 + Math.abs(p.getX(i)) * 0.4); // slight curl
  }
  frond.computeVertexNormals();
  const kelp = [];
  const cluster = (cx, cz, n, hMin, hMax, spread) => {
    for (let i = 0; i < n; i++) kelp.push([cx + (rand() - 0.5) * spread, cz + (rand() - 0.5) * spread, hMin + rand() * (hMax - hMin), 0.8 + rand() * 0.7]);
  };
  cluster(-6, -4, 16, 2.5, 6.5, 2.6);
  cluster(-10, -8, 16, 3, 8, 3.5);
  cluster(7.5, -5.5, 14, 2.5, 6, 2.8);
  cluster(11, -11, 14, 3, 8, 3.5);
  cluster(-3.8, -1.2, 6, 1, 2.2, 1.2);
  blades(frond, swayMaterial(0.55), kelp, ['#6f8a3c', '#7f913f', '#5b7a34', '#8a8a42']);

  // seagrass: ribbon-thin blades tapering to a point, in clumps all over the seabed
  const blade = new THREE.PlaneGeometry(0.05, 1, 1, 8).translate(0, 0.5, 0);
  p = blade.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const y = p.getY(i);
    p.setX(i, p.getX(i) * Math.pow(1 - y, 0.7));
    p.setZ(i, y * y * 0.18); // arches over
  }
  blade.computeVertexNormals();
  const grass = [];
  const clump = (cx, cz, n, hMin, hMax, spread) => {
    for (let i = 0; i < n; i++) {
      const a = rand() * 6.28, r = Math.sqrt(rand()) * spread;
      grass.push([cx + Math.cos(a) * r, cz + Math.sin(a) * r, hMin + rand() * (hMax - hMin), 0.7 + rand() * 0.8]);
    }
  };
  clump(0, 0, 34, 0.25, 0.75, 0.5);       // at the sign base
  clump(3.9, -1.2, 14, 0.15, 0.45, 1.3);   // around the clam (kept short)
  clump(-2.5, 2.2, 30, 0.3, 0.9, 0.9);
  clump(2.6, 2.6, 26, 0.25, 0.7, 0.8);
  clump(-6.5, 3.2, 24, 0.3, 0.8, 0.8);
  const per = LOW ? 12 : 20;
  for (let i = 0, made = 0; made < (LOW ? 22 : 42) && i < 400; i++) {
    const x = (rand() - 0.5) * 34, z = -20 + rand() * 25;
    if (Math.hypot(x - 3.9, z + 1.2) < 1.6 || Math.hypot(x + 4.4, z - 0.4) < 1.6 || Math.hypot(x, z) < 1.2) continue; // keep the clam, bottle and post clear
    clump(x, z, per, 0.2, 0.5 + rand() * 0.9, 0.3 + rand() * 0.5);
    made++;
  }
  blades(blade, swayMaterial(0.22), grass, ['#7fa04c', '#93b058', '#5f8c43', '#a4ad5c', '#6c9a5a']);
}

/* ---------- god rays ---------- */
// parallel shafts along the sunlight: additive open cones, soft at the silhouette, streaked with
// drifting noise, fading out at the surface, the seabed and right in front of the lens
{
  const spots = [[-7, -7, 1.2], [-5, -4, 0.9], [6, -6, 1.3], [8.5, -10, 1.0], [-12, -13, 1.4], [12, -15, 1.3], [-6, -17, 1.6], [6, -21, 1.8], [-1.5, -24, 1.3]]; // kept out from behind the sign
  const n = LOW ? 5 : spots.length, len = 18;
  const rays = new THREE.InstancedMesh(
    new THREE.CylinderGeometry(0.55, 1.5, len, 24, 1, true),
    new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false,
      uniforms: { uTime, uIntensity: { value: CONFIG.rays.intensity }, uColor: { value: WATER.top.clone().lerp(lin(CONFIG.sun.color), 0.4) } },
      vertexShader: `uniform float uTime; varying vec2 vUv; varying vec3 vN, vW; varying float vPhase;
        void main(){
          vUv = uv;
          vPhase = instanceMatrix[3].x * 0.37 + instanceMatrix[3].z * 0.21;
          vec4 w = modelMatrix * instanceMatrix * vec4(position, 1.0);
          w.x += sin(uTime * ${CONFIG.rays.drift.toFixed(3)} * 6.2831 + vPhase) * 1.2;
          vW = w.xyz;
          vN = normalize(mat3(modelMatrix * instanceMatrix) * normal);
          gl_Position = projectionMatrix * viewMatrix * w;
        }`,
      fragmentShader: `uniform float uTime, uIntensity; uniform vec3 uColor; varying vec2 vUv; varying vec3 vN, vW; varying float vPhase;
        void main(){
          vec3 v = cameraPosition - vW; float d = length(v);
          float edge = pow(abs(dot(vN, v / d)), 1.6);
          float a = vUv.x * 6.2831;
          float streak = 0.45 + 0.55 * (0.5 + 0.5 * sin(a * 5.0 + uTime * 0.21 + vPhase)) * (0.5 + 0.5 * sin(a * 2.0 - uTime * 0.13 + vPhase * 2.0));
          float fade = smoothstep(-0.8, 4.5, vW.y) * smoothstep(12.0, 7.0, vW.y);
          float pulse = 0.7 + 0.3 * sin(uTime * 0.3 + vPhase * 3.0);
          float near = smoothstep(3.0, 9.0, d) * exp(-d * 0.02);
          gl_FragColor = vec4(uColor, uIntensity * edge * streak * fade * pulse * near);
        }`
    }),
    n
  );
  const d = new THREE.Object3D();
  for (let i = 0; i < n; i++) {
    const [x, z, w] = spots[i];
    d.position.set(x, -1, z).addScaledVector(SUN_DIR, len / 2);
    d.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), SUN_DIR);
    d.scale.set(w, 1, w);
    d.updateMatrix();
    rays.setMatrixAt(i, d.matrix);
  }
  rays.frustumCulled = false;
  scene.add(rays);
}

/* ---------- signpost ---------- */
// the post is ~450px tall on screen, so half resolution looks the same
const woodPostTex = canvasTex(128, 512, woodDraw(false, true, 2));
// the planks show columns 102-533 of a 1024-wide pattern: draw just those
const woodPlankTex = canvasTex(432, 256, woodDraw(true, false, 1, 102));
woodPlankTex.repeat.set(430 / 432, 2);
woodPlankTex.offset.set(0.4 / 432, 0.5);
const sign = new THREE.Group();
sign.rotation.z = 0.025;
scene.add(sign);
{
  const post = new THREE.Mesh(
    new THREE.CylinderGeometry(0.13, 0.155, 4.5, 14, 20),
    withCaustics(new THREE.MeshStandardMaterial({ map: woodPostTex, bumpMap: woodPostTex, bumpScale: 2, roughness: 0.9 }), 0.9)
  );
  const p = post.geometry.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const n = 1 + (fbm(p.getY(i) * 1.5, Math.atan2(p.getZ(i), p.getX(i)) * 2) - 0.5) * 0.18;
    p.setX(i, p.getX(i) * n); p.setZ(i, p.getZ(i) * n);
  }
  post.geometry.computeVertexNormals();
  post.position.y = 2.0;
  post.castShadow = post.receiveShadow = true;
  sign.add(post);

  // lamp
  const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.17, 0.12, 16), new THREE.MeshStandardMaterial({ color: '#4a4436', metalness: 0.8, roughness: 0.55 }));
  collar.position.y = 4.28;
  sign.add(collar);
  const orb = new THREE.Mesh(new THREE.SphereGeometry(0.17, 32, 16), new THREE.MeshStandardMaterial({ color: '#ffcf6b', emissive: '#ffae3d', emissiveIntensity: 5 }));
  orb.position.y = 4.48;
  sign.add(orb);
  // a soft halo instead of a real point light: a light is computed for every lit pixel on
  // screen (the whole seabed), the halo only where it is drawn; bloom makes the orb shine
  const halo = new THREE.Sprite(new THREE.SpriteMaterial({
    map: canvasTex(64, 64, (g, w, h) => {
      const r = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
      r.addColorStop(0, 'rgba(255,190,90,0.9)');
      r.addColorStop(0.35, 'rgba(255,170,70,0.35)');
      r.addColorStop(1, 'rgba(255,160,60,0)');
      g.fillStyle = r;
      g.fillRect(0, 0, w, h);
    }),
    blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false
  }));
  halo.scale.setScalar(2.2);
  halo.position.y = 4.48;
  sign.add(halo);
  sign.userData.halo = halo;
  sign.userData.orb = orb;
}

async function makeLabel(text, w, h, color, font) {
  await document.fonts.load(font).catch(() => {});
  return canvasTex(w, h, (g) => {
    g.font = font; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillStyle = color; g.fillText(text, w / 2, h / 2 + 4);
    g.globalCompositeOperation = 'destination-out';
    for (let i = 0; i < 900; i++) { g.globalAlpha = rand() * 0.6; g.fillRect(rand() * w, rand() * h, 1 + rand() * 4, 1 + rand() * 3); }
  });
}

const planks = {};
const pickables = [];
const hullColor = new THREE.Color().setRGB(0.1, 2.2, 2.0); // HDR so it blooms
async function makePlank(choice, label, dir, y, tilt) {
  const L = 2.45, H = 0.5;
  const s = new THREE.Shape();
  s.moveTo(-0.12 * dir, -H / 2);
  s.lineTo((L - 0.38) * dir, -H / 2);
  s.lineTo(L * dir, 0);
  s.lineTo((L - 0.38) * dir, H / 2);
  s.lineTo(-0.12 * dir, H / 2);
  s.closePath();
  const geo = new THREE.ExtrudeGeometry(s, { depth: 0.08, bevelEnabled: true, bevelSize: 0.015, bevelThickness: 0.015, bevelSegments: 2 });
  const mat = withCaustics(new THREE.MeshStandardMaterial({ map: woodPlankTex, bumpMap: woodPlankTex, bumpScale: 2, roughness: 0.88, emissive: '#000000' }), 0.9);
  const plank = new THREE.Mesh(geo, mat);
  plank.castShadow = plank.receiveShadow = true;

  // outline hull for the holographic highlight
  geo.computeBoundingBox();
  const c = geo.boundingBox.getCenter(new THREE.Vector3());
  const hullGeo = geo.clone().translate(-c.x, -c.y, -c.z).scale(1.035, 1.16, 1.5).translate(c.x, c.y, c.z);
  const hull = new THREE.Mesh(hullGeo, new THREE.MeshBasicMaterial({ color: hullColor, side: THREE.BackSide, transparent: true, opacity: 0, depthWrite: false, fog: false }));

  const tex = await makeLabel(label, 1024, 180, '#fff3da', '700 104px "DM Sans", sans-serif');
  const text = new THREE.Mesh(new THREE.PlaneGeometry(2.0, 0.35), withCaustics(new THREE.MeshStandardMaterial({ map: tex, emissiveMap: tex, emissive: '#ffffff', emissiveIntensity: 0.4, transparent: true, roughness: 0.9, polygonOffset: true, polygonOffsetFactor: -2 }), 0.6));
  text.position.set(1.08 * dir, 0, 0.098);

  const g = new THREE.Group();
  g.add(plank, hull, text);
  g.position.set(0, y, 0.15);
  g.rotation.z = tilt;
  sign.add(g);

  [plank, text].forEach((m) => { m.userData.choice = choice; pickables.push(m); });
  planks[choice] = { mat, hull, glow: 0 };
}
await Promise.all([
  makePlank('surface', 'THE SURFACE', 1, 3.45, 0.19),
  makePlank('reef', 'THE REEF', -1, 2.7, -0.02),
  makePlank('abyss', 'THE ABYSS', 1, 1.95, -0.19)
]);

// barnacles on the post and plank roots
{
  const bg = new THREE.CylinderGeometry(0.014, 0.04, 0.035, 8);
  bg.translate(0, 0.017, 0);
  const bm = new THREE.InstancedMesh(bg, new THREE.MeshStandardMaterial({ color: '#8d9188', roughness: 1 }), 60);
  const d = new THREE.Object3D(), out = new THREE.Vector3();
  for (let i = 0; i < 60; i++) {
    const a = -Math.PI * 0.1 + rand() * Math.PI * 1.2;
    const y = Math.pow(rand(), 1.8) * 2.3;
    const r = 0.15;
    d.position.set(Math.cos(a) * r, y, Math.sin(a) * r);
    out.set(Math.cos(a) * 2, y, Math.sin(a) * 2);
    d.lookAt(out);
    d.rotateX(Math.PI / 2);
    d.scale.setScalar(0.4 + rand() * 0.6);
    d.updateMatrix();
    bm.setMatrixAt(i, d.matrix);
  }
  bm.castShadow = true;
  sign.add(bm);
}

/* ---------- clam & pearl ---------- */
const clam = new THREE.Group();
clam.position.set(3.9, groundHeight(3.9, -1.2) + 0.14, -1.2);
clam.rotation.y = -0.5;
clam.scale.setScalar(1.2);
scene.add(clam);
let topShell, pearl, pearlLight;
{
  const shellGeo = (top) => {
    const g = new THREE.SphereGeometry(0.85, 144, 48, 0, Math.PI * 2, top ? 0 : Math.PI / 2, Math.PI / 2);
    const p = g.attributes.position, col = new Float32Array(p.count * 3), c = new THREE.Color();
    const rim = lin('#c9a28e'), base = lin('#7d5a52');
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
      const polar = Math.acos(Math.min(1, Math.abs(y) / 0.85)); // 0 at the shell's crown, pi/2 at the rim
      const rings = 1 + Math.sin(polar * 46) * 0.005 * polar;   // growth lines
      const ridge = 1 + Math.abs(Math.sin(Math.atan2(z, x) * 11)) * 0.06 * Math.min(1, Math.abs(y) * 3);
      const scallop = 1 + Math.sin(Math.atan2(z, x) * 11) * 0.03 * (1 - Math.abs(y) / 0.85);
      p.setXYZ(i, x * ridge * scallop * rings, y * 0.42, z * ridge * 0.85 * rings);
      c.copy(base).lerp(rim, Math.pow(polar / 1.5708, 2)).multiplyScalar(0.9 + Math.sin(polar * 23) * 0.1);
      col.set([c.r, c.g, c.b], i * 3);
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.computeVertexNormals();
    return g;
  };
  const outer = withCaustics(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.6, clearcoat: 0.35, clearcoatRoughness: 0.4 }), 1); // wet
  const nacre = new THREE.MeshPhysicalMaterial({ color: '#e2cfc8', roughness: 0.25, iridescence: 1, iridescenceIOR: 1.5, iridescenceThicknessRange: [250, 700], side: THREE.BackSide });

  const lower = new THREE.Group();
  const lo = new THREE.Mesh(shellGeo(false), outer);
  const li = new THREE.Mesh(shellGeo(false), nacre); li.scale.setScalar(0.97);
  lo.castShadow = true;
  lower.add(lo, li);
  clam.add(lower);

  topShell = new THREE.Group();
  topShell.position.z = -0.72; // hinge at the back
  const to = new THREE.Mesh(shellGeo(true), outer);
  const ti = new THREE.Mesh(shellGeo(true), nacre); ti.scale.setScalar(0.97);
  to.position.z = ti.position.z = 0.72;
  to.castShadow = true;
  topShell.add(to, ti);
  topShell.rotation.x = -0.95;
  clam.add(topShell);

  pearl = new THREE.Mesh(
    new THREE.SphereGeometry(0.34, 64, 32),
    // soft iridescent sheen: thin-film iridescence plus a pink sheen at the edges
    new THREE.MeshPhysicalMaterial({
      color: '#fff6ee', roughness: 0.22, clearcoat: 1, clearcoatRoughness: 0.08,
      iridescence: 1, iridescenceIOR: 1.6, iridescenceThicknessRange: [220, 620],
      sheen: 1, sheenColor: '#ffd3ec', sheenRoughness: 0.35,
      emissive: '#7fe6ff', emissiveIntensity: 0.8
    })
  );
  pearl.position.set(0, 0.3, 0.05);
  clam.add(pearl);
  pearlLight = new THREE.PointLight('#9ff4ff', 2.5, 4, 2);
  pearlLight.position.set(0, 0.5, 0.2);
  clam.add(pearlLight);

  const labelTex = await makeLabel('RESUME', 512, 160, '#06303e', '700 92px "DM Sans", sans-serif');
  const label = new THREE.Sprite(new THREE.SpriteMaterial({ map: labelTex, transparent: true, depthTest: false }));
  label.scale.set(0.6, 0.19, 1);
  label.renderOrder = 5;
  label.position.set(0, 0.3, 0.4);
  clam.add(label);

  [lo, to, pearl, label].forEach((m) => { m.userData.resume = true; pickables.push(m); });
}

/* ---------- message in a bottle (leads to the contact page) ---------- */
const bottle = new THREE.Group();
let bottleNote;
{
  // a lathe profile: base, body, shoulder, neck, lip
  const profile = [[0, 0], [0.16, 0], [0.2, 0.04], [0.21, 0.12], [0.21, 0.5], [0.19, 0.58], [0.12, 0.66], [0.075, 0.72], [0.068, 0.86], [0.08, 0.89], [0.074, 0.93], [0, 0.93]]
    .map(([x, y]) => new THREE.Vector2(x, y));
  // real refraction on capable devices (one extra render of the opaque scene while the bottle is on screen)
  // green bottle glass with a bright rim where it turns away from the eye, so its outline reads
  // clearly against the sand; real refraction on capable devices
  const rim = (m) => {
    m.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader.replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        float edge = 1.0 - abs(dot(normal, normalize(vViewPosition)));
        totalEmissiveRadiance += vec3(0.55, 1.0, 0.85) * pow(edge, 2.5) * 0.9;`);
    };
    return m;
  };
  const glass = new THREE.Mesh(new THREE.LatheGeometry(new THREE.SplineCurve(profile).getPoints(60), 64), rim(LOW
    ? new THREE.MeshStandardMaterial({ color: '#6fd3a4', roughness: 0.05, metalness: 0.1, transparent: true, opacity: 0.55, depthWrite: false })
    : new THREE.MeshPhysicalMaterial({ color: '#bff2d8', roughness: 0, transmission: 1, thickness: 0.12, ior: 1.5, attenuationColor: '#6fd0a0', attenuationDistance: 1.6, clearcoat: 1, clearcoatRoughness: 0, specularIntensity: 1, envMapIntensity: 2.2 })));
  bottleNote = new THREE.Mesh(new THREE.CylinderGeometry(0.072, 0.072, 0.44, 16), new THREE.MeshStandardMaterial({ color: '#f6e6bf', roughness: 0.8, emissive: '#ffcf80', emissiveIntensity: 0.4 }));
  bottleNote.position.y = 0.32;
  const ribbon = new THREE.Mesh(new THREE.CylinderGeometry(0.076, 0.076, 0.045, 16), new THREE.MeshStandardMaterial({ color: '#c8463e', roughness: 0.7 }));
  ribbon.position.y = 0.32;
  const cork = new THREE.Mesh(new THREE.CylinderGeometry(0.062, 0.056, 0.12, 12), new THREE.MeshStandardMaterial({ color: '#8a5a33', roughness: 0.95 }));
  cork.position.y = 0.97;
  bottle.add(bottleNote, ribbon, cork, glass);
  bottle.rotation.set(0.12, 0.55, -Math.PI / 2 + 0.08); // on its side, neck towards the sign, half in the sand
  bottle.scale.setScalar(1.9);
  bottle.position.set(-4.4, groundHeight(-4.4, 0.4) + 0.31, 0.4); // same spot, a little bigger, still half in the sand
  scene.add(bottle);
  [glass, bottleNote, cork].forEach((m) => { m.castShadow = m !== glass; m.userData.bottle = true; pickables.push(m); });
}

/* ---------- marine snow (3 depth layers, near one as bokeh) ---------- */
function snowLayer(count, box, size, soft, opacity) {
  const pos = new Float32Array(count * 3), seed = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    pos[i * 3] = box[0] + rand() * (box[1] - box[0]);
    pos[i * 3 + 1] = rand() * 20;
    pos[i * 3 + 2] = box[2] + rand() * (box[3] - box[2]);
    seed[i] = rand();
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
  const m = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
    uniforms: { uTime, uSize: { value: size }, uPR: { value: renderer.getPixelRatio() }, uSoft: { value: soft }, uOpacity: { value: opacity } },
    vertexShader: `uniform float uTime, uSize, uPR; attribute float aSeed; varying float vA;
      void main(){
        vec3 p = position;
        p.y = mod(p.y - uTime*(0.04 + aSeed*0.07), 20.0) - 5.0;
        p.x += sin(uTime*0.25 + aSeed*30.0) * 0.35;
        p.z += cos(uTime*0.2 + aSeed*17.0) * 0.25;
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        float d = -mv.z;
        gl_PointSize = uSize * uPR * (0.5 + aSeed) * (10.0 / d);
        vA = exp(-pow(d * 0.045, 2.0)) * smoothstep(0.4, 1.5, d) * (0.4 + 0.6 * aSeed);
        vA *= 1.0 + 2.5 * smoothstep(0.97, 1.0, sin(uTime * (0.5 + aSeed) + aSeed * 60.0)); // now and then a flake catches the light
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `uniform float uSoft, uOpacity; varying float vA;
      void main(){
        float r = length(gl_PointCoord - 0.5);
        float a = 1.0 - smoothstep(0.5 * uSoft, 0.5, r);
        gl_FragColor = vec4(vec3(0.75, 0.95, 1.0), a * vA * uOpacity);
      }`
  });
  const pts = new THREE.Points(g, m);
  pts.frustumCulled = false;
  scene.add(pts);
  return m;
}
const snowMats = [
  snowLayer(LOW ? 1000 : 2200, [-28, 28, -35, 3], 3.2, 0.2, 0.75),
  snowLayer(LOW ? 250 : 500, [-9, 9, -1, 6], 5, 0.25, 0.6),
  snowLayer(45, [-5, 5, 6, 8.8], 70, 0.0, 0.07)   // out-of-focus bokeh right in front of the lens
];

/* ---------- a school of fish in the background ---------- */
// instanced; the school's centre loops slowly behind the sign, each fish keeps its own place in it
const school = (() => {
  const n = LOW ? 14 : 28;
  const body = new THREE.SphereGeometry(1, 14, 10).scale(0.035, 0.06, 0.18);
  const tail = new THREE.ConeGeometry(0.055, 0.11, 4).rotateX(-Math.PI / 2).scale(0.25, 1, 1).translate(0, 0, -0.22);
  const mat = new THREE.MeshStandardMaterial({ color: '#5d747a', metalness: 0.4, roughness: 0.4 });
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = uTime;
    sh.vertexShader = 'uniform float uTime;\n' + sh.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
      transformed.x += sin(uTime * 15.0 + float(gl_InstanceID) * 1.7 + transformed.z * 14.0) * max(0.0, -transformed.z - 0.02) * 0.35;`);
  };
  const mesh = new THREE.InstancedMesh(mergeGeometries([body, tail]), mat, n);
  const offs = [], c = new THREE.Color();
  for (let i = 0; i < n; i++) {
    offs.push([(rand() - 0.5) * 3.2, (rand() - 0.5) * 1.1, (rand() - 0.5) * 1.8, rand() * 6.28, 1.5 + rand() * 0.7]);
    mesh.setColorAt(i, c.setScalar(0.8 + rand() * 0.4));
  }
  mesh.frustumCulled = false;
  scene.add(mesh);
  const d = new THREE.Object3D(), ctr = new THREE.Vector3(), head = new THREE.Vector3(), p = new THREE.Vector3();
  const path = (t, v) => v.set(Math.sin(t * 0.12) * 13, 2.2 + Math.sin(t * 0.23) * 0.6, -9.5 + Math.cos(t * 0.12) * 2.5);
  return (t) => {
    path(t, ctr);
    path(t + 0.2, head).sub(ctr).normalize();
    offs.forEach(([x, y, z, ph, s], i) => {
      d.position.set(x + Math.sin(t * 0.6 + ph) * 0.25, y + Math.sin(t * 0.8 + ph * 2) * 0.12, z + Math.cos(t * 0.5 + ph) * 0.25).add(ctr);
      d.lookAt(p.copy(d.position).add(head).addScaledVector(d.up, Math.sin(t * 0.8 + ph * 2) * 0.05)); // nose follows its own bob
      d.scale.setScalar(s);
      d.updateMatrix();
      mesh.setMatrixAt(i, d.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
  };
})();

/* ---------- bubbles from the clam, a few every few seconds ---------- */
{
  const n = LOW ? 10 : 18;
  const seed = new Float32Array(n).map(() => rand());
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  g.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
  const origin = clam.localToWorld(new THREE.Vector3(0.05, 0.55, 0.15));
  const pts = new THREE.Points(g, new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
    uniforms: { uTime, uPR: { value: renderer.getPixelRatio() }, uOrigin: { value: origin } },
    vertexShader: `uniform float uTime, uPR; uniform vec3 uOrigin; attribute float aSeed; varying float vA;
      void main(){
        float t = mod(uTime, 9.0) - aSeed * 1.6;          // a burst every 9 s, spread over ~1.6 s
        float rise = t * (0.55 + aSeed * 0.35) + t * t * 0.08;
        vec3 p = uOrigin + vec3(sin(t * 5.0 + aSeed * 20.0) * 0.05 * t + (aSeed - 0.5) * 0.15, rise, cos(t * 4.0 + aSeed * 13.0) * 0.04 * t);
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_PointSize = (2.5 + aSeed * 3.5) * (1.0 + t * 0.08) * uPR * (10.0 / -mv.z);
        vA = step(0.0, t) * smoothstep(0.0, 0.2, t) * (1.0 - smoothstep(3.5, 5.0, t));
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `varying float vA;
      void main(){
        vec2 q = gl_PointCoord - 0.5; float r = length(q);
        float ring = smoothstep(0.5, 0.42, r) * (0.25 + 0.75 * smoothstep(0.28, 0.44, r));
        float glint = smoothstep(0.14, 0.0, length(q - vec2(-0.15, -0.15)));
        gl_FragColor = vec4(vec3(0.85, 1.0, 1.0), (ring * 0.6 + glint) * vA);
      }`
  }));
  pts.frustumCulled = false;
  scene.add(pts);
}

/* ---------- something big, far away ---------- */
// a smooth silhouette: lathed body, curved fins and a crescent tail that sweeps slowly
const giant = new THREE.Group();
{
  // one flat colour, opaque, so overlapping parts don't show seams (it reads like the old 45% shadow)
  const mat = new THREE.MeshBasicMaterial({ color: WATER.far.clone().multiplyScalar(0.8), fog: false, side: THREE.DoubleSide });
  const profile = [[0, -11.6], [0.3, -11], [0.55, -8], [1.1, -4], [1.6, 0], [1.65, 3], [1.35, 6], [0.8, 8.2], [0, 9.3]].map(([r, y]) => new THREE.Vector2(r, y));
  const body = new THREE.Mesh(new THREE.LatheGeometry(new THREE.SplineCurve(profile).getPoints(64), 40).rotateZ(-Math.PI / 2).scale(1, 1, 0.7), mat);
  const fin = (pts) => {
    const sh = new THREE.Shape(); sh.moveTo(...pts[0]);
    for (let k = 1; k < pts.length; k += 2) sh.quadraticCurveTo(...pts[k], ...pts[k + 1]);
    return new THREE.ShapeGeometry(sh, 24);
  };
  const tail = new THREE.Group();
  tail.add(new THREE.Mesh(fin([[0.4, 0], [-1.5, 1.5], [-3.4, 3.8], [-2.0, 1.3], [-1.6, 0], [-2.0, -1.1], [-3.0, -3.0], [-1.3, -1.2], [0.4, 0]]), mat));
  tail.position.x = -11.2;
  const dorsal = new THREE.Mesh(fin([[1.4, 0], [0.6, 1.6], [-0.8, 2.5], [-0.5, 1.0], [-1.6, 0], [0, 0], [1.4, 0]]), mat);
  dorsal.position.set(1.0, 1.3, 0);
  const pecGeo = fin([[1.0, 0], [0.5, 1.8], [-0.9, 3.0], [-0.4, 1.2], [-1.0, 0], [0, 0], [1.0, 0]]);
  const pecL = new THREE.Mesh(pecGeo, mat), pecR = new THREE.Mesh(pecGeo, mat);
  pecL.position.set(3, -0.8, 0.8); pecL.rotation.x = Math.PI - 0.7;
  pecR.position.set(3, -0.8, -0.8); pecR.rotation.x = Math.PI + 0.7;
  giant.add(body, tail, dorsal, pecL, pecR);
  giant.userData.tail = tail;
  giant.position.set(-200, 9, -70);
  scene.add(giant);
}

/* ---------- post-processing ---------- */
const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), CONFIG.bloom.strength, CONFIG.bloom.radius, CONFIG.bloom.threshold);
composer.addPass(bloom);
composer.addPass(new OutputPass()); // tone mapping + sRGB; the lens pass below works on display colours
const G = CONFIG.grade;
const lens = new ShaderPass({
  uniforms: { tDiffuse: { value: null }, uTime: { value: 0 }, uRes: { value: new THREE.Vector2(1, 1) } },
  vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
  fragmentShader: `uniform sampler2D tDiffuse; uniform float uTime; uniform vec2 uRes; varying vec2 vUv;
    float rnd(vec2 c){ return fract(sin(dot(c, vec2(12.9898, 78.233))) * 43758.5453); }
    void main(){
      vec2 uv = vUv + vec2(sin(vUv.y * 23.0 + uTime * 1.3), cos(vUv.x * 19.0 + uTime * 1.1)) * ${G.wobble.toFixed(5)}; // looking through water
      vec2 d = uv - 0.5; float r2 = dot(d, d);
      float ca = ${G.aberration.toFixed(4)} * r2 * 4.0;
      vec3 col = vec3(texture2D(tDiffuse, uv + d * ca).r, texture2D(tDiffuse, uv).g, texture2D(tDiffuse, uv - d * ca).b);
      float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(vec3(l), col, ${G.saturation.toFixed(3)});
      col *= 1.0 - ${G.vignette.toFixed(3)} * smoothstep(0.12, 0.6, r2);
      col += (rnd(vUv * uRes + fract(uTime) * 91.7) - 0.5) * ${G.grain.toFixed(4)};
      gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    }`
});
composer.addPass(lens);

/* ---------- interaction ---------- */
let selected = 'surface', hovered = null, hoverResume = false, hoverBottle = false;
const mobile = matchMedia('(max-width: 780px)'); // same breakpoint as the stacked cards
const resumeLink = document.querySelector('.resume-skip'), pearlPos = new THREE.Vector3();
const bottleLink = document.querySelector('.bottle-msg'), bottlePos = new THREE.Vector3();
const hudPanel = document.querySelector('.hud-dialogue-wrap');
// the dive into the bottle on the way to the contact page
let zoomStart = 0;
const tmpUp = new THREE.Vector3(), tmpLook = new THREE.Vector3();
const zoomFrom = new THREE.Vector3(), zoomTo = new THREE.Vector3(), zoomLook = new THREE.Vector3();
portal.zoomBottle = () => { zoomStart = performance.now(); };
portal.resetZoom = () => { zoomStart = 0; };
portal.onChange = (key) => { selected = key; };
const ray = new THREE.Raycaster(), ptr = new THREE.Vector2(9, 9), look = new THREE.Vector2();
let ptrMoved = true, pickTick = 0;
canvas.addEventListener('pointermove', (e) => {
  ptr.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
  look.copy(ptr);
  ptrMoved = true;
});
canvas.addEventListener('pointerleave', () => { ptr.set(9, 9); ptrMoved = true; });
canvas.addEventListener('click', (e) => {
  // pick at the click itself: a tap on a touch screen has no hover before it
  ptr.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
  pick();
  if (hovered) portal.selectChoice?.(hovered, true);
  else if (hoverResume) portal.openResume?.();
  else if (hoverBottle) portal.travel ? portal.travel('shore') : (location.href = bottleLink.href);
});
function pick() {
  ray.setFromCamera(ptr, camera);
  const hit = ray.intersectObjects(pickables, false)[0];
  const ch = mobile.matches ? null : hit?.object.userData.choice || null;
  const rs = !!hit?.object.userData.resume;
  const bt = !!hit?.object.userData.bottle;
  if (ch !== hovered && ch) portal.selectChoice?.(ch, false);
  hovered = ch; hoverResume = rs; hoverBottle = bt;
  canvas.style.cursor = ch || rs || bt ? 'pointer' : '';
}

/* ---------- resize ---------- */
function resize() {
  const w = innerWidth, h = innerHeight, a = w / h;
  renderer.setSize(w, h, false);
  composer.setSize(w, h);
  if (LOW) bloom.setSize(w / 2, h / 2);
  lens.uniforms.uRes.value.set(w, h);
  camera.aspect = a;
  camBase.z = a < 1.35 ? Math.min(22, 10 * 1.35 / a) : 10;
  camTarget.y = a < 0.8 ? -2.8 : 0.95; // portrait: lift the sign above the stacked dialogue cards
  camera.updateProjectionMatrix();
  if (!MOTION && canvas.classList.contains('is-ready')) frame(14);
}
addEventListener('resize', resize);
// with reduced motion there is no render loop: redraw so the pearl reacts to keyboard focus
['focus', 'blur'].forEach((ev) => [resumeLink, bottleLink].forEach((l) => l.addEventListener(ev, () => { if (!MOTION) frame(14); })));

/* ---------- loop ---------- */
const clock = new THREE.Clock();
const camLook = new THREE.Vector2();
function frame(t) {
  uTime.value = t;
  lens.uniforms.uTime.value = t;

  camLook.lerp(look, 0.04);
  camera.position.set(
    camBase.x + camLook.x * 0.55 + Math.sin(t * 0.31) * 0.14,
    camBase.y + camLook.y * 0.28 + Math.sin(t * 0.47) * 0.09,
    camBase.z
  );
  camera.lookAt(camTarget.x + camLook.x * 0.2, camTarget.y + Math.sin(t * 0.4) * 0.04, camTarget.z);
  if (zoomStart) { // dive towards the bottle's middle, speeding up
    const p = Math.min(1, (performance.now() - zoomStart) / 1150), k = p * p * p;
    bottle.localToWorld(zoomLook.set(0, 0.45, 0));
    zoomFrom.copy(camera.position);
    zoomTo.copy(zoomLook).add(tmpUp.set(0.15, 0.25, 0.5));
    camera.position.lerpVectors(zoomFrom, zoomTo, k);
    camera.lookAt(tmpLook.set(camTarget.x, camTarget.y, camTarget.z).lerp(zoomLook, Math.min(1, p * 1.6)));
  }

  sign.visible = !mobile.matches;
  sign.userData.halo.material.opacity = 0.85 + Math.sin(t * 2.1) * 0.15;
  sign.userData.orb.material.emissiveIntensity = 4.5 + Math.sin(t * 2.1) * 1;

  // what's under the pointer: when it moves, and every 10th frame for the camera's sway
  if (ptrMoved || ++pickTick % 10 === 0) { pick(); ptrMoved = false; }
  for (const k in planks) {
    const p = planks[k];
    const target = mobile.matches ? 0 : k === hovered ? 1 : k === selected ? 0.75 : 0;
    p.glow += (target - p.glow) * 0.12;
    p.hull.material.opacity = p.glow * 0.85;
    p.hull.visible = p.glow > 0.01; // invisible outlines still cost a draw: skip them
    p.mat.emissive.setRGB(0.005 * p.glow, 0.05 * p.glow, 0.045 * p.glow);
  }
  // keyboard focus on the resume link opens the clam too, with the focus ring drawn on the pearl
  const resumeFocused = document.activeElement === resumeLink;
  if (resumeFocused) {
    pearl.getWorldPosition(pearlPos).project(camera);
    const onScreen = Math.abs(pearlPos.x) < 1 && Math.abs(pearlPos.y) < 1;
    resumeLink.classList.toggle('on-pearl', onScreen);
    resumeLink.style.setProperty('--px', ((pearlPos.x + 1) / 2) * innerWidth + 'px');
    resumeLink.style.setProperty('--py', ((1 - pearlPos.y) / 2) * innerHeight + 'px');
  }
  const resumeLit = hoverResume || resumeFocused;
  topShell.rotation.x += ((resumeLit ? -1.12 : -0.95) - topShell.rotation.x) * 0.08;
  pearl.material.emissiveIntensity += ((resumeLit ? 1.8 : 0.75 + Math.sin(t * 1.6) * 0.12) - pearl.material.emissiveIntensity) * 0.1;
  pearlLight.intensity = 0.4 + pearl.material.emissiveIntensity * 0.6;

  // the bottle rocks in the current; hovering it (or tabbing to its link) lights the note
  // and pops up the pixel speech bubble above it
  bottle.rotation.x = 0.12 + Math.sin(t * 0.9) * 0.05;
  const bottleFocused = document.activeElement === bottleLink;
  const bottleLit = hoverBottle || bottleFocused;
  bottleNote.material.emissiveIntensity += ((bottleLit ? 1.0 : 0.4) - bottleNote.material.emissiveIntensity) * 0.12;
  // the speech bubble always hangs over the bottle while the bottle is on screen
  bottle.getWorldPosition(bottlePos);
  bottlePos.x += 0.7; bottlePos.y += 0.45;
  bottlePos.project(camera);
  const bx = ((bottlePos.x + 1) / 2) * innerWidth, by = ((1 - bottlePos.y) / 2) * innerHeight;
  const hud = hudPanel.getBoundingClientRect(); // short windows put the bottle behind the panel: no bubble on top of the cards
  const behindHud = bx > hud.left - 20 && bx < hud.right + 20 && by > hud.top - 70;
  bottleLink.classList.toggle('is-shown', Math.abs(bottlePos.x) < 0.95 && Math.abs(bottlePos.y) < 0.95 && !zoomStart && !behindHud);
  bottleLink.style.setProperty('--bx', bx + 'px');
  bottleLink.style.setProperty('--by', by + 'px');

  school(t);
  const cycle = (t % 48) / 30;          // drifts past every 48 s, takes 30 s
  giant.position.x = cycle <= 1 ? -110 + cycle * 220 : -300;
  giant.position.y = 9 + Math.sin(t * 0.15) * 1.5;
  giant.userData.tail.rotation.y = Math.sin(t * 0.9) * 0.3;

  composer.render();
}

resize();
sign.visible = !mobile.matches; // set before compiling so phones compile without the sign's lamp light
await renderer.compileAsync(scene, camera); // compile shaders without freezing the page
frame(MOTION ? 6 : 14); // first frame: uploads textures and sets up the effects, while "AMY CUI" holds still
portal.resolveScene();
canvas.classList.add('is-ready');
await portal.revealed;
const loop = () => { if (!portal.paused) frame(clock.getElapsedTime() + 6); };
if (MOTION) renderer.setAnimationLoop(loop);
// hidden tab: stop drawing (the clock keeps running; every motion here is periodic)
document.addEventListener('visibilitychange', () => { if (MOTION) renderer.setAnimationLoop(document.hidden ? null : loop); });
