/**
 * The folding book on the first page: a สมุดไทย, one long sheet folded back and forth, written in gold on black.
 * The leaves that face the reader carry the latest chats. It draws only while something moves.
 */
const LEAVES = 6; // Leaves with writing. Between each two is a leaf that lies flat.
const PANELS = LEAVES * 2;
const [WIDTH, HEIGHT, DEPTH] = [4.7, 0.62, 0.9];
const [CELL_W, CELL_H] = [1792, 236];
const CLOSED = 1.5;
const OPEN = 0.72;
const LEAN = 0.98; // How far the whole sheet leans back.
const START = [-1.12, 1.7]; // Where the first crease lies, as y and z: just above the message box.

const vertex = `#version 300 es
layout(location=0) in vec2 at;
uniform vec4 crease[${PANELS}]; // y and z where each panel starts and ends
uniform mat4 view;
uniform float belly;
out vec2 uv; out vec3 world; out vec3 normal; flat out int panel;
void main() {
  panel = gl_InstanceID;
  vec4 c = crease[panel];
  vec2 along = c.zw - c.xy;
  vec2 side = normalize(vec2(along.y, -along.x) + 1e-6);
  float side_ = panel % 2 == 0 ? 1.0 : -1.0;
  float bend = sin(at.y * 3.14159) * (belly + .02 * cos(at.x * 3.0));
  vec2 p = c.xy + along * at.y + side * bend * side_;
  vec2 t = along + side * side_ * cos(at.y * 3.14159) * 3.14159 * belly;
  world = vec3((at.x - .5) * ${WIDTH.toFixed(2)}, p);
  normal = normalize(cross(vec3(1, 0, 0), vec3(0, t)));
  uv = at;
  gl_Position = view * vec4(world, 1);
}`;

const fragment = `#version 300 es
precision highp float;
in vec2 uv; in vec3 world; in vec3 normal; flat in int panel;
uniform sampler2D page;
uniform vec3 eye, light, paper, gold, red;
uniform float written, hovered, sheen;
out vec4 color;
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
float grain(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + 1.), f.x), f.y); }
void main() {
  bool leaf = panel % 2 == 0;
  float row = leaf ? float(panel / 2) : ${LEAVES}.0;
  vec3 ink = texture(page, vec2(uv.x, (row + 1. - uv.y) / ${LEAVES + 1}.0)).rgb;
  // The writing appears from left to right, leaf by leaf.
  float reach = written * 1.6 - row * .12;
  ink.r *= leaf ? smoothstep(uv.x - .04, uv.x + .02, reach) : clamp(written, 0., 1.);
  vec3 v = normalize(eye - world);
  vec3 n = normalize(normal);
  if (dot(n, v) < 0.) n = -n;
  float fibre = grain(uv * vec2(420, 46)) * .6 + grain(uv * vec2(70, 12)) * .4;
  n = normalize(n + (fibre - .5) * .1);
  vec3 l = normalize(light - world);
  float shine = max(dot(n, normalize(l + v)), 0.);
  float soft = smoothstep(.1, .8, paper.r); // White paper lets light through, so its shadows are pale.
  float lit = mix(.22, .72, soft) + mix(.78, .34, soft) * max(dot(n, l), 0.);
  // Creases that go away from the reader are dark, and those that come forward are worn.
  float valley = leaf ? uv.y : 1. - uv.y;
  lit *= mix(1., .3, smoothstep(.72, 1., leaf ? 1. - uv.y : uv.y) * mix(.8, .4, soft));
  float worn = smoothstep(.975, 1., valley) * (.4 + .6 * fibre);
  vec3 base = paper * mix(.72 + .5 * fibre, .93 + .14 * fibre, soft) * lit + paper * worn * .9 + pow(shine, 22.) * sheen * vec3(1, .93, .8);
  vec3 metal = gold * (.34 + .8 * lit) + gold * pow(shine, 34.) * 1.7 + pow(shine, 160.) * vec3(1, .95, .8) * sheen * 4.;
  vec3 c = mix(base, metal, ink.r * (.9 + .1 * fibre));
  c = mix(c, red * (.3 + .6 * lit) + pow(shine, 40.) * sheen * red, ink.g * .8);
  if (hovered == float(panel)) c += gold * (.07 + .35 * ink.r);
  float edge = smoothstep(0., .004, uv.x) * smoothstep(1., .996, uv.x);
  float fade = edge * (1. - smoothstep(1.6, 4.2, -world.z));
  c = (1. - exp(-c * 1.5)) * .98; // Bright gold stays gold.
  color = vec4(c * fade, fade);
}`;

const ease = (t) => 1 - (1 - Math.min(1, Math.max(0, t))) ** 4;
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

function multiply(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return out;
}

/** Returns null when WebGL 2 is missing. The page then keeps its still picture. */
export function createBook(canvas, onPick) {
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: true, powerPreference: 'low-power' });
  if (!gl) return null;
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
  const at = Object.fromEntries(['crease', 'view', 'belly', 'eye', 'light', 'paper', 'gold', 'red', 'written', 'hovered', 'sheen'].map((name) => [name, gl.getUniformLocation(program, name)]));

  const [across, down] = [24, 10];
  const grid = [];
  for (let x = 0; x < across; x++) for (let y = 0; y < down; y++) {
    const [a, b, c, d] = [x / across, y / down, (x + 1) / across, (y + 1) / down];
    grid.push(a, b, c, b, a, d, a, d, c, b, c, d);
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(grid), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.enable(gl.DEPTH_TEST);

  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const creases = new Float32Array(PANELS * 4);
  let chats = [];
  let view = new Float32Array(16);
  let showing = false;
  let frame = 0;
  let last = 0;
  let unfolded = 0; // 0 is closed, 1 is open.
  let target = 1;
  let written = 0;
  let energy = 0; // Of the ripple that runs through the folds.
  let clock = 0;
  let hovered = -1;
  const pointer = { x: 0.25, y: 0.3, toX: 0.25, toY: 0.3 };
  let settled = () => {};

  /** The red channel is gold ink and the green one is red ink, so a theme can change the colors. */
  function write() {
    const page = document.createElement('canvas');
    page.width = CELL_W;
    page.height = CELL_H * (LEAVES + 1);
    const pen = page.getContext('2d');
    pen.globalCompositeOperation = 'lighter';
    pen.textBaseline = 'middle';
    for (let row = 0; row <= LEAVES; row++) {
      const top = row * CELL_H;
      pen.strokeStyle = '#0f0';
      pen.lineWidth = 3;
      pen.strokeRect(46, top + 26, CELL_W - 92, CELL_H - 52);
      pen.lineWidth = 1.5;
      pen.strokeRect(56, top + 36, CELL_W - 112, CELL_H - 72);
      if (row === LEAVES) continue;
      const chat = chats[row];
      pen.fillStyle = '#f00';
      pen.font = '700 88px Srisakdi, "Sukhumvit Set", sans-serif';
      pen.fillText('๏', 92, top + CELL_H / 2 + 4);
      if (chat) {
        let title = chat.title.replace(/\s+/g, ' ');
        const letters = [...new Intl.Segmenter('th').segment(title)].map(({ segment }) => segment);
        while (letters.length > 1 && pen.measureText(title).width > CELL_W - 470) {
          letters.pop();
          title = `${letters.join('').trimEnd()}…`;
        }
        pen.fillText(title, 176, top + CELL_H / 2 + 4);
        pen.fillStyle = '#0f0';
        pen.font = '500 38px "Sukhumvit Set", Thonburi, sans-serif';
        pen.textAlign = 'right';
        pen.fillText(new Date(chat.updatedAt).toLocaleDateString('th-TH', { day: 'numeric', month: 'short' }), CELL_W - 92, top + CELL_H / 2);
        pen.textAlign = 'left';
      } else {
        pen.globalAlpha = 0.42;
        pen.fillRect(176, top + CELL_H / 2 + 26, CELL_W - 400, 2.5);
        pen.fillText('๛', CELL_W - 190, top + CELL_H / 2 + 4);
        pen.globalAlpha = 1;
      }
    }
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, page);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const sharper = gl.getExtension('EXT_texture_filter_anisotropic');
    if (sharper) gl.texParameterf(gl.TEXTURE_2D, sharper.TEXTURE_MAX_ANISOTROPY_EXT, 8);
  }

  function lay() {
    let [y, z] = START;
    for (let i = 0; i < PANELS; i++) {
      // The front folds open first.
      const open = ease(unfolded * 1.9 - (i / PANELS) * 0.9);
      const fold = CLOSED + (OPEN - CLOSED) * open + Math.sin(i * 0.85 - clock * 5) * 0.09 * energy;
      const angle = LEAN + (i % 2 ? fold : -fold);
      const length = i % 2 ? DEPTH : HEIGHT;
      const next = [y + Math.cos(angle) * length, z - Math.sin(angle) * length];
      creases.set([y, z, ...next], i * 4);
      [y, z] = next;
    }
  }

  function look() {
    const ratio = canvas.width / canvas.height;
    // A narrow window steps back, so the sheet still fits.
    const distance = 6.2 * Math.max(1, 1.5 / ratio);
    const turn = -0.2 + pointer.x * 0.16;
    const tilt = 0.3 + pointer.y * 0.07;
    const [cy, sy, cx, sx] = [Math.cos(turn), Math.sin(turn), Math.cos(tilt), Math.sin(tilt)];
    const model = new Float32Array([cy, sx * sy, -cx * sy, 0, 0, cx, sx, 0, sy, -sx * cy, cx * cy, 0, 0, -0.12, -distance, 1]);
    const focal = 1 / Math.tan(0.34);
    const [near, far] = [0.5, 30];
    view = multiply(new Float32Array([focal / ratio, 0, 0, 0, 0, focal, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]), model);
    // The camera's place is the model turned back.
    return [-(model[0] * 0 + model[1] * -0.12 + model[2] * -distance), -(model[5] * -0.12 + model[6] * -distance), -(model[9] * -0.12 + model[10] * -distance)];
  }

  function draw() {
    const scale = Math.min(devicePixelRatio, 2);
    const [w, h] = [Math.round(canvas.clientWidth * scale), Math.round(canvas.clientHeight * scale)];
    if (!w || !h) return;
    if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h });
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    lay();
    gl.uniform3fv(at.eye, look());
    gl.uniformMatrix4fv(at.view, false, view);
    gl.uniform4fv(at.crease, creases);
    gl.uniform1f(at.belly, 0.035);
    gl.uniform3f(at.light, pointer.x * 3.4 - 0.9, 1.2 - pointer.y * 1.3, 4.6);
    gl.uniform1f(at.written, written);
    gl.uniform1f(at.hovered, hovered);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, grid.length / 2, PANELS);
    let c2 = document.getElementById('dbg'); if (!c2) { c2 = document.createElement('canvas'); c2.id = 'dbg'; c2.width = 300; c2.height = 160; document.body.append(c2); c2.style.cssText = 'position:fixed;right:0;top:0;z-index:99'; } c2.getContext('2d').drawImage(canvas, 0, 0, 300, 160); window.REDRAW = draw;
    const D = (window.DBG ??= { n: 0 }); D.n++; D.size = [w, h]; D.unf = unfolded; D.wr = written; D.t = Math.round(performance.now());
    const px = new Uint8Array(4 * 9); for (let i = 0; i < 9; i++) { const one = new Uint8Array(4); gl.readPixels(Math.round(w * .5), Math.round(h * (i + .5) / 9), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one); px.set(one, i * 4); } D.px = [...px].join(','); D.err = gl.getError(); D.lost = gl.isContextLost();
  }

  function step(now) {
    frame = 0;
    const dt = Math.min(0.05, (now - last) / 1000 || 0.016);
    last = now;
    clock += dt;
    if (still.matches) [unfolded, written, energy] = [target, target, 0];
    unfolded = target ? Math.min(1, unfolded + dt / 1.9) : Math.max(0, unfolded - dt / 0.5);
    if (target && unfolded > 0.45) written = Math.min(1.1, written + dt / 1.5);
    energy *= Math.exp(-dt * 1.7);
    if (!still.matches) {
      pointer.x += (pointer.toX - pointer.x) * (1 - Math.exp(-dt * 5));
      pointer.y += (pointer.toY - pointer.y) * (1 - Math.exp(-dt * 5));
    }
    draw();
    const moving = unfolded !== target || (target && written < 1.1 && !still.matches) || energy > 0.01
      || (!still.matches && Math.abs(pointer.toX - pointer.x) + Math.abs(pointer.toY - pointer.y) > 0.002);
    if (unfolded === target) settled();
    if (moving) wake();
  }
  function wake() {
    if (frame || !showing || document.hidden) return;
    if (performance.now() - last > 100) last = performance.now();
    frame = requestAnimationFrame(step);
  }

  /** Which leaf is under the pointer? The nearest one is the lowest, so it wins. */
  function leafAt(event) {
    const box = canvas.getBoundingClientRect();
    const [px, py] = [((event.clientX - box.left) / box.width) * 2 - 1, 1 - ((event.clientY - box.top) / box.height) * 2];
    for (let i = 0; i < Math.min(LEAVES, chats.length); i++) {
      const [y0, z0, y1, z1] = creases.subarray(i * 8, i * 8 + 4);
      const corners = [[-1, y0, z0], [1, y0, z0], [1, y1, z1], [-1, y1, z1]].map(([side, y, z]) => {
        const x = (side * WIDTH) / 2;
        const w = view[3] * x + view[7] * y + view[11] * z + view[15];
        return [(view[0] * x + view[4] * y + view[8] * z + view[12]) / w, (view[1] * x + view[5] * y + view[9] * z + view[13]) / w];
      });
      if (corners.every(([x, y], n) => { const [a, b] = corners[(n + 1) % 4]; return (a - x) * (py - y) - (b - y) * (px - x) >= 0; })) return i;
    }
    return -1;
  }
  canvas.addEventListener('pointermove', (event) => {
    const box = canvas.getBoundingClientRect();
    pointer.toX = clamp(((event.clientX - box.left) / box.width) * 2 - 1, -1, 1);
    pointer.toY = clamp(((event.clientY - box.top) / box.height) * 2 - 1, -1, 1);
    const leaf = leafAt(event);
    if (leaf * 2 !== hovered) hovered = leaf < 0 ? -1 : leaf * 2;
    canvas.style.cursor = leaf < 0 ? '' : 'pointer';
    wake();
  });
  canvas.addEventListener('pointerleave', () => { hovered = -1; pointer.toX = 0.25; pointer.toY = 0.3; wake(); });
  canvas.addEventListener('click', (event) => { const leaf = leafAt(event); if (leaf >= 0) onPick(chats[leaf].id); });
  canvas.addEventListener('webglcontextlost', () => { showing = false; canvas.hidden = true; });
  document.addEventListener('visibilitychange', wake);
  new ResizeObserver(() => { if (showing) { draw(); wake(); } }).observe(canvas);

  const book = {
    async show(list) {
      const changed = JSON.stringify(list) !== JSON.stringify(chats);
      chats = list;
      if (!showing) [showing, target, unfolded, written] = [true, 1, 0, 0];
      if (changed || !book.ready) {
        await Promise.all(['ก', 'A'].map((letter) => document.fonts.load('700 88px Srisakdi', letter))).catch(() => {});
        write();
        book.ready = true;
      }
      wake(); (window.DBG ??= { n: 0 }).shown = performance.now() | 0; const e = gl.getExtension('WEBGL_debug_renderer_info'); window.DBG.r = e && gl.getParameter(e.UNMASKED_RENDERER_WEBGL);
    },
    /** Folds the book away. Resolves once it is closed. */
    hide: () => new Promise((resolve) => {
      if (!showing || document.hidden || still.matches) { showing = false; return resolve(); }
      target = 0;
      hovered = -1;
      settled = () => { showing = false; settled = () => {}; resolve(); };
      wake();
    }),
    /** Typing makes the folds move. */
    nudge() { energy = Math.min(1, energy + 0.22); wake(); },
    theme(dark) {
      gl.uniform3fv(at.paper, dark ? [0.06, 0.049, 0.038] : [1.5, 1.45, 1.28]);
      gl.uniform3fv(at.gold, dark ? [0.8, 0.52, 0.17] : [0.1, 0.09, 0.08]);
      gl.uniform3fv(at.red, dark ? [0.62, 0.17, 0.1] : [0.66, 0.16, 0.08]);
      gl.uniform1f(at.sheen, dark ? 0.16 : 0.05);
      wake();
    },
  };
  return book;
}
