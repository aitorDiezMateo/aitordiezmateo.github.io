// Samples the flow-matching networks on the GPU and draws the resulting points.
// Every shape starts from the same Gaussian noise, so any two shapes meet at t = 0.
// The whole trajectory is kept, which makes scrubbing with the scroll free.

const STEPS = 24;
const NOISE = 0.75; // must match model/train.py
const IN = 74, WIDTH = 128;
const LAYOUT = [["B", 32, 2], ["aw", WIDTH, IN], ["ab", WIDTH], ["bw", WIDTH, WIDTH], ["bb", WIDTH], ["cw", WIDTH, WIDTH], ["cb", WIDTH], ["ow", 2, WIDTH], ["ob", 2]];

const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D; precision highp sampler2DArray;
`;
const FULLSCREEN = HEAD + `void main(){ vec2 p = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4. - 1.; gl_Position = vec4(p, 0, 1); }`;

// The network runs one layer per pass. A single shader with the whole network is
// simpler, but Direct3D unrolls it and takes many seconds to compile.
// Activations live in an 8x4 mosaic: tile j holds units 4j to 4j+3 of every point.
const TILE = `
uniform int side;
ivec2 tile(int j) { return side * ivec2(j & 7, j >> 3); }
`;
const FEATURES = HEAD + TILE + `
uniform sampler2DArray path; uniform sampler2D v0; uniform int k; uniform float t, dt; uniform vec4 Bx[8], By[8];
out vec4 o;
void main() {
  ivec2 f = ivec2(gl_FragCoord.xy), i = f % side; int j = f.x / side + 8 * (f.y / side);
  vec2 x = texelFetch(path, ivec3(i, k), 0).xy + dt * texelFetch(v0, i, 0).xy;
  vec4 q = t * vec4(1, 2, 4, 8) * 1.57079633, sn = sin(q), cs = cos(q), p = Bx[j & 7] * x.x + By[j & 7] * x.y;
  o = j < 8 ? sin(p) : j < 16 ? cos(p) : j == 16 ? vec4(x, sn.xy) : j == 17 ? vec4(sn.zw, cs.xy) : vec4(cs.zw, 0, 0);
}`;
const DENSE = HEAD + TILE + `
uniform sampler2D w, h; uniform int weights, bias, cols; uniform float hidden, residual;
out vec4 o;
vec4 at(int i) { return texelFetch(w, ivec2(i & 255, i >> 8), 0); }
void main() {
  ivec2 f = ivec2(gl_FragCoord.xy), i = f % side; int j = f.x / side + 8 * (f.y / side), b = weights + j * cols * 4;
  vec4 s = at(bias + j);
  for (int c = 0; c < cols; c++) {
    vec4 x = texelFetch(h, i + tile(c), 0);
    s += at(b) * x.x + at(b + 1) * x.y + at(b + 2) * x.z + at(b + 3) * x.w;
    b += 4;
  }
  o = mix(s, s / (1. + exp(-s)), hidden) + residual * texelFetch(h, f, 0);
}`;
// Heun update
const ADVANCE = HEAD + `
uniform sampler2DArray path; uniform sampler2D v0, v1; uniform int k; uniform float dt;
out vec4 o;
void main() { ivec2 i = ivec2(gl_FragCoord.xy); o = vec4(texelFetch(path, ivec3(i, k), 0).xy + .5 * dt * (texelFetch(v0, i, 0).xy + texelFetch(v1, i, 0).xy), 0, 1); }`;

const POINTS = HEAD + `
uniform sampler2DArray path; uniform int side; uniform float s, size, time, alpha, push, reach, lag, start; uniform vec2 view, center, scale, mouse; uniform vec3 ripple;
uniform vec4 text[4]; uniform vec3 map[5];
out vec4 color;
float hash(float n) { return fract(sin(n) * 43758.5453); }
void main() {
  ivec2 i = ivec2(gl_VertexID % side, gl_VertexID / side);
  float f = clamp(s, 0., 1.) * ${STEPS}., id = float(gl_VertexID);
  int a = int(min(f, ${STEPS - 1}.));
  vec2 n = texelFetch(path, ivec3(i, 0), 0).xy;
  vec2 p = mix(texelFetch(path, ivec3(i, a), 0).xy, texelFetch(path, ivec3(i, a + 1), 0).xy, f - float(a));
  p = center + vec2(p.x, -p.y) * scale;
  float r1 = hash(id * 12.9898), r2 = hash(id * 78.233);
  p += vec2(sin(time * (.6 + r1) + r2 * 40.), cos(time * (.6 + r2) + r1 * 40.)) * mix(5., 1.1, s);
  vec2 d = p - mouse;
  p += normalize(d + 1e-3) * exp(-dot(d, d) / (reach * reach)) * push * reach * .61;
  // Touch only: points trail behind the scroll, and a tap sends a ring through them
  p.y += lag * (.15 + r1 * r1);
  d = p - ripple.xy;
  float ring = (length(d) - ripple.z * 620.) / 58.;
  p += normalize(d + 1e-3) * exp(-ring * ring) * 46. * max(0., 1. - ripple.z);
  // Curves that do not start at the screen edge fade in instead of being cut
  float clear = mix(1., smoothstep(start, start + view.x * .11, p.x), step(1., start) * smoothstep(.6, 1., s));
  // Points fade under text, so it stays readable while the field is noise
  for (int j = 0; j < 4; j++) {
    vec2 q = max(text[j].xy - p, p - text[j].zw);
    clear *= mix(.07, 1., smoothstep(-6., 46., length(max(q, 0.)) + min(max(q.x, q.y), 0.)));
  }
  float u = clamp(.5 + n.x * .42 + n.y * .16, 0., .999) * 4.; int c = int(u);
  float al = alpha * clear * mix(.7, .92, s);
  color = vec4(mix(map[c], map[c + 1], u - float(c)) * al, al);
  gl_PointSize = size * (.7 + r1 * .8 + (1. - s) * step(.9, r2) * 1.6);
  gl_Position = vec4(p / view * vec2(2, -2) + vec2(-1, 1), 0, 1);
}`;
const DOT = HEAD + `in vec4 color; out vec4 o; void main() { o = color * smoothstep(.5, .5 - max(.12, fwidth(gl_PointCoord.x)), length(gl_PointCoord - .5)); }`;

const half = (h) => {
  const e = (h >> 10) & 31, f = h & 1023, s = h >> 15 ? -1 : 1;
  return e ? s * 2 ** (e - 15) * (1 + f / 1024) : s * 2 ** -14 * (f / 1024);
};

function gaussian(count, channels) {
  const out = new Float32Array(count * channels);
  let seed = 5;
  const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < count; i++) {
    const r = Math.sqrt(-2 * Math.log(next())) * NOISE, a = next() * Math.PI * 2;
    out[i * channels] = r * Math.cos(a);
    out[i * channels + 1] = r * Math.sin(a);
  }
  return out;
}

export async function createField(canvas, side) {
  const gl = canvas.getContext("webgl2", { antialias: false, alpha: true, premultipliedAlpha: true, powerPreference: "high-performance" });
  if (!gl) return null;
  const full = gl.getExtension("EXT_color_buffer_float");
  if (!full && !gl.getExtension("EXT_color_buffer_half_float")) return null;
  // Positions use two channels when the GPU can render to them, four half-floats otherwise
  const [POSITION, FORMAT, CHANNELS] = full ? [gl.RG32F, gl.RG, 2] : [gl.RGBA16F, gl.RGBA, 4];

  const build = (vs, fs) => {
    const p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    return p;
  };
  const programs = [build(FULLSCREEN, FEATURES), build(FULLSCREEN, DENSE), build(FULLSCREEN, ADVANCE), build(POINTS, DOT)];
  // Wait for the driver without blocking the page when it supports that
  const parallel = gl.getExtension("KHR_parallel_shader_compile");
  while (parallel && !programs.every((p) => gl.getProgramParameter(p, parallel.COMPLETION_STATUS_KHR))) {
    if (gl.isContextLost()) return null;
    await new Promise((r) => setTimeout(r, 16));
  }
  if (!programs.every((p) => gl.getProgramParameter(p, gl.LINK_STATUS))) return null;
  const [features, dense, advance, dots] = programs.map((p) => {
    const u = {};
    for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
      const name = gl.getActiveUniform(p, i).name;
      u[name.replace("[0]", "")] = gl.getUniformLocation(p, name);
    }
    return { p, u };
  });

  gl.bindVertexArray(gl.createVertexArray());
  gl.disable(gl.DEPTH_TEST);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const texture = (target) => {
    const t = gl.createTexture();
    gl.bindTexture(target, t);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    return t;
  };
  const surface = (format, w, h) => {
    const t = texture(gl.TEXTURE_2D);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    return { t, fb, w, h, ok: gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE };
  };
  const layers = [0, 1].map(() => surface(gl.RGBA16F, side * 8, side * 4));
  const velocity = [0, 1].map(() => surface(POSITION, side, side));
  const zero = surface(POSITION, side, side);
  const moved = surface(POSITION, side, side);
  if (![...layers, ...velocity, zero, moved].every((x) => x.ok)) return null;
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);

  const bind = (unit, target, t, location) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(target, t);
    gl.uniform1i(location, unit);
  };
  const pass = (out, rows = out.h) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, out.fb);
    gl.viewport(0, 0, out.w, out.h);
    gl.scissor(0, 0, out.w, rows);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  const dt = 1 / STEPS;
  function embed(m, second) {
    gl.useProgram(features.p);
    bind(0, gl.TEXTURE_2D_ARRAY, m.path, features.u.path);
    bind(1, gl.TEXTURE_2D, second ? velocity[0].t : zero.t, features.u.v0);
    gl.uniform1i(features.u.side, side);
    gl.uniform1i(features.u.k, m.k);
    gl.uniform1f(features.u.t, (m.k + second) * dt);
    gl.uniform1f(features.u.dt, second * dt);
    gl.uniform4fv(features.u.Bx, m.Bx);
    gl.uniform4fv(features.u.By, m.By);
    pass(layers[0], side * 3);
  }
  function layer(m, l, from, out) {
    gl.useProgram(dense.p);
    bind(0, gl.TEXTURE_2D, m.weights, dense.u.w);
    bind(1, gl.TEXTURE_2D, from.t, dense.u.h);
    gl.uniform1i(dense.u.side, side);
    gl.uniform1i(dense.u.weights, [0, 2432, 6528, 10624][l]);
    gl.uniform1i(dense.u.bias, 10752 + l * 32);
    gl.uniform1i(dense.u.cols, l ? 32 : 19);
    gl.uniform1f(dense.u.hidden, l < 3 ? 1 : 0);
    gl.uniform1f(dense.u.residual, l === 1 || l === 2 ? 1 : 0);
    pass(out);
  }
  // Two velocity evaluations of five passes each, then the update
  const HALF = [
    (m, second) => embed(m, second),
    (m) => layer(m, 0, layers[0], layers[1]),
    (m) => layer(m, 1, layers[1], layers[0]),
    (m) => layer(m, 2, layers[0], layers[1]),
    (m, second) => layer(m, 3, layers[1], velocity[second]),
  ];
  const PASSES = HALF.length * 2 + 1;
  let busy = null, stage = 0;

  const noise = gaussian(side * side, CHANNELS);

  return {
    lost: () => gl.isContextLost(),

    async load(url) {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`${url}: ${res.status}`);
      const flat = Float32Array.from(new Uint16Array(await res.arrayBuffer()), half);
      const m = { k: 0 };
      let at = 0;
      for (const [name, rows, cols = 1] of LAYOUT) m[name] = flat.subarray(at, (at += rows * cols));
      m.Bx = m.B.filter((_, i) => i % 2 === 0);
      m.By = m.B.filter((_, i) => i % 2 === 1);
      // Repack each weight matrix as 4x4 blocks, one column per texel, then the biases
      const data = new Float32Array(1024 * Math.ceil((10752 + 97) / 256));
      let o = 0;
      for (const [name, rows, cols] of LAYOUT.filter((l) => l[0].endsWith("w")))
        for (let i = 0; i < rows; i += 4)
          for (let j = 0; j < cols; j += 4)
            for (let c = j; c < j + 4; c++)
              for (let r = i; r < i + 4; r++) data[o++] = r < rows && c < cols ? m[name][r * cols + c] : 0;
      for (const name of ["ab", "bb", "cb", "ob"]) { data.set(m[name], o); o += 128; }
      m.weights = texture(gl.TEXTURE_2D);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 256, data.length / 1024, 0, gl.RGBA, gl.FLOAT, data);
      m.path = texture(gl.TEXTURE_2D_ARRAY);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, POSITION, side, side, STEPS + 1);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, side, side, 1, FORMAT, gl.FLOAT, noise);
      return m;
    },

    PASSES,
    progress: (m) => m.k / STEPS,

    // Runs some of the passes of an integration step, so slow GPUs keep their frame rate
    step(m, passes = PASSES) {
      if (busy !== m) { busy = m; stage = 0; }
      gl.disable(gl.BLEND);
      gl.enable(gl.SCISSOR_TEST);
      while (passes-- > 0 && m.k < STEPS) {
        if (stage < PASSES - 1) {
          HALF[stage % HALF.length](m, stage < HALF.length ? 0 : 1);
          stage++;
          continue;
        }
        gl.useProgram(advance.p);
        bind(0, gl.TEXTURE_2D_ARRAY, m.path, advance.u.path);
        bind(1, gl.TEXTURE_2D, velocity[0].t, advance.u.v0);
        bind(2, gl.TEXTURE_2D, velocity[1].t, advance.u.v1);
        gl.uniform1i(advance.u.k, m.k);
        gl.uniform1f(advance.u.dt, dt);
        pass(moved);
        gl.activeTexture(gl.TEXTURE0);
        gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, ++m.k, 0, 0, side, side);
        stage = 0;
      }
      gl.disable(gl.SCISSOR_TEST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    },

    draw(m, f) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (!m || f.alpha < 0.004) return;
      gl.useProgram(dots.p);
      gl.enable(gl.BLEND);
      const u = dots.u;
      bind(0, gl.TEXTURE_2D_ARRAY, m.path, u.path);
      gl.uniform1i(u.side, side);
      gl.uniform1f(u.s, Math.min(f.s, m.k / STEPS));
      gl.uniform1f(u.size, f.size);
      gl.uniform1f(u.time, f.time);
      gl.uniform1f(u.alpha, f.alpha);
      gl.uniform1f(u.push, f.push);
      gl.uniform1f(u.reach, f.reach);
      gl.uniform1f(u.lag, f.lag);
      gl.uniform1f(u.start, f.start);
      gl.uniform3f(u.ripple, f.ripple[0], f.ripple[1], f.ripple[2]);
      gl.uniform2f(u.view, f.view[0], f.view[1]);
      gl.uniform2f(u.center, f.center[0], f.center[1]);
      gl.uniform2f(u.scale, f.scale[0], f.scale[1]);
      gl.uniform2f(u.mouse, f.mouse[0], f.mouse[1]);
      gl.uniform4fv(u.text, f.text);
      gl.uniform3fv(u.map, f.map);
      gl.drawArrays(gl.POINTS, 0, side * side);
    },
  };
}
