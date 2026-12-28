/**
 * The first page's scene, in plain WebGL 2: a bright lagoon with the name on its floor. Samut sounds like both notebook and ocean in Thai,
 * so the latest chats float on it as sheets of paper. The sheets are real buttons on the page: this file only rocks them and draws their shadows.
 */
const RIPPLES = 10;
const SHEETS = 6;
const LEAVES = 7;
const FISH = 2;
const RESTS_AFTER = 20; // Seconds without the reader. The water then lies still and nothing is drawn.

const vertex = `#version 300 es
void main() { gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4. - 1., 0, 1); }`;

// Everything is measured in heights of the scene, from its top left corner.
const fragment = `#version 300 es
precision highp float;
uniform vec2 size, pointer;
uniform float time, open, night, origin, ring;
uniform vec4 ripples[${RIPPLES}]; // place, age, strength
uniform vec4 sheets[${SHEETS}]; // place and half size
uniform float turns[${SHEETS}];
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
    s += d / l * cos(x * 62.) * exp(-x * x * 160. - r.z * 1.3) * r.w * .16 * smoothstep(0., .03, l);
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
float slab(vec2 p, vec4 s, float a, float soft) {
  if (s.z <= 0.) return 0.;
  vec2 d = abs(turn(a) * (p - s.xy)) - s.zw;
  return 1. - smoothstep(-soft, soft, length(max(d, 0.)) + min(max(d.x, d.y), 0.));
}

void main() {
  float unit = size.y;
  vec2 p = vec2(gl_FragCoord.x, unit - gl_FragCoord.y) / unit - vec2(origin, 0);
  float wide = size.x / unit;
  vec2 g = slope(p);
  vec2 q = p + g * 1.15; // Where the floor seems to be, through the moving surface.

  vec3 deep = mix(vec3(.045, .47, .39), vec3(.015, .13, .115), night);
  vec3 mid = mix(vec3(.25, .72, .59), vec3(.03, .24, .20), night);
  vec3 pale = mix(vec3(.895, .965, .925), vec3(.047, .082, .071), night);
  vec3 sun = mix(vec3(.93, 1., .92), vec3(.30, .72, .60), night);
  float down = q.y + .05 * (noise(q * 2.3) - .5);
  vec3 c = mix(deep, mid, smoothstep(-.1, .5, down));
  c *= .9 + .2 * cloud(q * 3. + 2.);
  float shallow = smoothstep(.34, .86, down);
  c = mix(c, pale, shallow);
  float light = net(q);

  float shade = 0.;
  for (int i = 0; i < ${SHEETS}; i++) shade = max(shade, slab(q - vec2(.022, .05), sheets[i], turns[i], .045) * .5 * smoothstep(.6, 1., open));
  for (int i = 0; i < ${LEAVES}; i++) {
    vec2 d = turn(leaves[i].z) * (q - vec2(.012, .03) - leaves[i].xy) / leaves[i].w;
    shade = max(shade, (1. - smoothstep(.0, .5, length(vec2(d.x, abs(d.y) * 2.4)) - .6)) * .34);
  }

  shade *= 1. - .55 * shallow;

  // The name stands on the floor as thick letters, seen from above its middle.
  vec2 w = (q - wordAt.xy) / wordAt.zw;
  if (abs(w.x) < 1.25 && abs(w.y) < 1.4) {
    vec2 lean = (q - wordAt.xy) * .085 + vec2(-pointer.x, .55 - pointer.y) * .012;
    shade = max(shade, textureLod(word, (w - vec2(.05, .2)) * .5 + .5, 4.5).r * .55);
    vec4 stack = vec4(0);
    for (int i = 0; i < 14; i++) {
      float depth = float(i) / 13.;
      vec2 at = (q - lean * (1. - depth) - wordAt.xy) / wordAt.zw * .5 + .5;
      float cover = smoothstep(.15, .85, texture(word, at).r);
      vec3 side = mix(mix(vec3(.62, .87, .76), vec3(.10, .40, .33), night), mix(deep, vec3(.02, .2, .17), night), depth);
      vec3 face = mix(vec3(.985, 1., .985), vec3(.76, .95, .87), night) - .16 * (1. - light) * vec3(.5, .2, .3);
      vec3 tone = i == 0 ? face : side;
      stack += (1. - stack.a) * cover * vec4(tone, 1);
    }
    c *= 1. - shade * mix(vec3(.75, .42, .45), vec3(.8), night);
    c += sun * light * mix(.3, .1, night) * (1. - shallow) * (1. - shade);
    c = mix(c, stack.rgb / max(stack.a, .001) + light * .06, stack.a);
  } else {
    c *= 1. - shade * mix(vec3(.75, .42, .45), vec3(.8), night);
    c += sun * light * mix(.3, .1, night) * (1. - shallow) * (1. - shade);
  }
  c = mix(c, c * vec3(.86, .97, .93), light * shallow * .5 * (1. - night)); // The net still shows, faintly, where the water is pale.

  for (int i = 0; i < ${FISH}; i++) {
    float gloom = swimmer(q - vec2(.014, .034), fish[i], vec3(0), vec3(0)).a;
    c *= 1. - gloom * .22;
    vec4 one = swimmer(q, fish[i], i == 0 ? vec3(.98, .37, .10) : vec3(.13, .30, .62), vec3(1., .97, .92));
    c = mix(c, one.rgb * (.86 + .3 * light) * mix(1., .72, night), one.a * .94);
  }
  for (int i = 0; i < ${LEAVES}; i++) { // These lie on the surface, so it doesn't bend them.
    vec2 d = turn(leaves[i].z) * (p - leaves[i].xy) / leaves[i].w;
    float bow = .42 * (1. - d.x * d.x) * (1. - .28 * d.x);
    if (abs(d.x) < 1.) {
      float rib = 1. - smoothstep(.0, .05, abs(d.y));
      float vein = smoothstep(.75, 1., sin((d.x * 1.3 + abs(d.y)) * 26.)) * .1;
      vec3 leaf = mix(vec3(.36, .74, .16), vec3(.72, .92, .30), smoothstep(-.3, .4, d.y + noise(leaves[i].zz * 9.) * .4 - .2)) + rib * .16 - vein;
      c = mix(c, leaf * mix(1., .55, night), 1. - smoothstep(-.05, .0, abs(d.y) - bow));
    }
  }
  c += pow(max(dot(normalize(vec3(-g * 9., 1.)), normalize(vec3(-.42, .5, .75))), 0.), 70.) * mix(.55, .2, night) * (1. - shallow * .8);

  // White frost lies over the page until the water is opened, and comes back when a chat takes its place.
  vec2 fromMiddle = p - vec2(wide * .5 - origin, .45);
  float reach = length(fromMiddle / vec2(wide, 1.));
  float melt = 0.;
  if (ring >= 0.) { // While Samut opens, a brush draws a zero and the ice melts under it.
    vec2 z = fromMiddle / min(1., wide * 1.3) * vec2(1.32, 1.) + (cloud(p * 7.) - .5) * .02;
    float off = abs(length(z) - .25);
    float along = fract(atan(-z.x, z.y) / 6.2832 + .5);
    float brush = .034 + .016 * sin(along * 6.2832 + 1.) + .02 * (noise(p * 42.) - .5);
    float ends = min(along + .06 * smoothstep(.96, 1., ring), ring - along + .06 * step(1., ring)); // Round, until they meet.
    brush *= sqrt(clamp(ends / .03, 0., 1.));
    melt = (1. - smoothstep(brush * .55, brush * 1.5 + .001, off)) * step(0., ends);
    reach = off * 1.1;
  }
  float frost = .62 * cloud(p * 3.4 + 9.) + .2 * noise(p * 17.) + .3 * reach - open * 1.12 + .06 - melt * 1.1;
  if (frost > -.16) {
    vec3 paper = mix(vec3(1), vec3(.047, .082, .071), night);
    float crack = 1. - smoothstep(.0, .09, border(p * 9. + cloud(p * 5.) * 1.6, 1.));
    if (ring >= 0.) paper = mix(paper, mix(vec3(.70, .90, .82), vec3(.10, .24, .20), night), (.62 * cloud(p * 2.2 + 4.) + .3 * noise(p * 31.) * cloud(p * 5.)) * (1. - .75 * crack) * (1. - open));
    float rim = smoothstep(-.16, .02, frost);
    c = mix(c, mix(paper, sun, .5 * night), rim * (.3 + .6 * crack));
    c = mix(c, paper, smoothstep(-.01, .1, frost));
  }
  color = vec4(c + (hash(gl_FragCoord.xy) - .5) / 160., 1);
}`;

/** Returns null when WebGL 2 is missing. The page then keeps its still picture. */
export function createWater(canvas) {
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
  const places = Object.fromEntries(['size', 'pointer', 'time', 'open', 'night', 'origin', 'ring', 'ripples', 'sheets', 'turns', 'leaves', 'fish', 'wordAt'].map((name) => [name, at(name)]));

  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const ripples = new Float32Array(RIPPLES * 4);
  const boxes = new Float32Array(SHEETS * 4);
  const turns = new Float32Array(SHEETS);
  const leaves = new Float32Array(LEAVES * 4);
  const fish = Array.from({ length: FISH }, (_, i) => ({ x: i ? 0.8 : 0.2, y: 0.4, heading: i ? 3 : 0.3, stroke: i, speed: 0.05, toX: 0.5, toY: 0.5, until: 0 }));
  let sheets = [];
  let [wide, high] = [1, 1];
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
  let night = 0;
  let toNight = 0;
  let calm = 0; // Seconds since the reader did anything.
  let next = 0;
  let dropped = [0, 0];
  let settled = () => {};
  const pointer = { x: 0, y: 0, toX: 0, toY: 0 };

  function writeWord() {
    const page = Object.assign(document.createElement('canvas'), { width: 1536, height: 640 });
    const pen = page.getContext('2d');
    pen.fillStyle = '#fff';
    pen.textAlign = 'center';
    pen.font = 'italic 500 560px Newsreader, serif';
    const size = Math.min(1, 1380 / pen.measureText('Samut').width) * 560;
    pen.font = `italic 500 ${size}px Newsreader, serif`;
    pen.fillText('Samut', 768, 320 + size * 0.31);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, page);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  /** Reads where the page has put the sheets. */
  function measure() {
    left = -canvas.offsetLeft;
    [wide, high] = [canvas.clientWidth - left, canvas.clientHeight];
    sheets = sheets.map(({ node }) => ({ node, x: node.offsetLeft + node.offsetWidth / 2, y: node.offsetTop + node.offsetHeight / 2, w: node.offsetWidth / 2, h: node.offsetHeight / 2, turn: Number(node.dataset.turn) }));
  }

  function drop(x, y, strength) {
    ripples.set([x, y, 0, strength], next * 4);
    next = (next + 1) % RIPPLES;
  }

  /** The same swell as in the shader, so the sheets ride the waves that are drawn. */
  function slopeAt(x, y) {
    let [sx, sy] = [0.016 * Math.cos(x * 9 + clock * 0.9 + Math.sin(y * 5 + clock * 0.4)), 0.016 * Math.cos(y * 8 - clock * 0.8 + Math.sin(x * 6 - clock * 0.5))];
    for (let i = 0; i < RIPPLES * 4; i += 4) {
      const [dx, dy] = [x - ripples[i], y - ripples[i + 1]];
      const l = Math.hypot(dx, dy) + 1e-4;
      const off = l - ripples[i + 2] * 0.34;
      const push = Math.cos(off * 20) * Math.exp(-off * off * 60 - ripples[i + 2] * 1.3) * ripples[i + 3] * 0.16;
      sx += (dx / l) * push;
      sy += (dy / l) * push;
    }
    return [sx, sy];
  }

  function move(dt) {
    const span = wide / high;
    clock += dt;
    for (let i = 2; i < RIPPLES * 4; i += 4) ripples[i] += dt;
    for (const one of fish) {
      if (clock > one.until || Math.hypot(one.toX - one.x, one.toY - one.y) < 0.08) {
        one.toX = span * (0.08 + Math.random() * 0.84);
        one.toY = 0.1 + Math.random() * 0.42; // Above the greeting.
        one.until = clock + 9;
      }
      const wanted = Math.atan2(one.toY - one.y, one.toX - one.x);
      const off = Math.atan2(Math.sin(wanted - one.heading), Math.cos(wanted - one.heading));
      one.heading += Math.max(-1.1, Math.min(1.1, off)) * dt * 0.9;
      one.speed += (0.05 + Math.min(0.06, Math.abs(off) * 0.03) - one.speed) * dt;
      one.x += Math.cos(one.heading) * one.speed * dt;
      one.y += Math.sin(one.heading) * one.speed * dt;
      one.stroke += dt * (2 + one.speed * 45);
    }
    pointer.x += (pointer.toX - pointer.x) * (1 - Math.exp(-dt * 4));
    pointer.y += (pointer.toY - pointer.y) * (1 - Math.exp(-dt * 4));
  }

  function draw(most) {
    const scale = Math.min(devicePixelRatio, most);
    const [w, h] = [Math.round((wide + left) * scale), Math.round(high * scale)];
    if (!w || !h) return;
    if (canvas.width !== w || canvas.height !== h) for (const each of [canvas, scene]) Object.assign(each, { width: w, height: h });
    const span = wide / high;
    boxes.fill(0);
    sheets.forEach(({ node, x, y, w: halfW, h: halfH, turn }, i) => {
      const [sx, sy] = slopeAt(x / high, y / high);
      const [dx, dy] = [-pointer.x * 7 + Math.sin(clock * 0.31 + i * 2.1) * 5, -pointer.y * 7 + Math.cos(clock * 0.37 + i * 1.7) * 5];
      const now = turn + Math.sin(clock * 0.23 + i) * 1.6;
      node.style.transform = `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) rotateX(${(sy * 260).toFixed(2)}deg) rotateY(${(-sx * 260).toFixed(2)}deg) rotate(${now.toFixed(2)}deg)`;
      boxes.set([(x + dx) / high, (y + dy) / high, halfW / high, halfH / high], i * 4);
      turns[i] = (now * Math.PI) / 180;
    });
    for (let i = 0; i < LEAVES; i++) {
      // Around the edges, where nothing is written.
      const [side, line] = [[0.03, 0.05], [0.3, 0.03], [0.72, 0.06], [0.97, 0.4], [0.27, 0.56], [0.76, 0.55], [0.04, 0.6]][i];
      leaves.set([side * span + Math.sin(clock * 0.09 + i * 1.9) * 0.03, line + Math.cos(clock * 0.11 + i * 2.7) * 0.02, i * 2.3 + Math.sin(clock * 0.13 + i) * 0.4, 0.026 + (i % 3) * 0.009], i * 4);
    }
    const half = Math.min(span * 0.4, 0.62);
    gl.viewport(0, 0, w, h);
    gl.scissor(open === 1 ? Math.max(0, left - 80) * scale : 0, 0, w, h); // Nothing shows under the side bar. It moves up to 80 points in a frame.
    gl.uniform2f(places.size, w, h);
    gl.uniform2f(places.pointer, pointer.x, pointer.y);
    gl.uniform1f(places.time, clock);
    gl.uniform1f(places.open, open);
    gl.uniform1f(places.night, night);
    gl.uniform1f(places.origin, left / high);
    gl.uniform1f(places.ring, ring);
    gl.uniform4fv(places.ripples, ripples);
    gl.uniform4fv(places.sheets, boxes);
    gl.uniform1fv(places.turns, turns);
    gl.uniform4fv(places.leaves, leaves);
    gl.uniform4fv(places.fish, fish.flatMap(({ x, y, heading, stroke }) => [x, y, heading, stroke]));
    gl.uniform4f(places.wordAt, span / 2, high < 640 ? 0.24 : 0.33, half, half * (640 / 1536));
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
    const flow = Math.min(1, Math.max(0, (RESTS_AFTER + 4 - calm) / 4));
    night += (toNight - night) * (1 - Math.exp(-dt * 5));
    move(dt * flow);
    const moving = open !== target || ((target || ring >= 0) && flow > 0);
    draw(moving ? sharpness : 2);
    if (open === 1) ring = -1;
    if (open === target) settled();
    if (moving && showing && !document.hidden) frame = requestAnimationFrame(step);
  }
  function wake() {
    calm = 0;
    if (!showing || document.hidden) return;
    if (still.matches) { open = target; night = toNight; if (open) ring = -1; return draw(2); }
    if (frame) return;
    last = performance.now();
    frame = requestAnimationFrame(step);
  }

  canvas.parentElement.addEventListener('pointermove', (event) => {
    if (still.matches) return;
    const box = canvas.getBoundingClientRect();
    const [x, y] = [(event.clientX - box.left - left) / high, (event.clientY - box.top) / high];
    pointer.toX = (x / (wide / high)) * 2 - 1;
    pointer.toY = y * 2 - 1;
    if (Math.hypot(x - dropped[0], y - dropped[1]) > 0.12) {
      dropped = [x, y];
      drop(x, y, 0.09); // Many of these overlap in one quick stroke.
    }
    wake();
  });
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
      await document.fonts.load('italic 500 560px Newsreader', 'Samut').catch(() => {});
      writeWord();
    }
    if (showing) return;
    [showing, open] = [true, 0];
    const span = canvas.clientWidth / canvas.clientHeight;
    fish.forEach((one, i) => Object.assign(one, { x: span * (i ? 0.72 : 0.24), y: i ? 0.42 : 0.5, until: 0 }));
  }

  return {
    /** Lies under ice, and melts a zero into it as far as this says, from 0 to 1. The next show() opens the water. */
    async load(done) {
      ring = done;
      target = 0;
      await begin();
      measure();
      wake();
    },
    /** Floats these elements on the water. Each has its tilt, in degrees, in data-turn. */
    async show(nodes) {
      await begin();
      target = 1;
      sheets = nodes.map((node) => ({ node }));
      measure();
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
    /** A sheet has landed. */
    land(node) {
      const sheet = sheets.find((one) => one.node === node);
      if (sheet && !still.matches) drop(sheet.x / high, sheet.y / high, 0.1);
    },
    /** Typing sends rings from the message box, and the fish come to look. */
    nudge() {
      if (still.matches) return;
      const span = wide / high;
      drop(span * (0.3 + Math.random() * 0.4), 0.74, 0.12);
      fish.forEach((one, i) => Object.assign(one, { toX: span * (i ? 0.62 : 0.38), toY: 0.52, until: clock + 4 }));
      wake();
    },
    theme(dark) {
      toNight = dark ? 1 : 0;
      if (!showing) night = toNight;
      wake();
    },
  };
}
