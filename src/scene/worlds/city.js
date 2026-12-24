import { AdditiveBlending, BackSide, Group, Mesh, ShaderMaterial, SphereGeometry, TorusGeometry } from 'three';
import { LIGHT, NOISE, PLANET_VERT, color, fbmDefine, sphereSegments } from './common.js';

/** 雨燕·夜上海：太空里看到的夜城（江面分开暖金与冰蓝两岸）+ 边缘一线晨光 + 一道分叉的燕尾光迹 */
const PLANET_FRAG = /* glsl */ `
uniform float uTime;
uniform float uHover;
uniform float uDim;
uniform vec3 uLightDir;
uniform vec3 uWarm;
uniform vec3 uCool;
uniform vec3 uNeon;
uniform vec3 uDawn;
uniform vec2 uDawnDir;
varying vec3 vObj;
varying vec3 vNw;
varying vec3 vPw;
${NOISE}
${LIGHT}
/** 柔光灯点：x = 亮度，y = 霓虹色占比。灯点小于像素时过渡到平均亮度，远看不闪烁 */
vec2 cityLights(vec3 p, float scale) {
  vec3 q = p * scale;
  float px = length(fwidth(q));
  vec3 ip = floor(q - 0.5);
  float sum = 0.0;
  float neon = 0.0;
  for (int k = 0; k <= 1; k++)
  for (int j = 0; j <= 1; j++)
  for (int i = 0; i <= 1; i++) {
    vec3 c = ip + vec3(float(i), float(j), float(k));
    vec3 h = hash33(c);
    vec3 d = q - (c + 0.5 + (h - 0.5) * 0.6);
    float g = exp(-dot(d, d) * 22.0) * (0.25 + 1.5 * h.x * h.x);
    sum += g;
    neon += g * step(0.72, h.z);
  }
  neon /= max(sum, 1e-4);
  float far = smoothstep(0.3, 0.85, px);
  return vec2(mix(sum, 0.045, far), mix(neon, 0.28, far));
}
void main() {
  vec3 p = vObj;
  vec3 n = normalize(vNw);
  vec3 v = normalize(cameraPosition - vPw);
  float diff = wrapDiffuse(n, uLightDir, 0.25);

  // 江面：一条蜿蜒的暗带，river 的正负号就是两岸
  float bend = snoise(p * vec3(1.1, 1.9, 1.1) + 3.7) * 0.2 + snoise(p * 4.2) * 0.045;
  float river = dot(p, vec3(0.94, 0.3, 0.16)) + bend;
  float water = 1.0 - smoothstep(0.035, 0.06, abs(river));
  float bank = exp(-pow(max(abs(river) - 0.05, 0.0) * 5.5, 2.0));
  float east = smoothstep(-0.03, 0.03, river);

  // 城区疏密：沿江最密，向外成片散开
  float sprawl = smoothstep(-0.25, 0.6, fbm(p * 2.3 + 11.0));
  float urban = clamp(sprawl * 0.75 + bank * 0.7, 0.0, 1.0) * (1.0 - water);

  vec2 lit = cityLights(p, 13.0) * vec2(0.9, 1.0);
#ifndef CITY_LOW
  vec2 fine = cityLights(p, 30.0);
  lit = vec2(lit.x + fine.x * 1.1, mix(lit.y, fine.y, 0.5));
#endif
  // 主干道：几条柔和的光脉
  float vein = 1.0 - abs(snoise(p * 3.4 + 21.0));
  float road = smoothstep(0.93, 1.0, vein) * 0.22;

  vec3 bankCol = mix(uWarm, mix(uCool, uNeon, lit.y * 0.7), east);
  vec3 ground = mix(vec3(0.008, 0.012, 0.03), vec3(0.03, 0.042, 0.085), sprawl);
  vec3 col = ground * (0.35 + 0.95 * diff);
  col += bankCol * (lit.x * 1.9 + road + 0.07) * urban * urban * (0.55 + 0.45 * diff) * (1.0 + 0.45 * uHover);
  // 江面倒映两岸的灯光
  col += mix(uWarm, uCool, smoothstep(-0.05, 0.05, river)) * water * smoothstep(0.0, 0.06, abs(river)) * 0.09;

  // 晨光：太阳在星球背后，只照亮朝向它的那一小段边缘
  float fres = fresnelTerm(n, v, 1.0);
  vec3 nv = mat3(viewMatrix) * n;
  float toward = dot(normalize(nv.xy + 1e-5), uDawnDir);
  float arc = smoothstep(0.35 - 0.45 * uHover, 1.0, toward);
  float wide = 5.0 - 1.8 * uHover;
  col += uDawn * arc * (pow(fres, wide) * 1.5 + pow(fres, wide * 3.0) * 1.3);
  col += uCool * pow(fres, 3.4) * 0.16 * (1.0 - arc);

  col *= mix(1.0, 0.28, uDim);
  gl_FragColor = vec4(col, 1.0);
}
`;

/** 晨光在大气里的外晕（星球轮廓之外的那一圈） */
const DAWN_VERT = /* glsl */ `
varying vec3 vNv;
varying vec3 vPv;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vPv = mv.xyz;
  vNv = normalize(normalMatrix * normal);
  gl_Position = projectionMatrix * mv;
}
`;

const DAWN_FRAG = /* glsl */ `
uniform vec3 uDawn;
uniform vec2 uDawnDir;
uniform float uHover;
uniform float uDim;
varying vec3 vNv;
varying vec3 vPv;
void main() {
  vec3 n = normalize(vNv);
  float d = dot(n, normalize(vPv));
  float glow = pow(clamp(d / 0.5, 0.0, 1.0), 6.0);
  float arc = smoothstep(0.4 - 0.45 * uHover, 1.0, dot(normalize(n.xy + 1e-5), uDawnDir));
  gl_FragColor = vec4(uDawn * glow * arc * (0.6 + 0.4 * uHover) * mix(1.0, 0.22, uDim), 1.0);
}
`;

/** 光迹：头部最亮，向后淡出（收细和分叉在 swallowStrand 里做进几何体） */
const TRAIL_VERT = /* glsl */ `
varying float vU;
void main() {
  vU = uv.x;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const TRAIL_FRAG = /* glsl */ `
uniform vec3 uCool;
uniform float uHover;
uniform float uDim;
varying float vU;
void main() {
  float head = pow(clamp(vU, 0.0, 1.0), 2.6);
  vec3 col = mix(uCool, vec3(1.0), smoothstep(0.8, 1.0, vU) * 0.6) * head * (1.3 + 1.4 * uHover);
  gl_FragColor = vec4(col * mix(1.0, 0.25, uDim), 1.0);
}
`;

/** 燕尾的一股：头部收尖，向后逐渐变细；两股在头部会合，向后在轨道平面内分开（平面内分叉，任何角度看都不会交叉） */
function swallowStrand(radius, tube, segments, arc, side) {
  const geo = new TorusGeometry(radius, tube, 6, segments, arc);
  const pos = geo.attributes.position;
  const uv = geo.attributes.uv;
  for (let i = 0; i < pos.count; i++) {
    const u = uv.getX(i);
    const cos = Math.cos(u * arc);
    const sin = Math.sin(u * arc);
    const tip = Math.min(1, (1 - u) / 0.05);
    const width = (0.3 + 0.7 * u) * Math.sqrt(tip);
    const center = radius * (1 + side * 0.075 * Math.pow(1 - u, 1.2));
    const across = pos.getX(i) * cos + pos.getY(i) * sin - radius;
    const rr = center + across * width;
    pos.setXYZ(i, cos * rr, sin * rr, pos.getZ(i) * width);
  }
  return geo;
}

export function createCity(ctx) {
  const { radius: r, quality, shared, accent } = ctx;
  const [warm, neon, dawn] = ctx.palette || ['#ffab52', '#ff5cc4', '#ff8a5c'];
  const uCool = { value: color(accent) };
  const uDawn = { value: color(dawn) };
  const uDawnDir = { value: [Math.cos(0.72), Math.sin(0.72)] }; // 画面右上方
  const group = new Group();

  const [ws, hs] = sphereSegments(quality);
  const planet = new Mesh(
    new SphereGeometry(r, ws, hs),
    new ShaderMaterial({
      uniforms: { ...shared, uWarm: { value: color(warm) }, uCool, uNeon: { value: color(neon) }, uDawn, uDawnDir },
      vertexShader: PLANET_VERT,
      fragmentShader: PLANET_FRAG,
      defines: quality === 'low' ? { ...fbmDefine(quality), CITY_LOW: 1 } : fbmDefine(quality),
    }),
  );
  group.add(planet);

  const halo = new Mesh(
    new SphereGeometry(r * 1.15, 64, 40),
    new ShaderMaterial({
      uniforms: { uDawn, uDawnDir, uHover: shared.uHover, uDim: shared.uDim },
      vertexShader: DAWN_VERT,
      fragmentShader: DAWN_FRAG,
      side: BackSide,
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
    }),
  );
  group.add(halo);

  // 燕尾光迹
  const arc = Math.PI * 0.85;
  const trailMat = new ShaderMaterial({
    uniforms: { uCool, uHover: shared.uHover, uDim: shared.uDim },
    vertexShader: TRAIL_VERT,
    fragmentShader: TRAIL_FRAG,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
  });
  const flight = new Group();
  for (const side of [-1, 1]) flight.add(new Mesh(swallowStrand(r * 1.5, r * 0.013, quality === 'low' ? 90 : 180, arc, side), trailMat));
  const pivot = new Group();
  pivot.rotation.set(-Math.PI / 2 + 0.5, 0.32, 0);
  pivot.add(flight);
  group.add(pivot);

  return {
    group,
    spinTarget: planet,
    atmosphere: { color: '#4f7fd6', intensity: 0.3 },
    update(dt, t, s) {
      flight.rotation.z += dt * (0.55 + s.hover * 1.5);
    },
  };
}
