/**
 * Claude, Codex and Gemini as small standing figures, in plain WebGL 2. One hidden canvas draws each figure once a frame,
 * and every answer on screen gets a copy, so a long chat costs no more than a short one.
 */
const WIDE = 82; // In CSS pixels, as in style.css.
const HIGH = 94;
const RESTS_AFTER = 20; // Seconds without the reader. Unless one is at work, the figures then stand still and nothing is drawn.
const order = ['claude', 'codex', 'gemini', 'grass']; // Grass is the other figure of Codex, chosen in Settings.

const corners = `#version 300 es
void main() { gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4. - 1., 0., 1.); }`;

const shapes = `#version 300 es
precision highp float;
uniform vec2 size;
uniform vec2 look;   // Where the reader's pointer is, -1 to 1.
uniform float time;
uniform float busy;  // 1 while this agent works.
uniform float blink; // 1 with closed eyes.
uniform int who;
out vec4 color;

mat2 turn(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
float box(vec3 p, vec3 b, float r) { vec3 q = abs(p) - b + r; return length(max(q, 0.)) + min(max(q.x, max(q.y, q.z)), 0.) - r; }
float ball(vec3 p, vec3 r) { float k = length(p / r); return k * (k - 1.) / max(length(p / (r * r)), 1e-4); }
float stick(vec3 p, vec3 a, vec3 b, float r) { vec3 q = p - a, d = b - a; return length(q - d * clamp(dot(q, d) / dot(d, d), 0., 1.)) - r; }
float join(float a, float b, float k) { float h = max(k - abs(a - b), 0.) / k; return min(a, b) - h * h * k * .25; }
float hash(vec3 p) { p = fract(p * .3183 + .1); p *= 17.; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float noise(vec3 p) {
  vec3 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x), mix(hash(i + vec3(0, 1, 1)), hash(i + 1.), f.x), f.y), f.z);
}

/** The body leans, breathes and hops. The feet stay on the floor unless it hops. */
float hop() { return busy * .1 * pow(abs(sin(time * 4.2)), 1.12); }
vec3 pose(vec3 p) {
  // Negative angle in SDF space turns the figure's front toward +x (right) when look.x is positive.
  p.xz = turn(-look.x * .65) * p.xz;
  p.y -= hop();
  return p;
}
vec3 lean(vec3 p) {
  p.y -= .3;
  p.y /= 1. + .018 * sin(time * 1.9) - busy * .05 * cos(time * 8.4);
  // Positive angle in SDF yz tilts the front down when look.y is positive (pointer below).
  p.yz = turn(look.y * .24) * p.yz;
  p.xy = turn(.025 * sin(time * .9) + busy * .05 * sin(time * 4.2)) * p.xy;
  p.y += .3;
  return p;
}

// x: distance. y: 0 body, 1 dark eyes, 2 white marks or a face, 3 limbs, 4 leaves, 5 cheeks.
vec2 nearer(vec2 a, vec2 b) { return a.x < b.x ? a : b; }

vec2 claude(vec3 p) {
  vec3 q = lean(p), s = vec3(abs(q.x), q.yz);
  float swing = busy * .13 * sin(time * 8.4) * sign(q.x) + .015 * sin(time * 1.9);
  float d = box(q - vec3(0, .92, 0), vec3(.58, .42, .36), .1);
  d = join(d, box(s - vec3(.66, .88 + swing, 0), vec3(.16, .13, .15), .06), .05);
  vec3 l = vec3(abs(abs(p.x) - .33) - .13, p.y - .28, abs(p.z) - .17);
  d = join(d, box(l, vec3(.085, .285, .1), .045), .05);
  vec3 qe = vec3(abs(q.x - look.x * .055), q.y + look.y * .04, q.z);
  return nearer(vec2(d, 0), vec2(box(qe - vec3(.27, 1.02, .35), vec3(.058, max(.13 * (1. - blink), .016), .03), .016), 1));
}

vec2 codex(vec3 p) {
  vec3 q = lean(p), s = vec3(abs(q.x), q.yz);
  float d = ball(q - vec3(0, .98, 0), vec3(.52, .44, .38));
  d = join(d, length(s - vec3(.42, .84, 0)) - .3, .1);
  d = join(d, length(q - vec3(-.27, 1.27, -.02)) - .3, .1);
  d = join(d, length(q - vec3(.2, 1.34, -.02)) - .34, .1);
  d = join(d, length(q - vec3(.5, 1.08, -.04)) - .26, .1);
  d = join(d, length(q - vec3(-.52, 1.05, -.04)) - .25, .1);
  vec2 all = vec2(d, 0);
  float up = busy * .12 * sin(time * 8.4) * sign(q.x);
  float limbs = min(stick(s, vec3(.62, .72, .08), vec3(.76, .56 + up, .16), .075), min(stick(vec3(abs(p.x), p.yz), vec3(.2, .6, 0), vec3(.21, .12, 0), .088), ball(vec3(abs(p.x), p.yz) - vec3(.22, .075, .06), vec3(.13, .08, .19))));
  all = nearer(all, vec2(limbs, 3));
  // The prompt sign is the face. It is pressed on, so it follows the body.
  float open = max(1. - blink, .12);
  vec2 f = q.xy - vec2(-.17, 1.03);
  f.y = abs(f.y / open);
  float sign2 = length(f - vec2(.13, 0) - vec2(-.15, .15) * clamp(dot(f - vec2(.13, 0), vec2(-.15, .15)) / .045, 0., 1.)) - .043;
  sign2 = min(sign2 * mix(open, 1., .4), length(vec2(max(abs(q.x - .2) - .11, 0.), q.y - .87)) - .043);
  return nearer(all, vec2(max(max(sign2, abs(d) - .022), .05 - q.z), 2));
}

vec2 grass(vec3 p) { // A sprout that dozes until it has work.
  vec3 q = lean(p), s = vec3(abs(q.x), q.yz), g = vec3(abs(p.x), p.yz);
  float up = busy * .12 * sin(time * 8.4) * sign(q.x);
  float head = box(q - vec3(0, .93, 0), vec3(.56, .39, .38), .28);
  float d = join(head, box(q - vec3(0, .43, 0), vec3(.25, .23, .2), .14), .06);
  d = min(d, stick(s, vec3(.24, .5, .03), vec3(.37, .36 + up, .09), .085));
  d = min(d, stick(g, vec3(.14, .3, 0), vec3(.14, .15, 0), .1));
  vec2 all = vec2(d, 0);
  all = nearer(all, vec2(ball(g - vec3(.15, .08, .05), vec3(.13, .085, .18)), 3));
  // The face is pressed on, each part a little further out than the one before.
  float front = .05 - q.z;
  all = nearer(all, vec2(max(max(ball(vec3(q.x, q.y - .91, 0), vec3(.42, .275, 1)), head - .012), front), 2));
  all = nearer(all, vec2(max(max(ball(vec3(s.x - .28, q.y - .81, 0), vec3(.075, .045, 1)), head - .018), front), 5));
  vec2 e = abs(vec2(abs(q.x - look.x * .04) - .19, q.y + look.y * .03 - .9 - .05 * busy)) - vec2(.05, .006 + .07 * busy * (1. - blink));
  all = nearer(all, vec2(max(max(length(max(e, 0.)) - .016, head - .026), front), 1));
  // The stem sways more than the head under it.
  vec3 l = q - vec3(0, 1.3, 0);
  l.xy = turn(.05 * sin(time * 1.3) + busy * .1 * sin(time * 8.4)) * l.xy;
  all = nearer(all, vec2(join(stick(l, vec3(0), vec3(.035, .14, 0), .04), stick(l, vec3(.035, .14, 0), vec3(0, .22, 0), .034), .03), 3));
  vec3 left = l - vec3(-.23, .28, .02), right = l - vec3(.25, .32, .02);
  left.xy = turn(-.22) * left.xy;
  right.xy = turn(.28) * right.xy;
  return nearer(all, vec2(min(ball(left, vec3(.25, .12, .13)), ball(right, vec3(.27, .125, .13))), 4));
}

float star(vec2 p, float r) { // Four points: what four discs at the corners leave free.
  p = sqrt(p * p + .0144); // Rounds the tips and the ridges that lead to them.
  return r - length(p - vec2(1.));
}
vec2 gemini(vec3 p) {
  vec3 q = lean(p);
  vec2 f = (q.xy - vec2(0, 1.05)) / .98;
  float d = star(f, .935) * .98;
  d = length(vec2(max(d + .3, 0.), q.z * 1.05)) - .3;
  d = max(d, length(q - vec3(0, 1.05, 0)) - .95) - .03;
  vec2 all = vec2(d * .8, 0);
  float up = busy * .14 * sin(time * 8.4) * sign(q.x);
  vec3 s = vec3(abs(q.x), q.yz);
  vec3 g = vec3(abs(p.x), p.yz);
  float limbs = min(stick(s, vec3(.36, .8, .02), vec3(.56, .6 + up, .14), .062), min(stick(g, vec3(.24, .76, 0), vec3(.25, .12, 0), .072), ball(g - vec3(.26, .07, .06), vec3(.115, .075, .175))));
  all = nearer(all, vec2(limbs, 3));
  vec3 qe = vec3(abs(q.x - look.x * .045), q.y + look.y * .035, q.z);
  float eyes = ball(qe - vec3(.125, 1.08, .29), vec3(.05, max(.092 * (1. - blink), .014), .05));
  return nearer(all, vec2(eyes, 1));
}

vec2 map(vec3 p) {
  p = pose(p);
  return who == 0 ? claude(p) : who == 1 ? codex(p) : who == 3 ? grass(p) : gemini(p);
}
vec3 normal(vec3 p) {
  vec2 e = vec2(1, -1) * .0012;
  return normalize(e.xyy * map(p + e.xyy).x + e.yyx * map(p + e.yyx).x + e.yxy * map(p + e.yxy).x + e.xxx * map(p + e.xxx).x);
}
float shadow(vec3 p, vec3 to) {
  float lit = 1., t = .03;
  for (int i = 0; i < 20 && t < 2.2; i++) {
    float d = map(p + to * t).x;
    lit = min(lit, .5 + .5 * d / (.09 * t));
    if (lit < 0.) break;
    t += clamp(d, .03, .2);
  }
  lit = max(lit, 0.);
  return lit * lit * (3. - 2. * lit);
}
float corner(vec3 p, vec3 n) {
  float dark = 0., weight = 1.;
  for (int i = 1; i < 5; i++) { float h = .055 * float(i); dark += (h - map(p + n * h).x) * weight; weight *= .72; }
  return clamp(1. - 2.1 * dark, 0., 1.);
}

vec3 paint(vec3 p, float part) {
  if (part == 1.) return vec3(.012, .01, .012);
  if (who == 3) return part == 2. ? vec3(.95, .68, .48) : part == 3. ? vec3(.24, .085, .03) : part == 4. ? vec3(.30, .52, .04) : part == 5. ? vec3(.95, .28, .22) : vec3(.72, .56, .34);
  if (part == 2.) return vec3(.93, .95, 1.);
  if (who == 0) return vec3(.62, .135, .07);
  if (who == 1) return part == 3. ? vec3(.07, .12, .62) : mix(vec3(.10, .17, .86), vec3(.42, .55, 1.), smoothstep(.55, 1.6, p.y));
  vec3 c = mix(vec3(.05, .22, .92), vec3(.34, .15, .80), smoothstep(-.45, .2, p.x + (p.y - 1.) * .5));
  c = mix(c, vec3(.85, .17, .32), smoothstep(.12, .75, p.x + (p.y - 1.) * .5));
  return part == 3. ? c * .75 : c;
}

void main() {
  vec2 uv = (gl_FragCoord.xy - .5 * size) / size.y;
  vec3 eye = vec3(0, 1.5, 7.), ray = normalize(vec3(uv.x, uv.y - .265, -3.05)), light = normalize(vec3(-.55, 1.05, .8));
  float t = 5.8, near = 1., pixel = 1. / (size.y * 3.05);
  vec2 hit = vec2(1);
  bool found = false;
  for (int i = 0; i < 72 && t < 8.6; i++) {
    hit = map(eye + ray * t);
    if (hit.x < .0006 * t * .3) { found = true; break; }
    near = min(near, hit.x / (t * pixel));
    t += hit.x * .9;
  }
  vec4 back = vec4(0);
  float floorAt = -eye.y / ray.y;
  if (ray.y < 0.) {
    vec3 p = eye + ray * floorAt;
    float r = length(p.xz / vec2(1.15, .95));
    float under = 1. - corner(p, vec3(0, 1, 0));
    back.a = clamp((.5 * under + .24 * (1. - shadow(p + vec3(0, .01, 0), light))) * smoothstep(1., .35, r), 0., .6);
  }
  if (!found) {
    // A soft edge where the ray only just misses.
    if (near > 1.) { color = back; return; }
    t = 5.8;
    float best = 1e3, at = t;
    for (int i = 0; i < 48 && t < 8.6; i++) { float d = map(eye + ray * t).x; if (d / t < best) { best = d / t; at = t; } t += max(d * .9, .002); }
    t = at; hit = map(eye + ray * t);
  }
  vec3 p = eye + ray * t, n = normal(p), own = pose(p);
  if (who == 0 && hit.y == 0.) { // Felt-like clay.
    vec3 g = own * 34.;
    float h = noise(g);
    n = normalize(n + .11 * (vec3(noise(g + vec3(.3, 0, 0)), noise(g + vec3(0, .3, 0)), noise(g + vec3(0, 0, .3))) - h));
  }
  float rough = hit.y == 1. ? .12 : who == 0 ? .62 : who == 1 ? .3 : who == 3 ? .5 : .2;
  vec3 base = paint(own, hit.y), view = -ray, halfway = normalize(light + view);
  float facing = max(dot(n, view), 0.), sun = max(dot(n, light), 0.), lit = sun > 0. ? shadow(p + n * .012, light) : 0., open = corner(p, n);
  float a = rough * rough, nh = max(dot(n, halfway), 0.), bend = nh * nh * (a * a - 1.) + 1.;
  float shine = a * a / (3.14 * bend * bend) * (.04 + .96 * pow(1. - max(dot(view, halfway), 0.), 5.)) / (4. * mix(facing, 1., .5) * mix(sun, 1., .5));
  float edge = pow(1. - facing, 4.);
  vec3 sky = mix(vec3(.62, .58, .54), vec3(.95, 1.02, 1.1), n.y * .5 + .5);
  vec3 c = base * (sky * .62 * open + vec3(2.1, 1.98, 1.82) * sun * lit);
  c += base * base * .35 * smoothstep(-.5, .6, dot(n, light)) * open; // Light that has gone through the material.
  // A window above and a dim room around, mirrored in the smooth ones.
  vec3 mirror = reflect(ray, n);
  float window = smoothstep(.62, .8, mirror.y) * smoothstep(-.5, .1, mirror.z) * .9 + smoothstep(-.2, .9, mirror.y) * .35;
  c += window * (.045 + .7 * edge) * (1. - rough) * open + shine * sun * lit * 2. + edge * .16 * sky * open;
  c *= .62;
  c = c * (2.51 * c + .03) / (c * (2.43 * c + .59) + .14); // The usual film curve.
  c = pow(clamp(c, 0., 1.), vec3(1. / 2.2));
  float cover = found ? 1. : clamp(1. - near, 0., 1.);
  color = mix(back, vec4(c, 1.), cover);
}`;

function build(gl) {
  const program = gl.createProgram();
  for (const [type, text] of [[gl.VERTEX_SHADER, corners], [gl.FRAGMENT_SHADER, shapes]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, text);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  return Object.fromEntries(['size', 'look', 'time', 'busy', 'blink', 'who'].map((name) => [name, gl.getUniformLocation(program, name)]));
}

/** Critically-damped spring: glides smoothly into motion and settles with zero overshoot. */
function damp(current, target, velocity, smoothTime, dt) {
  const omega = 2 / Math.max(0.001, smoothTime);
  const x = omega * dt;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const change = current - target;
  const temp = (velocity + omega * change) * dt;
  return [target + (change + temp) * exp, (velocity - omega * temp) * exp];
}

/** Returns a function that makes the figure of an agent, or null where they can't be drawn. */
export function createFigures() {
  const scene = document.createElement('canvas');
  const gl = scene.getContext('webgl2', { antialias: false, powerPreference: 'low-power' });
  const places = gl && build(gl);
  if (!places) return null;
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const kinds = new Map(); // The last picture of each figure, at rest and at work.
  const seen = new Set();
  const pointer = { x: null, y: 0 };
  let [frame, last, clock, calm, slow, lost] = [0, 0, 0, 0, 0, false];
  let sharpness = Math.min(2, devicePixelRatio);

  function paint(name, busy, node, dt = 0.016) {
    const key = `${name} ${busy}`;
    if (!kinds.has(key)) {
      // Carry over the agent's current gaze so switching busy/idle never snaps back to center.
      const sibling = kinds.get(`${name} ${!busy}`);
      kinds.set(key, {
        picture: document.createElement('canvas'),
        look: sibling ? [...sibling.look] : [0, 0],
        lookVel: sibling ? [...sibling.lookVel] : [0, 0],
        busyVal: busy && !still.matches && sibling ? sibling.busyVal : (busy && !still.matches ? 1 : 0),
        busyVel: 0,
      });
    }
    const kind = kinds.get(key);
    const scale = Math.max(1, Math.min(sharpness, devicePixelRatio));
    const [width, height] = [Math.round(WIDE * scale), Math.round(HIGH * scale)];
    if (lost) return kind.picture;
    for (const each of [scene, kind.picture]) if (each.width !== width || each.height !== height) Object.assign(each, { width, height });
    const targetBusy = busy && !still.matches ? 1 : 0;
    if (still.matches) {
      kind.busyVal = targetBusy;
      kind.busyVel = 0;
      kind.lookVel = [0, 0];
    } else {
      [kind.busyVal, kind.busyVel] = damp(kind.busyVal, targetBusy, kind.busyVel, 0.24, dt);
      if (Math.abs(targetBusy - kind.busyVal) < 0.001 && Math.abs(kind.busyVel) < 0.001) [kind.busyVal, kind.busyVel] = [targetBusy, 0];
      if (node && pointer.x !== null) {
        const box = node.getBoundingClientRect();
        const to = [
          Math.max(-1, Math.min(1, (pointer.x - box.left - box.width / 2) / 280)),
          Math.max(-1, Math.min(1, (pointer.y - box.top - box.height / 2) / 220)),
        ];
        for (let i = 0; i < 2; i++) {
          [kind.look[i], kind.lookVel[i]] = damp(kind.look[i], to[i], kind.lookVel[i], 0.16, dt);
          if (Math.abs(to[i] - kind.look[i]) < 0.001 && Math.abs(kind.lookVel[i]) < 0.001) [kind.look[i], kind.lookVel[i]] = [to[i], 0];
        }
      }
    }
    const beat = (clock + order.indexOf(name) * 1.3) % 4.3; // They don't blink together.
    const rawBlink = Math.max(0, 1 - Math.abs(beat - 4.15) / 0.11);
    const smoothBlink = rawBlink * rawBlink * (3 - 2 * rawBlink);
    gl.viewport(0, 0, width, height);
    gl.uniform2f(places.size, width, height);
    gl.uniform2f(places.look, ...kind.look);
    gl.uniform1f(places.time, clock + order.indexOf(name) * 2.1);
    gl.uniform1f(places.busy, kind.busyVal);
    gl.uniform1f(places.blink, smoothBlink);
    gl.uniform1i(places.who, order.indexOf(name));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const pen = kind.picture.getContext('2d');
    pen.clearRect(0, 0, width, height);
    pen.drawImage(scene, 0, 0);
    return kind.picture;
  }
  function copy(node, picture) {
    if (node.width !== picture.width || node.height !== picture.height) Object.assign(node, { width: picture.width, height: picture.height });
    const pen = node.getContext('2d');
    pen.clearRect(0, 0, node.width, node.height);
    pen.drawImage(picture, 0, 0);
  }

  function step(now) {
    frame = 0;
    const dt = Math.min(0.1, Math.max(0.001, (now - last) / 1000));
    last = now;
    // Lower resolution when frames run slow instead of freezing the figures permanently.
    if (dt > 0.06 && ++slow % 4 === 0) sharpness = Math.max(1, sharpness * 0.8);
    calm += dt;
    const hasBusy = [...seen].some((node) => node.dataset.busy === 'true');
    // Ease breathing speed down smoothly before resting instead of halting mid-frame.
    const flow = hasBusy ? 1 : Math.min(1, Math.max(0, (RESTS_AFTER + 2.5 - calm) / 2.5));
    clock += dt * flow;
    const drawn = new Map();
    for (const node of seen) {
      if (!node.isConnected) { seen.delete(node); eyes.unobserve(node); continue; }
      if (node.offsetParent === null) continue; // Hidden pane (e.g. narrow split): pause drawing.
      const key = `${node.dataset.name} ${node.dataset.busy}`;
      if (!drawn.has(key)) drawn.set(key, paint(node.dataset.name, node.dataset.busy === 'true', node, dt));
      copy(node, drawn.get(key));
    }
    wake(false);
  }
  function wake(moved = true) {
    if (moved) calm = 0;
    const activeKeys = new Set([...seen].map((node) => `${node.dataset.name} ${node.dataset.busy}`));
    const settling = [...activeKeys].some((key) => {
      const kind = kinds.get(key);
      return kind && (Math.hypot(kind.lookVel[0], kind.lookVel[1]) > 0.002 || Math.abs(kind.busyVel) > 0.002);
    });
    const resting = calm > RESTS_AFTER + 2.5 && !settling && ![...seen].some((node) => node.dataset.busy === 'true');
    if (frame || lost || still.matches || document.hidden || !seen.size || resting) return;
    if (moved) last = performance.now();
    frame = requestAnimationFrame(step);
  }
  const eyes = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) if (isIntersecting) seen.add(target); else { seen.delete(target); if (!target.isConnected) eyes.unobserve(target); }
    wake();
  });
  addEventListener('pointermove', (event) => { [pointer.x, pointer.y] = [event.clientX, event.clientY]; wake(); }, { passive: true });
  document.addEventListener('visibilitychange', () => wake());
  scene.addEventListener('webglcontextlost', () => { lost = true; });

  return (name, busy) => {
    const old = kinds.get(`${name} ${busy}`);
    if (lost && !old) return null;
    const node = Object.assign(document.createElement('canvas'), { className: 'figure' });
    Object.assign(node.dataset, { name, busy });
    node.setAttribute('aria-hidden', 'true'); // The heading still says the name.
    copy(node, old?.picture ?? paint(name, busy));
    eyes.observe(node);
    return node;
  };
}
