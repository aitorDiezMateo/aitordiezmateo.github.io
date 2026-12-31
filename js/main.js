import { createField } from "./field.js";

const root = document.documentElement;
const reduced = matchMedia("(prefers-reduced-motion: reduce)");

/* Theme: light unless the visitor asks for dark */
const themeButton = document.getElementById("theme");
const isDark = () => root.dataset.theme === "dark";
function showTheme() {
  const text = themeButton.dataset;
  themeButton.textContent = isDark() ? text.light : text.dark;
  themeButton.setAttribute("aria-label", isDark() ? text.lightLabel : text.darkLabel);
  document.querySelector('meta[name="theme-color"]').content = isDark() ? "#0d0b1c" : "#e8ecee";
}
themeButton.addEventListener("click", () => {
  root.dataset.theme = isDark() ? "light" : "dark";
  try { localStorage.setItem("theme", root.dataset.theme); } catch { /* private mode */ }
  showTheme();
});
showTheme();

document.getElementById("year").textContent = new Date().getFullYear();

/* Viridis, trimmed at the end that would vanish into each background */
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
const MAPS = {
  light: ["#440154", "#3b528b", "#21918c", "#35a862", "#9ccb23"].flatMap(rgb),
  dark: ["#6a4fc4", "#4a7fd0", "#21a99a", "#5ec962", "#d8e219"].flatMap(rgb),
};

const WEIGHTS = new URL("../model/weights/", import.meta.url);

/* Half-extent of each trained shape in its own coordinates */
const EXTENT = { name: [1.76, 0.36], "name-tall": [0.96, 1.0], simpsons: [0.84, 1.1], ev: [1.72, 1.02], load: [1.72, 1.08], hedging: [1.72, 1.1] };

let field = document.getElementById("field");
const scenes = [...document.querySelectorAll(".scene")].map((el) => ({ el, figure: el.querySelector(".figure"), fit: el.dataset.fit }));
const about = document.getElementById("about");
const contact = document.getElementById("contact");
const copies = [...document.querySelectorAll(".copy")];
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));

let view = [0, 0], dpr = 1, noiseFit;
function measure() {
  view = [field.clientWidth, field.clientHeight];
  dpr = Math.min(devicePixelRatio || 1, 2);
  field.width = Math.round(view[0] * dpr);
  field.height = Math.round(view[1] * dpr);
  noiseFit = { center: [view[0] / 2, view[1] / 2], scale: [view[0] / 3.3, view[1] / 3.3] };
  const tall = view[0] < view[1] * 0.85;
  for (const s of scenes) {
    s.shape = (tall && s.el.dataset.shapeTall) || s.el.dataset.shape;
    const pin = s.figure.parentElement.getBoundingClientRect(), box = s.figure.getBoundingClientRect();
    const [ex, ey] = EXTENT[s.shape];
    const sx = box.width / 2 / ex, sy = box.height / 2 / ey, both = Math.min(sx, sy);
    s.center = [box.left + box.width / 2, box.top - pin.top + box.height / 2];
    s.start = s.el.hasAttribute("data-fade") ? Math.max(0, box.left) : 0;
    s.scale = s.fit === "stretch" ? [sx, sy] : [both, both];
  }
}

/* The page is one line: scene i resolves at 2i + 1, and even numbers are pure noise */
const DISSOLVE = 0.42, RESOLVED = 1.22;
function target() {
  const h = innerHeight;
  const arrival = (el) => 1 - el.getBoundingClientRect().top / h;
  const stops = [...scenes.map((s) => s.el), about];
  let i = 0;
  while (i + 1 < stops.length && arrival(stops[i + 1]) > 0) i++;
  if (i === 0) return 1;
  const q = arrival(stops[i]);
  if (q < DISSOLVE) return 2 * i - 1 + q / DISSOLVE;
  if (i === scenes.length) return 2 * i;
  return 2 * i + 1 - (1 - clamp((q - DISSOLVE) / (RESOLVED - DISSOLVE))) ** 1.5;
}
function visibility() {
  const h = innerHeight;
  const leaving = clamp((h - about.getBoundingClientRect().top) / h / 0.8);
  const closing = clamp((h - contact.getBoundingClientRect().top) / h / 0.7);
  return Math.max(1 - leaving, closing);
}
const at = (u) => {
  const i = Math.min(Math.floor(u / 2), scenes.length - 1);
  const r = u - 2 * i;
  return { scene: scenes[i], s: r <= 1 ? r : Math.max(0, 2 - r) };
};

/* Live version: the networks run on the visitor's GPU */
async function live() {
  const side = Math.min(innerWidth, innerHeight) < 600 ? 144 : 192;
  const gpu = await createField(field, side).catch(() => null);
  if (!gpu) return false;

  const models = new Map();
  const ask = (shape) => {
    if (!models.has(shape)) {
      models.set(shape, null);
      gpu.load(`${WEIGHTS}${shape}.bin`).then((m) => models.set(shape, m)).catch(() => {});
    }
    return models.get(shape);
  };

  const mouse = [-999, -999];
  let push = 0, pushTo = 0;
  addEventListener("pointermove", (e) => { if (e.pointerType === "mouse") { mouse[0] = e.clientX; mouse[1] = e.clientY; pushTo = 1; } });
  root.addEventListener("pointerleave", () => (pushTo = 0));
  // On touch screens points part around the finger, ring out from a tap and trail the scroll
  const touch = matchMedia("(pointer: coarse)").matches;
  const ripple = [0, 0, 1];
  let reach = 95, lag = 0, scrolled = scrollY;
  if (touch) {
    reach = clamp(Math.min(innerWidth, innerHeight) * 0.24, 90, 170);
    const follow = (e) => { mouse[0] = e.touches[0].clientX; mouse[1] = e.touches[0].clientY; pushTo = 1; };
    addEventListener("touchstart", (e) => { follow(e); ripple.splice(0, 3, mouse[0], mouse[1], 0); }, { passive: true });
    addEventListener("touchmove", follow, { passive: true });
    for (const end of ["touchend", "touchcancel"]) addEventListener(end, () => (pushTo = 0), { passive: true });
  }

  let u = target(), shown = 0, born = 0, last = performance.now(), passes = gpu.PASSES, slow = 0, running = true;
  const map = [...MAPS[root.dataset.theme]], text = new Float32Array(16);

  function frame(now) {
    if (!running) return;
    if (gpu.lost()) { running = false; still(); return; }
    const raw = now - last, dt = Math.min(raw, 50) / 1000;
    last = now;

    u += (target() - u) * (1 - Math.exp(-dt * 7));
    shown += (visibility() - shown) * (1 - Math.exp(-dt * 7));
    if (touch) {
      const speed = dt ? (scrollY - scrolled) / dt : 0;
      scrolled = scrollY;
      lag += (clamp(speed * 0.06, -130, 130) - lag) * (1 - Math.exp(-dt * 8));
      ripple[2] = Math.min(1, ripple[2] + dt / 0.9);
    }
    push += (pushTo - push) * (1 - Math.exp(-dt * 9));
    MAPS[root.dataset.theme].forEach((c, i) => (map[i] += (c - map[i]) * (1 - Math.exp(-dt * 7))));

    const { scene, s } = at(u);
    const model = ask(scene.shape);
    // Solve the visible shape first, then the rest in page order
    const queue = [scene, ...scenes].map((x) => x.shape);
    const next = queue.find((name) => { const m = ask(name); return m && gpu.progress(m) < 1; });
    slow = slow * 0.9 + raw * 0.1;
    if (next) {
      if (slow > 24 && passes > 1) { passes = Math.ceil(passes / 2); slow = 17; }
      gpu.step(models.get(next), passes);
    }

    if (model && !born) born = now;
    const intro = born ? 1 - (1 - clamp((now - born) / 2600)) ** 2 : 0;
    const seen = Math.min(s * intro, model ? gpu.progress(model) : 0);
    const k = seen * seen * (3 - 2 * seen);
    const mix = (a, b) => a.map((x, i) => x + (b[i] - x) * k);

    text.fill(-9999);
    let n = 0;
    for (const c of copies) {
      const r = c.getBoundingClientRect();
      if (n < 4 && r.bottom > 0 && r.top < view[1]) text.set([r.left, r.top, r.right, r.bottom], 4 * n++);
    }
    const area = Math.sqrt((view[0] * view[1]) / (side * side));
    gpu.draw(model, {
      s: seen, alpha: shown, time: now / 1000, view, map, text, mouse, push, reach, lag, ripple, start: scene.start,
      center: mix(noiseFit.center, scene.center), scale: mix(noiseFit.scale, scene.scale),
      size: clamp(area * 0.44, touch ? 1.9 : 1.7, 3.4) * dpr,
    });
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  reduced.addEventListener("change", () => location.reload());
  return true;
}

/* Still version: points sampled ahead of time, for reduced motion or no WebGL2 */
function still() {
  // A canvas that already gave out a WebGL context cannot switch to 2D
  const fresh = field.cloneNode();
  field.replaceWith(fresh);
  field = fresh;
  const ctx = field.getContext("2d"), cache = new Map();
  const css = (c) => `rgb(${c.map((x) => Math.round(x * 255))})`;
  let queued = false;
  const redraw = () => { if (!queued) { queued = true; requestAnimationFrame(draw); } };
  function draw() {
    queued = false;
    field.width = field.width; // clears it
    const { scene, s } = at(target());
    if (!cache.has(scene.shape)) {
      cache.set(scene.shape, null);
      fetch(`${WEIGHTS}${scene.shape}.points.bin`).then((r) => r.arrayBuffer()).then((b) => { cache.set(scene.shape, new Int16Array(b)); redraw(); });
    }
    const pts = cache.get(scene.shape), past = about.getBoundingClientRect().top < innerHeight * 0.5;
    if (!pts || past) return;
    const map = MAPS[root.dataset.theme], ex = EXTENT[scene.shape][0], stops = 24;
    ctx.scale(dpr, dpr);
    ctx.globalAlpha = clamp(s * 1.6 - 0.6);
    for (let c = 0; c < stops; c++) {
      const v = (c / (stops - 1)) * 3.999, j = Math.floor(v);
      ctx.fillStyle = css([0, 1, 2].map((k) => map[j * 3 + k] + (map[j * 3 + 3 + k] - map[j * 3 + k]) * (v - j)));
      ctx.beginPath();
      for (let i = 0; i < pts.length; i += 2) {
        const x = pts[i] / 16384, y = pts[i + 1] / 16384;
        if (Math.floor(clamp(x / ex / 2 + 0.5, 0, 0.999) * stops) !== c) continue;
        const px = scene.center[0] + x * scene.scale[0], py = scene.center[1] - y * scene.scale[1];
        ctx.moveTo(px + 1.5, py);
        ctx.arc(px, py, 1.5, 0, 7);
      }
      ctx.fill();
    }
  }
  addEventListener("scroll", redraw, { passive: true });
  addEventListener("resize", redraw);
  themeButton.addEventListener("click", redraw);
  redraw();
}

/* Changing language keeps the place: texts differ in length, so remember the block and how far into it */
const blocks = [...document.querySelectorAll(".scene, .portrait, .intro, .group, .contact")];
const line = () => innerHeight * 0.4;
document.querySelector(".languages").addEventListener("click", (e) => {
  if (!e.target.closest("a:not([aria-current])")) return;
  const box = (el) => el.getBoundingClientRect();
  const i = blocks.findLastIndex((el) => box(el).top <= line());
  if (scrollY < 1 || i < 0) return;
  try { sessionStorage.setItem("place", JSON.stringify([i, (line() - box(blocks[i]).top) / box(blocks[i]).height])); } catch { /* private mode */ }
});
let place = null;
try {
  place = JSON.parse(sessionStorage.getItem("place"));
  sessionStorage.removeItem("place");
} catch { /* private mode */ }
if (place) {
  await document.fonts.ready;
  const box = blocks[place[0]].getBoundingClientRect();
  scrollTo({ top: scrollY + box.top + place[1] * box.height - line(), behavior: "instant" });
}

measure();
let width = innerWidth;
addEventListener("resize", () => {
  // Phones resize while scrolling when the address bar hides: ignore that
  if (innerWidth === width && matchMedia("(pointer: coarse)").matches) return;
  width = innerWidth;
  measure();
});
document.fonts.ready.then(measure);
if (reduced.matches || !(await live())) still();
