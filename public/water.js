/**
 * The app's lagoon scene, in plain WebGL 2: a calm jade/moonlit lagoon that opens on the first page
 * and flows behind the chat margins and All work banner. Everything to read or press stays on clean HTML above it.
 */
const RIPPLES = 10;
const LEAVES = 7;
const FISH = 2;
const RESTS_AFTER = 20; // Seconds without the reader. The water then lies still and nothing is drawn.
const AURAS = {
  claude: [0.85, 0.36, 0.16],
  codex: [0.18, 0.42, 0.80],
  gemini: [0.56, 0.32, 0.78],
};

const vertex = `#version 300 es
void main() { gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4. - 1., 0, 1); }`;

// Everything is measured in heights of the scene, from its top left corner.
const fragment = `#version 300 es
precision highp float;
uniform vec2 size, pointer, scene;
uniform float time, open, night, origin, ring, scroll, column;
uniform vec4 aura; // rgb tint of the working agent, a strength
uniform vec4 ripples[${RIPPLES}]; // place, age, strength
uniform vec4 leaves[${LEAVES}]; // place, angle, half length
uniform vec4 fish[${FISH}]; // place, heading, stroke of the tail
uniform vec4 wordAt; // place and half size
uniform sampler2D word;
out vec4 color;

float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float noise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + 1.), f.x), f.y); }
float cloud(vec2 p) { return noise(p) * .55 + noise(p * 2.1 + 7.) * .3 + noise(p * 4.3 + 3.) * .15; }
mat2 turn(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }

/** How far a point is from the nearest border between moving cells. */
float border(vec2 p, float t) {
  vec2 cell = floor(p), at = fract(p);
  float near = 8., second = 8.;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 o = vec2(x, y);
    float h = hash(cell + o), k = hash(cell + o + 31.7);
    vec2 d = o + .5 + .42 * sin(t + 6.283 * vec2(h, k)) - at;
    float l = dot(d, d);
    if (l < near) { second = near; near = l; } else if (l < second) second = l;
  }
  return sqrt(second) - sqrt(near);
}
/** Sunlight that the surface gathers into a moving net on the floor. */
float net(vec2 p) {
  p += .09 * vec2(sin(p.y * 7. + time * .5), cos(p.x * 6. - time * .4));
  float a = 1. - smoothstep(0., .34, border(p * 4.2, time * .55));
  float b = 1. - smoothstep(0., .5, border(p * 6.7 + 3.7, -time * .45));
  return a * a * .75 + a * b * .9 + b * b * b * .22;
}
vec2 slope(vec2 p) {
  vec2 s = .016 * vec2(cos(p.x * 9. + time * .9 + sin(p.y * 5. + time * .4)), cos(p.y * 8. - time * .8 + sin(p.x * 6. - time * .5)))
    + .007 * vec2(cos(p.x * 23. - time * 1.6 + p.y * 9.), cos(p.y * 25. + time * 1.4 - p.x * 8.));
  for (int i = 0; i < ${RIPPLES}; i++) {
    vec4 r = ripples[i];
    vec2 d = p - r.xy;
    float l = length(d) + 1e-4, x = l - r.z * .34;
    s += d / l * cos(x * 62.) * exp(-x * x * 160. - r.z * 1.3) * r.w * .16 * smoothstep(0., .03, l) * smoothstep(0., .09, r.z);
  }
  return s;
}

/** Color with its cover in alpha. x runs from tail to nose. */
vec4 swimmer(vec2 p, vec4 f, vec3 main, vec3 patchy) {
  vec2 q = turn(f.z) * (p - f.xy) / .068;
  if (dot(q, q) > 6.) return vec4(0);
  q.y -= sin(q.x * 2.1 + f.w) * .17 * (1.05 - q.x) * .6;
  float along = clamp(q.x, -1., 1.);
  float wide = .3 * pow(1. - along, .5) * pow(1.02 + along * .98, .8) * .82 + .02;
  float edge = .035;
  float body = (1. - smoothstep(wide - edge, wide, abs(q.y))) * step(abs(q.x), 1.);
  float back = clamp((-q.x - .82) / .85, 0., 1.);
  float tail = (1. - smoothstep(-edge, edge, abs(q.y) - .05 - .34 * back)) * smoothstep(-.03, .03, q.x + 1.7 - .32 * (1. - abs(q.y) / .4)) * step(q.x, -.8);
  vec2 g = vec2(q.x - .28, abs(q.y) - .32);
  g = turn(-.75) * g;
  float fin = 1. - smoothstep(.8, 1., length(g / vec2(.3, .12)));
  float spot = smoothstep(.46, .54, noise(q * vec2(1.9, 2.6) + main.r * 9.));
  float round_ = 1. - .5 * min(pow(abs(q.y) / wide, 2.), 1.);
  vec3 c = mix(main, patchy, spot * body) * (.72 + .4 * round_);
  c = mix(c, vec3(.08), body * (1. - smoothstep(.035, .055, length(vec2(q.x - .8, abs(q.y) - .1)))));
  float rays = .8 + .2 * sin(atan(q.y, -q.x - .6) * 40.);
  return vec4(c * mix(rays, 1., body), max(body, max(tail, fin) * .72));
}

void main() {
  float unit = size.y;
  vec2 p = vec2(gl_FragCoord.x, unit - gl_FragCoord.y) / unit - vec2(origin, 0);
  float wide = size.x / unit - origin;
  float homeMix = clamp(1. - scene.x - scene.y, 0., 1.);
  vec2 drift = vec2(0., scroll * (scene.x * .24 + scene.y * .16));
  vec2 g = slope(p + drift * .5);
  vec2 q = p + g * 1.15 + drift; // Where the floor seems to be, through the moving surface.

  // Calmer emerald in Day so highlights don't glare, and lifted moonlit teal in Night so depth stays visible.
  vec3 deep = mix(vec3(.032, .35, .30), vec3(.048, .24, .215), night);
  vec3 mid = mix(vec3(.14, .54, .45), vec3(.095, .39, .345), night);
  vec3 pale = mix(vec3(.885, .945, .912), vec3(.07, .128, .114), night);
  vec3 sun = mix(vec3(.84, .95, .88), vec3(.45, .88, .78), night);
  vec3 paperCol = mix(vec3(1.), vec3(.047, .082, .071), night);

  float glow = aura.a * (.82 + .18 * sin(time * 2.1));
  if (glow > .001) {
    mid = mix(mid, mix(mid, aura.rgb, mix(.34, .52, night)), glow);
    sun = mix(sun, mix(sun, aura.rgb * 1.15, .48), glow);
  }

  float down = q.y + .05 * (noise(q * 2.3) - .5);
  vec3 c = mix(deep, mid, smoothstep(-.1, .55, down));
  c *= .9 + .18 * cloud(q * 3. + 2.);
  float bannerH = max(.11, .28 - scroll * .14);
  float shallowHome = smoothstep(.34, .86, down);
  float shallowChat = .16 + .18 * clamp(p.y, 0., 1.);
  float shallowWork = smoothstep(bannerH * .45, bannerH + .14, p.y);
  float shallow = shallowHome * homeMix + shallowChat * scene.x + shallowWork * scene.y;
  c = mix(c, pale, shallow);
  float light = net(q);

  float shade = 0.;
  for (int i = 0; i < ${LEAVES}; i++) {
    vec2 d = turn(leaves[i].z) * (p + g * 1.15 - vec2(.012, .03) - leaves[i].xy) / leaves[i].w;
    shade = max(shade, (1. - smoothstep(.0, .5, length(vec2(d.x, abs(d.y) * 2.4)) - .6)) * .3);
  }

  shade *= 1. - .55 * shallow;

  // The name stands on the floor as thick letters on the home page, fading out on other pages.
  vec2 w = (q - wordAt.xy) / wordAt.zw;
  if (homeMix > .01 && abs(w.x) < 1.25 && abs(w.y) < 1.4) {
    vec2 lean = (q - wordAt.xy) * .085 + vec2(-pointer.x, .55 - pointer.y) * .012;
    shade = max(shade, textureLod(word, (w - vec2(.05, .2)) * .5 + .5, 4.5).r * .5 * homeMix);
    vec4 stack = vec4(0);
    for (int i = 0; i < 14; i++) {
      float depth = float(i) / 13.;
      vec2 at = (q - lean * (1. - depth) - wordAt.xy) / wordAt.zw * .5 + .5;
      float cover = smoothstep(.15, .85, texture(word, at).r);
      vec3 side = mix(mix(vec3(.52, .78, .69), vec3(.14, .48, .40), night), mix(deep, vec3(.04, .26, .22), night), depth);
      vec3 face = mix(vec3(.95, .98, .965), vec3(.82, .96, .90), night) - .14 * (1. - light) * vec3(.45, .2, .28);
      vec3 tone = i == 0 ? face : side;
      stack += (1. - stack.a) * cover * vec4(tone, 1);
    }
    c *= 1. - shade * mix(vec3(.72, .42, .45), vec3(.75), night);
    c += sun * light * mix(.18, .22, night) * (1. - shallow) * (1. - shade);
    c = mix(c, stack.rgb / max(stack.a, .001) + light * .04, stack.a * homeMix);
  } else {
    c *= 1. - shade * mix(vec3(.72, .42, .45), vec3(.75), night);
    c += sun * light * mix(.18, .22, night) * (1. - shallow) * (1. - shade);
  }
  c = mix(c, c * vec3(.88, .97, .93), light * shallow * .42 * (1. - night)); // The net still shows, faintly, where the water is pale.

  vec2 surfaceQ = p + g * 1.15;
  for (int i = 0; i < ${FISH}; i++) {
    float gloom = swimmer(surfaceQ - vec2(.014, .034), fish[i], vec3(0), vec3(0)).a;
    c *= 1. - gloom * .2;
    vec4 one = swimmer(surfaceQ, fish[i], i == 0 ? vec3(.95, .39, .14) : vec3(.16, .34, .68), vec3(.98, .96, .92));
    c = mix(c, one.rgb * (.86 + .24 * light) * mix(.96, .88, night), one.a * .92);
  }
  for (int i = 0; i < ${LEAVES}; i++) { // These lie on the surface, so it doesn't bend them.
    vec2 d = turn(leaves[i].z) * (p - leaves[i].xy) / leaves[i].w;
    float bow = .42 * (1. - d.x * d.x) * (1. - .28 * d.x);
    if (abs(d.x) < 1.) {
      float rib = 1. - smoothstep(.0, .05, abs(d.y));
      float vein = smoothstep(.75, 1., sin((d.x * 1.3 + abs(d.y)) * 26.)) * .1;
      vec3 leaf = mix(vec3(.34, .70, .18), vec3(.66, .86, .30), smoothstep(-.3, .4, d.y + noise(leaves[i].zz * 9.) * .4 - .2)) + rib * .14 - vein;
      c = mix(c, leaf * mix(.95, .76, night), 1. - smoothstep(-.05, .0, abs(d.y) - bow));
    }
  }
  c += pow(max(dot(normalize(vec3(-g * 9., 1.)), normalize(vec3(-.42, .5, .75))), 0.), 70.) * mix(.28, .32, night) * (1. - shallow * .8);

  // Chat opens a solid, clean paper channel down the middle while keeping calm lagoon margins.
  if (scene.x > .001) {
    float cx = abs(p.x - wide * .5);
    float edgeFade = smoothstep(column, column + .15, cx);
    float chatPaper = 1. - edgeFade;
    vec3 margin = mix(c, paperCol, mix(.24, .16, night));
    vec3 chatColor = mix(margin, paperCol, chatPaper);
    c = mix(c, chatColor, scene.x);
  }
  // All work gathers the lagoon into a top banner that feathers cleanly into solid paper below.
  if (scene.y > .001) {
    float workPaper = smoothstep(bannerH * .76, bannerH + .1, p.y);
    vec3 workColor = mix(c, paperCol, workPaper);
    c = mix(c, workColor, scene.y);
  }

  // White frost lies over the page until the water is opened.
  vec2 fromMiddle = p - vec2(wide * .5, .45);
  float reach = length(fromMiddle / vec2(wide, 1.));
  float melt = 0.;
  if (ring >= 0.) { // While Protheon opens, a brush draws a zero and the ice melts under it.
    vec2 z = fromMiddle / min(1., wide * 1.3) * vec2(1.32, 1.) + (cloud(p * 7.) - .5) * .02;
    float off = abs(length(z) - .25);
    float along = fract(atan(-z.x, z.y) / 6.2832 + .5);
    float brush = .034 + .016 * sin(along * 6.2832 + 1.) + .02 * (noise(p * 42.) - .5);
    float ends = min(along + .06 * smoothstep(.96, 1., ring), ring - along + .06 * step(1., ring)); // Round, until they meet.
    brush *= sqrt(clamp(ends / .03, 0., 1.));
    melt = (1. - smoothstep(brush * .55, brush * 1.5 + .001, off)) * step(0., ends);
    reach = off * 1.1;
  }
  float openEase = open * open * (3. - 2. * open);
  float frost = .62 * cloud(p * 3.4 + 9.) + .2 * noise(p * 17.) + .3 * reach - openEase * 1.12 + .06 - melt * 1.1;
  if (frost > -.16) {
    vec3 paper = mix(vec3(1), vec3(.047, .082, .071), night);
    float crack = 1. - smoothstep(.0, .09, border(p * 9. + cloud(p * 5.) * 1.6, 1.));
    if (ring >= 0.) paper = mix(paper, mix(vec3(.70, .90, .82), vec3(.10, .24, .20), night), (.62 * cloud(p * 2.2 + 4.) + .3 * noise(p * 31.) * cloud(p * 5.)) * (1. - .75 * crack) * (1. - openEase));
    float rim = smoothstep(-.16, .02, frost);
    c = mix(c, mix(paper, sun, .5 * night), rim * (.3 + .6 * crack));
    c = mix(c, paper, smoothstep(-.01, .1, frost));
  }
  color = vec4(c + (hash(gl_FragCoord.xy) - .5) / 160., 1);
}`;

/** Critically-damped spring: smooth acceleration and deceleration with zero overshoot. */
function damp(current, target, velocity, smoothTime, dt) {
  const omega = 2 / Math.max(0.001, smoothTime);
  const x = omega * dt;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const change = current - target;
  const temp = (velocity + omega * change) * dt;
  return [target + (change + temp) * exp, (velocity - omega * temp) * exp];
}

const HOME_LEAVES = [[0.03, 0.05], [0.3, 0.03], [0.72, 0.06], [0.97, 0.4], [0.27, 0.56], [0.76, 0.55], [0.04, 0.6]];
const CHAT_LEAVES = [[0.03, 0.14], [0.96, 0.20], [0.05, 0.48], [0.95, 0.56], [0.04, 0.80], [0.96, 0.84], [0.07, 0.32]];
const WORK_LEAVES = [[0.04, 0.06], [0.24, 0.04], [0.52, 0.05], [0.78, 0.06], [0.95, 0.12], [0.14, 0.18], [0.88, 0.18]];

/** Returns null when WebGL 2 is missing. The page then keeps its still picture. */
export function createWater(canvas, greeting) {
  // The scene is drawn on a canvas of its own and copied: WKWebView on the macOS test machines draws WebGL but never shows its layer.
  const scene = document.createElement('canvas');
  const gl = scene.getContext('webgl2', { antialias: false, powerPreference: 'low-power' });
  if (!gl) return null;
  const picture = canvas.getContext('2d');
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.error(gl.getProgramInfoLog(program), ...gl.getAttachedShaders(program).map((shader) => gl.getShaderInfoLog(shader)));
    return null;
  }
  gl.useProgram(program);
  gl.enable(gl.SCISSOR_TEST);
  const at = (name) => gl.getUniformLocation(program, name);
  const places = Object.fromEntries(['size', 'pointer', 'scene', 'time', 'open', 'night', 'origin', 'ring', 'scroll', 'column', 'aura', 'ripples', 'leaves', 'fish', 'wordAt'].map((name) => [name, at(name)]));

  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const ripples = new Float32Array(RIPPLES * 4);
  const leaves = new Float32Array(LEAVES * 4);
  const leafState = Array.from({ length: LEAVES }, (_, i) => ({ x: 0, y: 0, vx: 0, vy: 0, angle: i * 2.3, va: 0, ready: false }));
  const fish = Array.from({ length: FISH }, (_, i) => ({ x: i ? 0.8 : 0.2, y: 0.4, heading: i ? 3 : 0.3, turn: 0, stroke: i, speed: 0.05, cadence: 4.2, toX: 0.5, toY: 0.5, until: 0 }));
  let [wide, high] = [1, 1];
  let shore = 0.6; // Where the greeting starts. The name, the fish and the leaves stay above it.
  let left = 0; // How far the canvas reaches under the side bar.
  let showing = false;
  let ready = false;
  let frame = 0;
  let last = 0;
  let sharpness = 1.5; // The most pixels for each point of the page while the water moves.
  let slow = 0;
  let open = 0;
  let target = 1;
  let ring = -1; // How much of the zero is drawn, or -1 once the water is open.
  let clock = 4;
  let [night, nightVel, toNight] = [0, 0, 0];
  let mode = 'home';
  let [chatMix, chatVel, toChat] = [0, 0, 0];
  let [workMix, workVel, toWork] = [0, 0, 0];
  let [scrollVal, scrollVel, toScroll] = [0, 0, 0];
  const aura = [0.14, 0.54, 0.45, 0];
  const auraVel = [0, 0, 0, 0];
  const toAura = [0.14, 0.54, 0.45, 0];
  let calm = 0; // Seconds since the reader did anything.
  let next = 0;
  let dropped = [0, 0];
  let settled = () => {};
  const pointer = { x: 0, y: 0, vx: 0, vy: 0, toX: 0, toY: 0 };

  function writeWord() {
    const page = Object.assign(document.createElement('canvas'), { width: 1536, height: 640 });
    const pen = page.getContext('2d');
    pen.fillStyle = '#fff';
    pen.textAlign = 'center';
    pen.font = 'italic 500 560px Newsreader, serif';
    const size = Math.min(1, 1380 / pen.measureText('Protheon').width) * 560;
    pen.font = `italic 500 ${size}px Newsreader, serif`;
    pen.fillText('Protheon', 768, 320 + size * 0.31);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, page);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  function measure() {
    left = -canvas.offsetLeft;
    [wide, high] = [Math.max(1, canvas.clientWidth - left), Math.max(1, canvas.clientHeight)];
    if (greeting.offsetTop > 0) shore = greeting.offsetTop / high;
  }

  function drop(x, y, strength) {
    ripples.set([x, y, 0, strength], next * 4);
    next = (next + 1) % RIPPLES;
  }

  function updateLeaves(dt, snap = false) {
    const span = wide / high;
    const homeWeight = Math.max(0, 1 - chatMix - workMix);
    for (let i = 0; i < LEAVES; i++) {
      const side = HOME_LEAVES[i][0] * homeWeight + CHAT_LEAVES[i][0] * chatMix + WORK_LEAVES[i][0] * workMix;
      const lineBase = Math.min(HOME_LEAVES[i][1], shore - 0.07) * homeWeight + CHAT_LEAVES[i][1] * chatMix + WORK_LEAVES[i][1] * workMix;
      // Continuous scroll drift weighted by chatMix prevents leaves from jumping mid-transition.
      const drifted = lineBase - scrollVal * 0.22 * chatMix;
      const wrapped = (((drifted + 0.08) % 1.16) + 1.16) % 1.16 - 0.08;
      const tx = side * span + Math.sin(clock * 0.09 + i * 1.9) * 0.025;
      const ty = wrapped + Math.cos(clock * 0.11 + i * 2.7) * 0.018;
      const ta = i * 2.3 + Math.sin(clock * 0.13 + i) * 0.4;
      const leaf = leafState[i];
      if (snap || !leaf.ready || Math.abs(ty - leaf.y) > 0.65) {
        Object.assign(leaf, { x: tx, y: ty, vx: 0, vy: 0, angle: ta, va: 0, ready: true });
      } else {
        [leaf.x, leaf.vx] = damp(leaf.x, tx, leaf.vx, 0.26, dt);
        [leaf.y, leaf.vy] = damp(leaf.y, ty, leaf.vy, 0.26, dt);
        [leaf.angle, leaf.va] = damp(leaf.angle, ta, leaf.va, 0.3, dt);
      }
      leaves.set([leaf.x, leaf.y, leaf.angle, 0.024 + (i % 3) * 0.008], i * 4);
    }
  }

  function move(dt, rawDt) {
    const span = wide / high;
    clock += dt;
    for (let i = 2; i < RIPPLES * 4; i += 4) ripples[i] += dt;
    const turnEase = 1 - Math.exp(-dt * 3.4);
    const speedEase = 1 - Math.exp(-dt * 2.4);
    for (const [i, one] of fish.entries()) {
      if (clock > one.until || Math.hypot(one.toX - one.x, one.toY - one.y) < 0.08) {
        if (mode === 'chat') {
          // Glide along the outer left and right lagoon margins, clear of the reading column.
          one.toX = span * (i ? 0.88 + Math.random() * 0.09 : 0.03 + Math.random() * 0.09);
          one.toY = 0.12 + Math.random() * 0.72;
        } else if (mode === 'work') {
          one.toX = span * (0.08 + Math.random() * 0.84);
          one.toY = 0.05 + Math.random() * 0.16;
        } else {
          one.toX = span * (0.08 + Math.random() * 0.84);
          one.toY = 0.1 + Math.random() * Math.max(0.15, shore - 0.22);
        }
        one.until = clock + 9;
      }
      const wanted = Math.atan2(one.toY - one.y, one.toX - one.x);
      const off = Math.atan2(Math.sin(wanted - one.heading), Math.cos(wanted - one.heading));
      const wantedTurn = Math.max(-1.15, Math.min(1.15, off)) * 0.95;
      one.turn += (wantedTurn - one.turn) * turnEase;
      one.heading += one.turn * dt;
      one.speed += (0.05 + Math.min(0.06, Math.abs(off) * 0.03) - one.speed) * speedEase;
      one.x += Math.cos(one.heading) * one.speed * dt;
      one.y += Math.sin(one.heading) * one.speed * dt;
      one.cadence += (2 + one.speed * 45 + Math.abs(one.turn) * 2.6 - one.cadence) * speedEase;
      one.stroke += dt * one.cadence;
    }
    [pointer.x, pointer.vx] = damp(pointer.x, pointer.toX, pointer.vx, 0.22, rawDt);
    [pointer.y, pointer.vy] = damp(pointer.y, pointer.toY, pointer.vy, 0.22, rawDt);
    updateLeaves(rawDt);
  }

  function draw(most) {
    const scale = Math.min(devicePixelRatio, most);
    const [w, h] = [Math.round((wide + left) * scale), Math.round(high * scale)];
    if (!w || !h) return;
    if (canvas.width !== w || canvas.height !== h) for (const each of [canvas, scene]) Object.assign(each, { width: w, height: h });
    const span = wide / high;
    if (!leafState[0].ready) updateLeaves(0.016, true);
    const half = Math.min(span * 0.4, 0.62);
    // Cover the full 45rem reading column plus padding so water never bleeds under chat text.
    const colHalf = Math.min(span * 0.52, 396 / high);
    gl.viewport(0, 0, w, h);
    gl.scissor(open === 1 ? Math.max(0, left - 80) * scale : 0, 0, w, h); // Nothing shows under the side bar. It moves up to 80 points in a frame.
    gl.uniform2f(places.size, w, h);
    gl.uniform2f(places.pointer, pointer.x, pointer.y);
    gl.uniform2f(places.scene, chatMix, workMix);
    gl.uniform1f(places.time, clock);
    gl.uniform1f(places.open, open);
    gl.uniform1f(places.night, night);
    gl.uniform1f(places.origin, left / high);
    gl.uniform1f(places.ring, ring);
    gl.uniform1f(places.scroll, scrollVal);
    gl.uniform1f(places.column, colHalf);
    gl.uniform4f(places.aura, aura[0], aura[1], aura[2], aura[3]);
    gl.uniform4fv(places.ripples, ripples);
    gl.uniform4fv(places.leaves, leaves);
    gl.uniform4fv(places.fish, fish.flatMap(({ x, y, heading, stroke }) => [x, y, heading, stroke]));
    gl.uniform4f(places.wordAt, span / 2, Math.min(0.33, shore * 0.58), half, half * (640 / 1536));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    picture.drawImage(scene, 0, 0);
  }

  function step(now) {
    frame = 0;
    const dt = Math.min(0.15, Math.max(0.001, (now - last) / 1000));
    last = now;
    if (dt > 0.05 && ++slow % 4 === 0) sharpness = Math.max(0.5, sharpness * 0.75); // Fewer pixels when the computer can't keep up.
    calm += dt;
    open = target ? Math.min(1, open + dt / 1.7) : Math.max(0, open - dt / 0.5);
    [night, nightVel] = damp(night, toNight, nightVel, 0.34, dt);
    [chatMix, chatVel] = damp(chatMix, toChat, chatVel, 0.24, dt);
    [workMix, workVel] = damp(workMix, toWork, workVel, 0.24, dt);
    [scrollVal, scrollVel] = damp(scrollVal, toScroll, scrollVel, 0.14, dt);
    for (let i = 0; i < 4; i++) [aura[i], auraVel[i]] = damp(aura[i], toAura[i], auraVel[i], 0.36, dt);
    if (Math.abs(toNight - night) < 0.001 && Math.abs(nightVel) < 0.001) [night, nightVel] = [toNight, 0];
    if (Math.abs(toChat - chatMix) < 0.001 && Math.abs(chatVel) < 0.001) [chatMix, chatVel] = [toChat, 0];
    if (Math.abs(toWork - workMix) < 0.001 && Math.abs(workVel) < 0.001) [workMix, workVel] = [toWork, 0];
    if (Math.abs(toScroll - scrollVal) < 0.001 && Math.abs(scrollVel) < 0.001) [scrollVal, scrollVel] = [toScroll, 0];
    if (Math.abs(toAura[3] - aura[3]) < 0.001 && Math.abs(auraVel[3]) < 0.001) [aura[3], auraVel[3]] = [toAura[3], 0];
    const flow = Math.min(1, Math.max(0, (RESTS_AFTER + 4 - calm) / 4));
    move(dt * flow, dt);
    const leavesMoving = leafState.some((leaf) => Math.hypot(leaf.vx, leaf.vy) > 0.002);
    const transitioning = open !== target || chatMix !== toChat || workMix !== toWork || scrollVal !== toScroll || aura[3] !== toAura[3] || night !== toNight || leavesMoving;
    const moving = transitioning || ((target || ring >= 0) && flow > 0);
    draw(moving ? sharpness : 2);
    if (open === 1) ring = -1;
    if (open === target) settled();
    if (moving && showing && !document.hidden) frame = requestAnimationFrame(step);
  }
  function wake() {
    calm = 0;
    if (!showing || document.hidden) return;
    if (still.matches) {
      open = target;
      [night, nightVel] = [toNight, 0];
      [chatMix, chatVel] = [toChat, 0];
      [workMix, workVel] = [toWork, 0];
      [scrollVal, scrollVel] = [toScroll, 0];
      for (let i = 0; i < 4; i++) [aura[i], auraVel[i]] = [toAura[i], 0];
      updateLeaves(0.016, true);
      if (open) ring = -1;
      return draw(2);
    }
    if (frame) return;
    last = performance.now();
    frame = requestAnimationFrame(step);
  }

  // Listen on #desk so gentle ripples also respond on chat margins and All work without blocking clicks.
  const host = canvas.parentElement.parentElement ?? canvas.parentElement;
  host.addEventListener('pointermove', (event) => {
    if (still.matches || !showing) return;
    const box = canvas.getBoundingClientRect();
    const [x, y] = [(event.clientX - box.left - left) / high, (event.clientY - box.top) / high];
    pointer.toX = (x / (wide / high)) * 2 - 1;
    pointer.toY = y * 2 - 1;
    if (Math.hypot(x - dropped[0], y - dropped[1]) > 0.14) {
      dropped = [x, y];
      drop(x, y, mode === 'home' ? 0.09 : 0.055);
    }
    wake();
  }, { passive: true });
  scene.addEventListener('webglcontextlost', () => { showing = false; canvas.hidden = true; });
  document.addEventListener('visibilitychange', wake);
  let size = 0;
  new ResizeObserver(() => {
    if (!showing) return;
    measure();
    wake();
    // A new size empties the canvas. When only the side bar moves, the next frame is soon enough.
    if (size !== (size = canvas.clientWidth * canvas.clientHeight) || still.matches) draw(sharpness);
  }).observe(canvas.parentElement);

  async function begin() {
    if (!ready) {
      ready = true;
      await document.fonts.load('italic 500 560px Newsreader', 'Protheon').catch(() => {});
      writeWord();
    }
    measure();
    if (showing) return;
    [showing, open] = [true, 0];
    const span = wide / high;
    fish.forEach((one, i) => Object.assign(one, { x: span * (i ? 0.72 : 0.24), y: shore - (i ? 0.24 : 0.18), until: 0 }));
  }

  return {
    /** Lies under ice, and melts a zero into it as far as this says, from 0 to 1. The next show() opens the water. */
    async load(done) {
      ring = done;
      target = 0;
      await begin();
      wake();
    },
    async show() {
      await begin();
      target = 1;
      wake();
    },
    /** Freezes the water into a white page. Resolves once it is covered. */
    hide: () => new Promise((resolve) => {
      if (!showing || document.hidden || still.matches) { showing = false; return resolve(); }
      target = 0;
      settled = () => { showing = false; settled = () => {}; resolve(); };
      setTimeout(() => settled(), 700); // A slow computer must not keep the chat waiting.
      wake();
    }),
    /** Smoothly shifts the lagoon layout between home, chat and overview pages (work, library). */
    async scene(page) {
      const banner = page === 'work' || page === 'library';
      mode = banner ? 'work' : page;
      toChat = page === 'chat' ? 1 : 0;
      toWork = banner ? 1 : 0;
      if (page === 'home') toScroll = 0;
      await begin();
      target = 1;
      if (page !== 'home') { open = 1; ring = -1; }
      for (const one of fish) one.until = 0;
      wake();
    },
    /** Parallax offset from scrolling the chat or All work page. */
    scroll(offset) {
      toScroll = offset;
      wake();
    },
    /** Gently tints the lagoon while an agent is working. */
    aura(agentName) {
      const rgb = AURAS[agentName];
      if (rgb) {
        toAura[0] = rgb[0]; toAura[1] = rgb[1]; toAura[2] = rgb[2]; toAura[3] = 1;
      } else {
        toAura[3] = 0;
      }
      wake();
    },
    /** Typing or sending sends rings from the message box, and the fish come to look. */
    nudge(strong = false) {
      if (still.matches || !showing) return;
      const span = wide / high;
      drop(span * (0.3 + Math.random() * 0.4), mode === 'chat' ? 0.86 : 0.74, strong ? 0.2 : 0.12);
      if (mode === 'home') fish.forEach((one, i) => Object.assign(one, { toX: span * (i ? 0.62 : 0.38), toY: shore - 0.08, until: clock + 4 }));
      wake();
    },
    theme(dark) {
      toNight = dark ? 1 : 0;
      if (!showing) night = toNight;
      wake();
    },
  };
}
