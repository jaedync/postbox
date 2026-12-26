// Ordered-Dither Send Animation & Tactile UI Motion Engine for Postbox.
// Zero-dependency, 60fps, WebKit-Safari-safe choreography with full prefers-reduced-motion support.

export const DITHER_DIRECTIONS = Object.freeze(["send-up", "send-right", "dissolve", "reveal"]);
export const EXIT_DIRECTIONS = Object.freeze(["left", "right"]);
export const ENTER_VARIANTS = Object.freeze(["fade-up", "fade-in", "pop-in"]);

const DITHER_DIRECTION_SET = new Set(DITHER_DIRECTIONS);
const EXIT_DIRECTION_SET = new Set(EXIT_DIRECTIONS);
const ENTER_VARIANT_SET = new Set(ENTER_VARIANTS);

const DEFAULT_EASING = "cubic-bezier(0.2, 0, 0, 1)";
const DEFAULT_SEND_DURATION_MS = 360;
const DEFAULT_REVEAL_DURATION_MS = 320;
const DEFAULT_EXIT_DURATION_MS = 220;
const DEFAULT_ENTER_DURATION_MS = 180;
const DEFAULT_CELL_SIZE_PX = 6;
const MIN_CELL_SIZE_PX = 4;
const MAX_CELL_SIZE_PX = 16;
const MAX_DPR = 2;
const CANVAS_Z_INDEX = "60";
const FAILSAFE_BUFFER_MS = 250;
const SWEEP_SPREAD = 0.45;
const DITHER_BAND = 0.28;
const EXIT_OFFSET_PX = 28;

const FALLBACK_COLORS = Object.freeze({
  accent: "#a6461f",
  fg: "#1c1917",
  bg: "#faf8f5",
  bgSubtle: "#f3f0ea",
});

// ---------------------------------------------------------------------------
// Pure Deterministic Bayer Threshold Math
// ---------------------------------------------------------------------------

function buildBayerIntegerMatrix(size) {
  if (size === 2) {
    return [
      [0, 2],
      [3, 1],
    ];
  }
  const half = size / 2;
  const sub = buildBayerIntegerMatrix(half);
  const out = Array.from({ length: size }, () => new Array(size));
  for (let y = 0; y < half; y += 1) {
    for (let x = 0; x < half; x += 1) {
      const base = 4 * sub[y][x];
      out[y][x] = base;
      out[y][x + half] = base + 2;
      out[y + half][x] = base + 3;
      out[y + half][x + half] = base + 1;
    }
  }
  return out;
}

function normalizeAndFreezeBayer(size) {
  const denom = size * size;
  const raw = buildBayerIntegerMatrix(size);
  return Object.freeze(raw.map((row) => Object.freeze(row.map((v) => v / denom))));
}

export const BAYER_4X4 = normalizeAndFreezeBayer(4);
export const BAYER_8X8 = normalizeAndFreezeBayer(8);

function clampUnit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function easeOutCubic(t) {
  const inv = 1 - clampUnit(t);
  return 1 - inv * inv * inv;
}

function smoothstep(edge0, edge1, x) {
  const t = clampUnit((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function positiveMod(n, mod) {
  return ((Math.floor(n) % mod) + mod) % mod;
}

function resolveBayerMatrix(size) {
  if (size === 4) return BAYER_4X4;
  if (size === 8) return BAYER_8X8;
  throw new RangeError(`Unsupported Bayer matrix size: ${String(size)} (expected 4 or 8)`);
}

function makeUntouchedState(isReveal, threshold) {
  return Object.freeze({
    phase: isReveal ? "veiled" : "idle",
    active: isReveal,
    lit: false,
    dissolved: false,
    alpha: isReveal ? 1 : 0,
    threshold,
  });
}

function makeDissolvedState(threshold) {
  return Object.freeze({
    phase: "dissolved",
    active: false,
    lit: false,
    dissolved: true,
    alpha: 0,
    threshold,
  });
}

/**
 * Returns the normalized ordered-dither threshold in [0, 1) for grid cell (x, y).
 */
export function bayerThreshold(x, y, size = 8) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new RangeError("bayerThreshold coordinates must be finite numbers");
  }
  const matrix = resolveBayerMatrix(size);
  return matrix[positiveMod(y, size)][positiveMod(x, size)];
}

/**
 * Computes the deterministic ordered-dither cell state at progress t in [0, 1].
 * Phases are strictly monotonic from t = 0 (untouched) to t = 1 (complete).
 */
export function computeDitherCellState({
  col,
  row,
  cols,
  rows,
  progress,
  direction = "send-up",
  matrixSize = 8,
}) {
  if (!DITHER_DIRECTION_SET.has(direction)) {
    throw new RangeError(`Unsupported dither direction: ${String(direction)}`);
  }
  const threshold = bayerThreshold(col, row, matrixSize);
  const t = clampUnit(progress);
  const isReveal = direction === "reveal";

  if (t === 0) return makeUntouchedState(isReveal, threshold);
  if (t === 1) return makeDissolvedState(threshold);

  let spatial = 0;
  let spread = 0;
  if (direction === "send-up") {
    spatial = rows > 1 ? 1 - clampUnit(row / (rows - 1)) : 0;
    spread = SWEEP_SPREAD;
  } else if (direction === "send-right") {
    spatial = cols > 1 ? clampUnit(col / (cols - 1)) : 0;
    spread = SWEEP_SPREAD;
  }

  const localWave = clampUnit((t - spatial * spread) / (1 - spread));
  const enterAt = threshold * (1 - DITHER_BAND);
  const exitAt = enterAt + DITHER_BAND;

  if (localWave <= enterAt) return makeUntouchedState(isReveal, threshold);
  if (localWave >= exitAt) return makeDissolvedState(threshold);

  const cellProgress = (localWave - enterAt) / DITHER_BAND;
  const alpha = isReveal ? clampUnit(1 - cellProgress) : clampUnit(1 - cellProgress * 0.65);
  return Object.freeze({ phase: "lit", active: true, lit: true, dissolved: false, alpha, threshold });
}

/**
 * Safely checks whether the user requests reduced motion.
 */
export function prefersReducedMotion(win = typeof globalThis !== "undefined" ? globalThis.window : undefined) {
  if (!win || typeof win.matchMedia !== "function") return false;
  try {
    const mql = win.matchMedia("(prefers-reduced-motion: reduce)");
    return Boolean(mql && mql.matches);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// DOM & Canvas Helpers
// ---------------------------------------------------------------------------

function resolveWindow(win) {
  return win !== undefined ? win : typeof globalThis !== "undefined" ? globalThis.window : undefined;
}

function resolveDocument(targetEl, doc) {
  if (doc !== undefined) return doc;
  if (targetEl && targetEl.ownerDocument) return targetEl.ownerDocument;
  return typeof globalThis !== "undefined" ? globalThis.document : undefined;
}

function sanitizeDuration(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(5000, Math.round(n));
}

function readThemeMotionColors(win, doc) {
  if (!win || typeof win.getComputedStyle !== "function" || !doc || !doc.documentElement) {
    return FALLBACK_COLORS;
  }
  try {
    const cs = win.getComputedStyle(doc.documentElement);
    const read = (prop, fallback) => {
      const val = cs && typeof cs.getPropertyValue === "function" ? cs.getPropertyValue(prop).trim() : "";
      return val || fallback;
    };
    return Object.freeze({
      accent: read("--accent", FALLBACK_COLORS.accent),
      fg: read("--fg", FALLBACK_COLORS.fg),
      bg: read("--bg", FALLBACK_COLORS.bg),
      bgSubtle: read("--bg-subtle", FALLBACK_COLORS.bgSubtle),
    });
  } catch {
    return FALLBACK_COLORS;
  }
}

function clampRectToViewport(rawRect, win) {
  if (!rawRect) return null;
  const left = Number(rawRect.left);
  const top = Number(rawRect.top);
  const width = Number(rawRect.width);
  const height = Number(rawRect.height);
  if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(width) || !Number.isFinite(height)) {
    return null;
  }
  if (width <= 0 || height <= 0) return null;

  const vw = Number(win?.innerWidth);
  const vh = Number(win?.innerHeight);
  const clampLeft = Number.isFinite(vw) && vw > 0 ? Math.max(0, Math.min(vw, left)) : left;
  const clampTop = Number.isFinite(vh) && vh > 0 ? Math.max(0, Math.min(vh, top)) : top;
  const clampRight = Number.isFinite(vw) && vw > 0 ? Math.max(0, Math.min(vw, left + width)) : left + width;
  const clampBottom = Number.isFinite(vh) && vh > 0 ? Math.max(0, Math.min(vh, top + height)) : top + height;

  const clampedW = clampRight - clampLeft;
  const clampedH = clampBottom - clampTop;
  if (clampedW <= 0 || clampedH <= 0) return null;
  return { left: clampLeft, top: clampTop, width: clampedW, height: clampedH };
}

function resolveFrameScheduler(win) {
  const hasNativeRaf = Boolean(win && typeof win.requestAnimationFrame === "function");
  const nowMs = () =>
    win && win.performance && typeof win.performance.now === "function" ? win.performance.now() : Date.now();
  const requestFrame = hasNativeRaf
    ? (cb) => win.requestAnimationFrame(cb)
    : (cb) => setTimeout(() => cb(nowMs()), 16);
  const cancelFrame =
    hasNativeRaf && typeof win.cancelAnimationFrame === "function"
      ? (id) => win.cancelAnimationFrame(id)
      : (id) => clearTimeout(id);
  return { requestFrame, cancelFrame, nowMs };
}

function createOverlayCanvas(doc, rect, dpr, mode) {
  const canvas = doc.createElement("canvas");
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  canvas.style.position = "fixed";
  canvas.style.left = `${rect.left}px`;
  canvas.style.top = `${rect.top}px`;
  canvas.style.width = `${rect.width}px`;
  canvas.style.height = `${rect.height}px`;
  canvas.style.pointerEvents = "none";
  canvas.style.zIndex = CANVAS_Z_INDEX;
  if (typeof canvas.setAttribute === "function") {
    canvas.setAttribute("aria-hidden", "true");
    canvas.setAttribute("data-postbox-motion", mode === "send" ? "dither-send" : "dither-reveal");
  }
  return canvas;
}

function removeCanvasNode(canvas) {
  if (typeof canvas.remove === "function") {
    canvas.remove();
  } else if (canvas.parentNode && typeof canvas.parentNode.removeChild === "function") {
    canvas.parentNode.removeChild(canvas);
  }
}

function drawSendFrame(ctx, { rect, cols, rows, cellSize, progress, direction, matrixSize, colors }) {
  ctx.clearRect(0, 0, rect.width, rect.height);
  const tailFade = 1 - smoothstep(0.78, 1.0, progress);
  if (tailFade <= 0) return;

  for (let row = 0; row < rows; row += 1) {
    const py = row * cellSize;
    const h = Math.min(cellSize, rect.height - py);
    for (let col = 0; col < cols; col += 1) {
      const state = computeDitherCellState({ col, row, cols, rows, progress, direction, matrixSize });
      if (state.phase === "idle") continue;
      const px = col * cellSize;
      const w = Math.min(cellSize, rect.width - px);

      if (state.lit) {
        const useAccent = ((col + row) & 1) === 0 || state.threshold < 0.65;
        ctx.fillStyle = useAccent ? colors.accent : colors.fg;
        ctx.globalAlpha = state.alpha * tailFade;
        ctx.fillRect(px, py, w, h);
      } else if (state.dissolved) {
        ctx.fillStyle = colors.bg;
        ctx.globalAlpha = 0.92 * tailFade;
        ctx.fillRect(px, py, w, h);
      }
    }
  }
  ctx.globalAlpha = 1;
}

function drawRevealFrame(ctx, { rect, cols, rows, cellSize, progress, matrixSize, colors }) {
  ctx.clearRect(0, 0, rect.width, rect.height);
  for (let row = 0; row < rows; row += 1) {
    const py = row * cellSize;
    const h = Math.min(cellSize, rect.height - py);
    for (let col = 0; col < cols; col += 1) {
      const state = computeDitherCellState({
        col,
        row,
        cols,
        rows,
        progress,
        direction: "reveal",
        matrixSize,
      });
      if (state.dissolved || state.alpha <= 0) continue;
      const px = col * cellSize;
      const w = Math.min(cellSize, rect.width - px);

      ctx.fillStyle = state.lit ? (((col + row) & 1) === 0 ? colors.bgSubtle : colors.accent) : colors.bg;
      ctx.globalAlpha = state.lit ? state.alpha * 0.7 : state.alpha;
      ctx.fillRect(px, py, w, h);
    }
  }
  ctx.globalAlpha = 1;
}

function applySendTargetTransform(targetEl, progress) {
  if (!targetEl.style) return;
  const eased = easeOutCubic(progress);
  const dy = (-4 * eased).toFixed(2);
  const sc = (1 - 0.015 * eased).toFixed(4);
  targetEl.style.transform = `translateY(${dy}px) scale(${sc})`;
  targetEl.style.opacity = String(Number((1 - smoothstep(0.35, 0.95, progress)).toFixed(3)));
}

function snapshotInlineStyles(el, keys) {
  if (!el || !el.style) return null;
  const saved = Object.create(null);
  for (const key of keys) {
    saved[key] = el.style[key] ?? "";
  }
  return saved;
}

function restoreInlineStyles(el, saved) {
  if (!el || !el.style || !saved) return;
  for (const [key, value] of Object.entries(saved)) {
    el.style[key] = value;
  }
}

function makeSkippedOverlay(reason, cancelled = false) {
  return {
    promise: Promise.resolve({ completed: !cancelled, cancelled, skipped: true, reason }),
    cancel: () => {},
  };
}

function prepareDitherSession(targetEl, options) {
  const { mode, direction, matrixSize = 8, signal = null } = options;
  if (!DITHER_DIRECTION_SET.has(direction)) {
    throw new RangeError(`Unsupported dither direction: ${String(direction)}`);
  }
  resolveBayerMatrix(matrixSize);

  const win = resolveWindow(options.win);
  const doc = resolveDocument(targetEl, options.doc);
  if (signal?.aborted) return { skip: makeSkippedOverlay("aborted", true) };
  if (prefersReducedMotion(win)) return { skip: makeSkippedOverlay("reduced-motion") };
  if (!targetEl || !doc || !doc.body || typeof targetEl.getBoundingClientRect !== "function") {
    return { skip: makeSkippedOverlay("missing-target") };
  }

  const rect = clampRectToViewport(targetEl.getBoundingClientRect(), win);
  if (!rect) return { skip: makeSkippedOverlay("empty-bounds") };

  const dpr = Math.min(MAX_DPR, Math.max(1, Number(win?.devicePixelRatio) || 1));
  const canvas = createOverlayCanvas(doc, rect, dpr, mode);
  const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
  if (!ctx) return { skip: makeSkippedOverlay("no-2d-context") };

  const cellSize = Math.max(
    MIN_CELL_SIZE_PX,
    Math.min(MAX_CELL_SIZE_PX, Math.round(Number(options.cellSize) || DEFAULT_CELL_SIZE_PX)),
  );
  const durationMs = sanitizeDuration(
    options.durationMs,
    mode === "send" ? DEFAULT_SEND_DURATION_MS : DEFAULT_REVEAL_DURATION_MS,
  );
  return {
    skip: null,
    win,
    doc,
    signal,
    mode,
    direction,
    matrixSize,
    rect,
    dpr,
    canvas,
    ctx,
    cellSize,
    durationMs,
    colors: readThemeMotionColors(win, doc),
    cols: Math.max(1, Math.ceil(rect.width / cellSize)),
    rows: Math.max(1, Math.ceil(rect.height / cellSize)),
  };
}

function runDitherOverlay(targetEl, options) {
  const session = prepareDitherSession(targetEl, options);
  if (session.skip) return session.skip;

  const { win, doc, signal, mode, direction, matrixSize, rect, dpr, canvas, ctx, cellSize, durationMs, colors, cols, rows } = session;
  const { requestFrame, cancelFrame, nowMs } = resolveFrameScheduler(win);
  const savedStyles =
    mode === "send" ? snapshotInlineStyles(targetEl, ["transform", "opacity", "willChange", "transition"]) : null;
  if (mode === "send" && targetEl.style) {
    targetEl.style.willChange = "transform, opacity";
  }

  doc.body.appendChild(canvas);
  if (typeof ctx.setTransform === "function") {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  } else if (typeof ctx.scale === "function") {
    ctx.scale(dpr, dpr);
  }

  let finished = false;
  let rafId = null;
  let failsafeTimer = null;
  let resolvePromise = null;
  const startTime = nowMs();

  const cleanup = (cancelled) => {
    if (finished) return;
    finished = true;
    try {
      if (rafId !== null) cancelFrame(rafId);
      if (failsafeTimer !== null) clearTimeout(failsafeTimer);
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
      removeCanvasNode(canvas);
    } finally {
      rafId = null;
      failsafeTimer = null;
      restoreInlineStyles(targetEl, savedStyles);
      if (resolvePromise) resolvePromise({ completed: !cancelled, cancelled, skipped: false });
    }
  };

  const onAbort = () => cleanup(true);
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });

  if (signal && typeof signal.addEventListener === "function") {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  failsafeTimer = setTimeout(() => cleanup(false), durationMs + FAILSAFE_BUFFER_MS);
  if (typeof failsafeTimer?.unref === "function") failsafeTimer.unref();

  const renderFrame = (timestamp) => {
    if (finished) return;
    if (targetEl && targetEl.isConnected === false) {
      cleanup(true);
      return;
    }
    try {
      const progress = clampUnit(((Number.isFinite(timestamp) ? timestamp : nowMs()) - startTime) / durationMs);
      if (mode === "send") {
        applySendTargetTransform(targetEl, progress);
        drawSendFrame(ctx, { rect, cols, rows, cellSize, progress, direction, matrixSize, colors });
      } else {
        drawRevealFrame(ctx, { rect, cols, rows, cellSize, progress, matrixSize, colors });
      }
      if (progress >= 1) {
        cleanup(false);
        return;
      }
      rafId = requestFrame(renderFrame);
    } catch {
      cleanup(false);
    }
  };

  if (mode === "reveal") {
    drawRevealFrame(ctx, { rect, cols, rows, cellSize, progress: 0, matrixSize, colors });
  }
  rafId = requestFrame(renderFrame);
  return { promise, cancel: () => cleanup(true) };
}

// ---------------------------------------------------------------------------
// Public Choreography Exports
// ---------------------------------------------------------------------------

/**
 * Plays a crisp 360ms ordered Bayer-8x8 dither sweep aligned over targetEl.
 * Returns { promise, cancel }. Resolves immediately under prefers-reduced-motion.
 */
export function playDitherSend(targetEl, options = {}) {
  return runDitherOverlay(targetEl, {
    ...options,
    mode: "send",
    direction: options.direction ?? "send-up",
    durationMs: options.durationMs ?? DEFAULT_SEND_DURATION_MS,
  });
}

/**
 * Plays a 320ms inverse Bayer-8x8 ordered-dither unveil over targetEl.
 * Returns { promise, cancel }. Resolves immediately under prefers-reduced-motion.
 */
export function playDitherReveal(targetEl, options = {}) {
  return runDitherOverlay(targetEl, {
    ...options,
    mode: "reveal",
    direction: "reveal",
    durationMs: options.durationMs ?? DEFAULT_REVEAL_DURATION_MS,
  });
}

function runWaapiTransition(el, { keyframes, durationMs, fill, signal }) {
  return new Promise((resolve) => {
    let settled = false;
    const savedWillChange = el.style ? el.style.willChange ?? "" : "";
    if (el.style) el.style.willChange = "transform, opacity";
    let anim = null;
    let timer = null;

    const done = (cancelled) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
      if (el.style) el.style.willChange = savedWillChange;
      resolve({ completed: !cancelled, cancelled, skipped: false });
    };

    const onAbort = () => {
      try {
        anim?.cancel?.();
      } catch (err) {
        if (err?.name !== "InvalidStateError") {
          console.warn("Animation cancel failed:", err?.name || err);
        }
      }
      done(true);
    };

    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      anim = el.animate(keyframes, { duration: durationMs, easing: DEFAULT_EASING, fill });
    } catch {
      done(false);
      return;
    }

    timer = setTimeout(() => done(false), durationMs + FAILSAFE_BUFFER_MS);
    if (typeof timer?.unref === "function") timer.unref();

    if (anim?.finished && typeof anim.finished.then === "function") {
      anim.finished.then(
        () => done(false),
        () => done(true),
      );
    } else {
      done(false);
    }
  });
}

function runCssFallbackTransition(el, { keyframes, durationMs, signal, win, restoreOnFinish }) {
  const saved = snapshotInlineStyles(el, ["transform", "opacity", "transition", "willChange"]);
  const from = keyframes[0];
  const to = keyframes[keyframes.length - 1];
  const { requestFrame, cancelFrame } = resolveFrameScheduler(win);

  return new Promise((resolve) => {
    let settled = false;
    let rafId = null;
    let timer = null;

    const done = (cancelled) => {
      if (settled) return;
      settled = true;
      if (rafId !== null) cancelFrame(rafId);
      if (timer !== null) clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
      if (restoreOnFinish || cancelled) {
        restoreInlineStyles(el, saved);
      } else if (el.style) {
        el.style.transition = saved?.transition ?? "";
        el.style.willChange = saved?.willChange ?? "";
      }
      resolve({ completed: !cancelled, cancelled, skipped: false });
    };

    const onAbort = () => done(true);
    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (el.style) {
      el.style.willChange = "transform, opacity";
      if (from.opacity !== undefined) el.style.opacity = String(from.opacity);
      if (from.transform !== undefined) el.style.transform = String(from.transform);
    }

    rafId = requestFrame(() => {
      if (settled || !el.style) return;
      el.style.transition = `transform ${durationMs}ms ${DEFAULT_EASING}, opacity ${durationMs}ms ${DEFAULT_EASING}`;
      if (to.opacity !== undefined) el.style.opacity = String(to.opacity);
      if (to.transform !== undefined) el.style.transform = String(to.transform);
    });

    timer = setTimeout(() => done(false), durationMs + 32);
    if (typeof timer?.unref === "function") timer.unref();
  });
}

function runElementTransition(el, params) {
  return typeof el.animate === "function" ? runWaapiTransition(el, params) : runCssFallbackTransition(el, params);
}

/**
 * GPU-composited horizontal slide-out for Snooze ("right") and Trash ("left").
 */
export function animateRowExit(
  rowEl,
  { direction = "left", durationMs = DEFAULT_EXIT_DURATION_MS, signal = null, win } = {},
) {
  if (!EXIT_DIRECTION_SET.has(direction)) {
    throw new RangeError(`Unsupported exit direction: ${String(direction)}`);
  }
  const resolvedWin = resolveWindow(win);
  if (signal?.aborted) {
    return Promise.resolve({ completed: false, cancelled: true, skipped: true, reason: "aborted" });
  }
  if (!rowEl || prefersReducedMotion(resolvedWin)) {
    return Promise.resolve({
      completed: true,
      cancelled: false,
      skipped: true,
      reason: !rowEl ? "missing-target" : "reduced-motion",
    });
  }

  const dx = direction === "right" ? EXIT_OFFSET_PX : -EXIT_OFFSET_PX;
  return runElementTransition(rowEl, {
    keyframes: [
      { transform: "translateX(0px)", opacity: 1 },
      { transform: `translateX(${dx}px)`, opacity: 0 },
    ],
    durationMs: sanitizeDuration(durationMs, DEFAULT_EXIT_DURATION_MS),
    fill: "forwards",
    signal,
    win: resolvedWin,
    restoreOnFinish: false,
  });
}

const ENTER_KEYFRAMES_BY_VARIANT = Object.freeze({
  "fade-up": Object.freeze([
    Object.freeze({ opacity: 0, transform: "translateY(8px)" }),
    Object.freeze({ opacity: 1, transform: "translateY(0px)" }),
  ]),
  "fade-in": Object.freeze([Object.freeze({ opacity: 0 }), Object.freeze({ opacity: 1 })]),
  "pop-in": Object.freeze([
    Object.freeze({ opacity: 0, transform: "scale(0.97)" }),
    Object.freeze({ opacity: 1, transform: "scale(1)" }),
  ]),
});

/**
 * Subtle WAAPI/CSS entrance that never leaves stale inline styles or blocks interaction.
 */
export function animateEnter(
  el,
  { variant = "fade-up", durationMs = DEFAULT_ENTER_DURATION_MS, signal = null, win } = {},
) {
  if (!ENTER_VARIANT_SET.has(variant)) {
    throw new RangeError(`Unsupported enter variant: ${String(variant)}`);
  }
  const resolvedWin = resolveWindow(win);
  if (signal?.aborted) {
    return Promise.resolve({ completed: false, cancelled: true, skipped: true, reason: "aborted" });
  }
  if (!el || prefersReducedMotion(resolvedWin)) {
    return Promise.resolve({
      completed: true,
      cancelled: false,
      skipped: true,
      reason: !el ? "missing-target" : "reduced-motion",
    });
  }

  return runElementTransition(el, {
    keyframes: ENTER_KEYFRAMES_BY_VARIANT[variant],
    durationMs: sanitizeDuration(durationMs, DEFAULT_ENTER_DURATION_MS),
    fill: "none",
    signal,
    win: resolvedWin,
    restoreOnFinish: true,
  });
}
