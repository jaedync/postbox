import test from "node:test";
import assert from "node:assert/strict";

import {
  BAYER_4X4,
  BAYER_8X8,
  DITHER_DIRECTIONS,
  ENTER_VARIANTS,
  EXIT_DIRECTIONS,
  animateEnter,
  animateRowExit,
  bayerThreshold,
  computeDitherCellState,
  playDitherReveal,
  playDitherSend,
  prefersReducedMotion,
} from "../src/motion.js";

// ---------------------------------------------------------------------------
// Minimal deterministic DOM/Canvas harness for Node unit tests
// ---------------------------------------------------------------------------

function createMockEnv({
  rect = { left: 40, top: 80, width: 240, height: 120, right: 280, bottom: 200 },
  viewport = { width: 1024, height: 768 },
  dpr = 2,
  reducedMotion = false,
  has2dContext = true,
  themeVars = {
    "--accent": "#89b4fa",
    "--fg": "#cdd6f4",
    "--bg": "#1e1e2e",
    "--bg-subtle": "#27273b",
  },
  supportWaapi = true,
} = {}) {
  const attachedNodes = [];
  const drawOps = [];
  const rafQueue = new Map();
  let nextRafId = 1;
  let nowMs = 0;

  const createdCanvases = [];

  function makeCanvas() {
    const canvas = {
      tagName: "CANVAS",
      width: 0,
      height: 0,
      style: {},
      attributes: new Map(),
      parentNode: null,
      setAttribute(k, v) {
        this.attributes.set(k, String(v));
      },
      getAttribute(k) {
        return this.attributes.get(k) ?? null;
      },
      remove() {
        const idx = attachedNodes.indexOf(this);
        if (idx >= 0) attachedNodes.splice(idx, 1);
        this.parentNode = null;
      },
      getContext(kind) {
        if (kind !== "2d" || !has2dContext) return null;
        return {
          globalAlpha: 1,
          fillStyle: "",
          scale(sx, sy) {
            drawOps.push({ op: "scale", sx, sy });
          },
          setTransform(a, b, c, d, e, f) {
            drawOps.push({ op: "setTransform", a, b, c, d, e, f });
          },
          clearRect(x, y, w, h) {
            drawOps.push({ op: "clearRect", x, y, w, h });
          },
          fillRect(x, y, w, h) {
            drawOps.push({
              op: "fillRect",
              x,
              y,
              w,
              h,
              fillStyle: this.fillStyle,
              globalAlpha: this.globalAlpha,
            });
          },
        };
      },
    };
    createdCanvases.push(canvas);
    return canvas;
  }

  const body = {
    appendChild(node) {
      node.parentNode = this;
      attachedNodes.push(node);
      return node;
    },
    removeChild(node) {
      const idx = attachedNodes.indexOf(node);
      if (idx >= 0) attachedNodes.splice(idx, 1);
      node.parentNode = null;
      return node;
    },
  };

  const doc = {
    documentElement: { tagName: "HTML" },
    body,
    createElement(tag) {
      if (String(tag).toLowerCase() === "canvas") {
        return makeCanvas();
      }
      return { tagName: String(tag).toUpperCase(), style: {} };
    },
  };

  const win = {
    innerWidth: viewport.width,
    innerHeight: viewport.height,
    devicePixelRatio: dpr,
    performance: {
      now: () => nowMs,
    },
    matchMedia(query) {
      return {
        media: query,
        matches: query.includes("prefers-reduced-motion") ? reducedMotion : false,
      };
    },
    getComputedStyle() {
      return {
        getPropertyValue(prop) {
          return Object.hasOwn(themeVars, prop) ? themeVars[prop] : "";
        },
      };
    },
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
  };

  const waapiCalls = [];

  const targetEl = {
    ownerDocument: doc,
    style: {
      transform: "",
      opacity: "",
      transition: "",
      willChange: "",
      pointerEvents: "",
    },
    getBoundingClientRect() {
      return { ...rect };
    },
    ...(supportWaapi
      ? {
          animate(keyframes, timing) {
            let resolveFinish;
            const finished = new Promise((resolve) => {
              resolveFinish = resolve;
            });
            let cancelled = false;
            const anim = {
              keyframes,
              timing,
              finished,
              cancel() {
                cancelled = true;
                resolveFinish();
              },
              finish() {
                resolveFinish();
              },
              get cancelled() {
                return cancelled;
              },
            };
            waapiCalls.push(anim);
            return anim;
          },
        }
      : {}),
  };

  function stepFrame(deltaMs) {
    nowMs += deltaMs;
    const pending = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of pending) {
      cb(nowMs);
    }
  }

  return {
    win,
    doc,
    targetEl,
    attachedNodes,
    createdCanvases,
    drawOps,
    waapiCalls,
    rafQueue,
    stepFrame,
  };
}

// ---------------------------------------------------------------------------
// Pure Bayer threshold matrix & ordered-dither state tests
// ---------------------------------------------------------------------------

test("BAYER_4X4 and BAYER_8X8 are frozen, normalized in [0, 1), and uniformly distributed", () => {
  assert.equal(Object.isFrozen(BAYER_4X4), true);
  assert.equal(Object.isFrozen(BAYER_8X8), true);
  assert.equal(BAYER_4X4.length, 4);
  assert.equal(BAYER_8X8.length, 8);

  for (const [size, matrix] of [
    [4, BAYER_4X4],
    [8, BAYER_8X8],
  ]) {
    const total = size * size;
    const ranks = new Set();
    let sum = 0;
    for (let y = 0; y < size; y += 1) {
      assert.equal(Object.isFrozen(matrix[y]), true);
      assert.equal(matrix[y].length, size);
      for (let x = 0; x < size; x += 1) {
        const val = matrix[y][x];
        assert.ok(val >= 0 && val < 1, `threshold out of [0, 1): ${val}`);
        assert.equal(bayerThreshold(x, y, size), val);
        const rank = Math.round(val * total);
        assert.equal(val, rank / total);
        ranks.add(rank);
        sum += val;
      }
    }
    assert.equal(ranks.size, total, `Bayer ${size}x${size} must contain all ${total} unique ranks`);
    // Mean of 0..N-1 divided by N is (N - 1) / (2 * N)
    const expectedMean = (total - 1) / (2 * total);
    assert.ok(Math.abs(sum / total - expectedMean) < 1e-12);
  }

  // Negative and wrapped coordinates tile cleanly
  assert.equal(bayerThreshold(-1, -1, 4), bayerThreshold(3, 3, 4));
  assert.equal(bayerThreshold(10, 19, 8), bayerThreshold(2, 3, 8));
  assert.throws(() => bayerThreshold(0, 0, 6), RangeError);
});

test("computeDitherCellState is strictly monotonic from progress 0 (untouched) to 1 (complete)", () => {
  assert.deepEqual(DITHER_DIRECTIONS, ["send-up", "send-right", "dissolve", "reveal"]);
  const cols = 8;
  const rows = 8;
  const phaseRank = { idle: 0, veiled: 0, lit: 1, dissolved: 2 };

  for (const direction of DITHER_DIRECTIONS) {
    // At progress 0: untouched
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        const s0 = computeDitherCellState({ col, row, cols, rows, progress: 0, direction });
        assert.equal(s0.dissolved, false);
        assert.equal(s0.lit, false);
        if (direction === "reveal") {
          assert.equal(s0.phase, "veiled");
          assert.equal(s0.active, true);
          assert.equal(s0.alpha, 1);
        } else {
          assert.equal(s0.phase, "idle");
          assert.equal(s0.active, false);
          assert.equal(s0.alpha, 0);
        }
      }
    }

    // At progress 1: complete
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        const s1 = computeDitherCellState({ col, row, cols, rows, progress: 1, direction });
        assert.equal(s1.phase, "dissolved");
        assert.equal(s1.dissolved, true);
        assert.equal(s1.lit, false);
        assert.equal(s1.active, false);
        assert.equal(s1.alpha, 0);
      }
    }

    // Across intermediate steps: every individual cell's phase rank and total dissolved count are non-decreasing
    const prevCellRank = new Array(cols * rows).fill(0);
    let prevDissolved = 0;
    let sawLit = false;
    for (let step = 0; step <= 20; step += 1) {
      const progress = step / 20;
      let dissolvedCount = 0;
      for (let row = 0; row < rows; row += 1) {
        for (let col = 0; col < cols; col += 1) {
          const idx = row * cols + col;
          const s = computeDitherCellState({ col, row, cols, rows, progress, direction });
          const r = phaseRank[s.phase];
          assert.ok(r >= prevCellRank[idx], `${direction} cell (${col},${row}) regressed at t=${progress}`);
          prevCellRank[idx] = r;
          assert.ok(s.alpha >= 0 && s.alpha <= 1);
          if (s.lit) sawLit = true;
          if (s.dissolved) dissolvedCount += 1;
        }
      }
      assert.ok(
        dissolvedCount >= prevDissolved,
        `${direction} dissolved count regressed from ${prevDissolved} to ${dissolvedCount}`,
      );
      prevDissolved = dissolvedCount;
    }
    assert.equal(prevDissolved, cols * rows);
    assert.equal(sawLit, true, `${direction} should pass through lit leading edge`);
  }

  // Directional sweep ordering: in send-up, bottom row progresses ahead of top row at midpoint
  let bottomDissolved = 0;
  let topDissolved = 0;
  for (let col = 0; col < cols; col += 1) {
    if (computeDitherCellState({ col, row: rows - 1, cols, rows, progress: 0.45, direction: "send-up" }).dissolved) {
      bottomDissolved += 1;
    }
    if (computeDitherCellState({ col, row: 0, cols, rows, progress: 0.45, direction: "send-up" }).dissolved) {
      topDissolved += 1;
    }
  }
  assert.ok(bottomDissolved > topDissolved, "send-up sweep must lead from bottom upward");

  // Directional sweep ordering: in send-right, left column progresses ahead of right column at midpoint
  let leftDissolved = 0;
  let rightDissolved = 0;
  for (let row = 0; row < rows; row += 1) {
    if (computeDitherCellState({ col: 0, row, cols, rows, progress: 0.45, direction: "send-right" }).dissolved) {
      leftDissolved += 1;
    }
    if (computeDitherCellState({ col: cols - 1, row, cols, rows, progress: 0.45, direction: "send-right" }).dissolved) {
      rightDissolved += 1;
    }
  }
  assert.ok(leftDissolved > rightDissolved, "send-right sweep must lead from left to right");

  // Rejects invalid direction and matrix size
  assert.throws(
    () => computeDitherCellState({ col: 0, row: 0, cols: 4, rows: 4, progress: 0.5, direction: "diagonal" }),
    RangeError,
  );
  assert.throws(
    () => computeDitherCellState({ col: 0, row: 0, cols: 4, rows: 4, progress: 0.5, matrixSize: 16 }),
    RangeError,
  );
});

// ---------------------------------------------------------------------------
// prefersReducedMotion tests
// ---------------------------------------------------------------------------

test("prefersReducedMotion inspects matchMedia safely across valid, missing, and throwing windows", () => {
  assert.equal(prefersReducedMotion(null), false);
  assert.equal(prefersReducedMotion({}), false);
  assert.equal(
    prefersReducedMotion({
      matchMedia() {
        throw new Error("blocked");
      },
    }),
    false,
  );
  assert.equal(
    prefersReducedMotion({
      matchMedia: (q) => ({ matches: q === "(prefers-reduced-motion: reduce)" }),
    }),
    true,
  );
  assert.equal(
    prefersReducedMotion({
      matchMedia: () => ({ matches: false }),
    }),
    false,
  );
});

// ---------------------------------------------------------------------------
// playDitherSend & playDitherReveal runtime choreography tests
// ---------------------------------------------------------------------------

test("playDitherSend renders active theme dither sweep, caps DPR <= 2, and cleans up canvas & inline styles on completion", async () => {
  const env = createMockEnv({ dpr: 3 });
  env.targetEl.style.transform = "translateZ(0)";
  env.targetEl.style.opacity = "0.95";

  const { promise, cancel } = playDitherSend(env.targetEl, {
    durationMs: 360,
    win: env.win,
    doc: env.doc,
  });

  assert.equal(typeof cancel, "function");
  assert.equal(env.attachedNodes.length, 1, "canvas must be mounted during animation");
  const canvas = env.attachedNodes[0];
  assert.equal(canvas.style.position, "fixed");
  assert.equal(canvas.style.pointerEvents, "none");
  assert.equal(canvas.style.zIndex, "60");
  // DPR 3 is capped at 2 -> 240 * 2 = 480, 120 * 2 = 240
  assert.equal(canvas.width, 480);
  assert.equal(canvas.height, 240);

  // Advance frames to midpoint and completion
  env.stepFrame(180);
  assert.ok(env.drawOps.some((op) => op.op === "fillRect" && op.fillStyle === "#89b4fa"));
  assert.ok(env.targetEl.style.transform.includes("translateY("));
  assert.ok(env.targetEl.style.transform.includes("scale("));

  env.stepFrame(200);
  const result = await promise;
  assert.equal(result.completed, true);
  assert.equal(result.cancelled, false);
  assert.equal(env.attachedNodes.length, 0, "canvas must be removed on completion");
  assert.equal(env.rafQueue.size, 0, "no lingering rAF callbacks");
  assert.equal(env.targetEl.style.transform, "translateZ(0)");
  assert.equal(env.targetEl.style.opacity, "0.95");
});

test("playDitherSend cleans up immediately on early cancel() and AbortSignal without leaking canvas", async () => {
  const env = createMockEnv();
  const { promise, cancel } = playDitherSend(env.targetEl, {
    durationMs: 360,
    win: env.win,
    doc: env.doc,
  });

  assert.equal(env.attachedNodes.length, 1);
  env.stepFrame(90);
  cancel();
  // Calling cancel twice is idempotent
  cancel();

  const res = await promise;
  assert.equal(res.cancelled, true);
  assert.equal(env.attachedNodes.length, 0, "canvas must be removed immediately on cancel()");
  assert.equal(env.rafQueue.size, 0, "rAF must be cancelled on cancel()");
  assert.equal(env.targetEl.style.transform, "");
  assert.equal(env.targetEl.style.opacity, "");

  // AbortSignal cancellation
  const env2 = createMockEnv();
  const ac = new AbortController();
  const run2 = playDitherSend(env2.targetEl, {
    durationMs: 360,
    signal: ac.signal,
    win: env2.win,
    doc: env2.doc,
  });
  assert.equal(env2.attachedNodes.length, 1);
  ac.abort();
  const res2 = await run2.promise;
  assert.equal(res2.cancelled, true);
  assert.equal(env2.attachedNodes.length, 0);
});

test("playDitherSend and playDitherReveal bypass canvas cleanly under prefers-reduced-motion: reduce", async () => {
  const env = createMockEnv({ reducedMotion: true });

  const sendRun = playDitherSend(env.targetEl, { win: env.win, doc: env.doc });
  const sendRes = await sendRun.promise;
  assert.equal(sendRes.skipped, true);
  assert.equal(sendRes.reason, "reduced-motion");
  assert.equal(env.createdCanvases.length, 0);
  assert.equal(env.attachedNodes.length, 0);

  const revealRun = playDitherReveal(env.targetEl, { win: env.win, doc: env.doc });
  const revealRes = await revealRun.promise;
  assert.equal(revealRes.skipped, true);
  assert.equal(revealRes.reason, "reduced-motion");
  assert.equal(env.createdCanvases.length, 0);
  assert.equal(env.attachedNodes.length, 0);
});

test("playDitherSend and playDitherReveal do not crash on 0x0 bounding rect or null 2d context", async () => {
  const zeroEnv = createMockEnv({
    rect: { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 },
  });
  const zeroRes = await playDitherSend(zeroEnv.targetEl, { win: zeroEnv.win, doc: zeroEnv.doc }).promise;
  assert.equal(zeroRes.skipped, true);
  assert.equal(zeroRes.reason, "empty-bounds");
  assert.equal(zeroEnv.attachedNodes.length, 0);

  const noCtxEnv = createMockEnv({ has2dContext: false });
  const noCtxSend = await playDitherSend(noCtxEnv.targetEl, { win: noCtxEnv.win, doc: noCtxEnv.doc }).promise;
  assert.equal(noCtxSend.skipped, true);
  assert.equal(noCtxSend.reason, "no-2d-context");
  assert.equal(noCtxEnv.attachedNodes.length, 0);

  const noCtxReveal = await playDitherReveal(noCtxEnv.targetEl, { win: noCtxEnv.win, doc: noCtxEnv.doc }).promise;
  assert.equal(noCtxReveal.skipped, true);
  assert.equal(noCtxReveal.reason, "no-2d-context");
  assert.equal(noCtxEnv.attachedNodes.length, 0);

  // Null targetEl is also safe
  const nullTargetRes = await playDitherSend(null, { win: zeroEnv.win, doc: zeroEnv.doc }).promise;
  assert.equal(nullTargetRes.skipped, true);
});

test("playDitherReveal unveils with theme background veil and cleans up on completion and cancel", async () => {
  const env = createMockEnv();
  const { promise } = playDitherReveal(env.targetEl, {
    durationMs: 320,
    win: env.win,
    doc: env.doc,
  });

  assert.equal(env.attachedNodes.length, 1);
  env.stepFrame(40);
  assert.ok(env.drawOps.some((op) => op.op === "fillRect" && op.fillStyle === "#1e1e2e"));

  env.stepFrame(320);
  const res = await promise;
  assert.equal(res.completed, true);
  assert.equal(env.attachedNodes.length, 0);

  // Early cancel
  const env2 = createMockEnv();
  const run2 = playDitherReveal(env2.targetEl, { durationMs: 320, win: env2.win, doc: env2.doc });
  assert.equal(env2.attachedNodes.length, 1);
  run2.cancel();
  const res2 = await run2.promise;
  assert.equal(res2.cancelled, true);
  assert.equal(env2.attachedNodes.length, 0);
});

// ---------------------------------------------------------------------------
// animateRowExit & animateEnter tests
// ---------------------------------------------------------------------------

test("animateRowExit slides left/right via GPU transform, validates direction, and respects reduced motion", async () => {
  assert.deepEqual(EXIT_DIRECTIONS, ["left", "right"]);

  const envLeft = createMockEnv();
  const pLeft = animateRowExit(envLeft.targetEl, { direction: "left", durationMs: 220, win: envLeft.win });
  assert.equal(envLeft.waapiCalls.length, 1);
  assert.equal(envLeft.waapiCalls[0].keyframes[1].transform, "translateX(-28px)");
  assert.equal(envLeft.waapiCalls[0].keyframes[1].opacity, 0);
  envLeft.waapiCalls[0].finish();
  await pLeft;

  const envRight = createMockEnv();
  const pRight = animateRowExit(envRight.targetEl, { direction: "right", durationMs: 220, win: envRight.win });
  assert.equal(envRight.waapiCalls[0].keyframes[1].transform, "translateX(28px)");
  envRight.waapiCalls[0].finish();
  await pRight;

  // Reduced motion resolves immediately without running WAAPI
  const envReduced = createMockEnv({ reducedMotion: true });
  await animateRowExit(envReduced.targetEl, { direction: "left", win: envReduced.win });
  assert.equal(envReduced.waapiCalls.length, 0);

  // Invalid direction throws RangeError
  assert.throws(() => animateRowExit(envLeft.targetEl, { direction: "up", win: envLeft.win }), RangeError);
});

test("animateEnter animates fade-up/fade-in/pop-in without stale inline styles or blocking pointer events", async (t) => {
  assert.deepEqual(ENTER_VARIANTS, ["fade-up", "fade-in", "pop-in"]);

  for (const variant of ENTER_VARIANTS) {
    const env = createMockEnv();
    const p = animateEnter(env.targetEl, { variant, durationMs: 180, win: env.win });
    assert.equal(env.waapiCalls.length, 1);
    assert.equal(env.waapiCalls[0].timing.fill, "none");
    assert.notEqual(env.targetEl.style.pointerEvents, "none");
    env.waapiCalls[0].finish();
    await p;
    assert.equal(env.targetEl.style.transform, "");
    assert.equal(env.targetEl.style.opacity, "");
    assert.equal(env.targetEl.style.willChange, "");
  }

  // The fallback timer is unref'ed. Drive it explicitly so an idle Node process
  // cannot exit while the test still awaits cleanup.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const noWaapiEnv = createMockEnv({ supportWaapi: false });
  const pFallback = animateEnter(noWaapiEnv.targetEl, {
    variant: "fade-up",
    durationMs: 10,
    win: noWaapiEnv.win,
  });
  noWaapiEnv.stepFrame(5);
  assert.notEqual(noWaapiEnv.targetEl.style.transition, "");
  t.mock.timers.runAll();
  assert.equal((await pFallback).completed, true);
  assert.equal(noWaapiEnv.targetEl.style.transform, "");
  assert.equal(noWaapiEnv.targetEl.style.opacity, "");
  assert.equal(noWaapiEnv.targetEl.style.transition, "");
  assert.equal(noWaapiEnv.targetEl.style.pointerEvents, "");

  // Reduced motion skips animation
  const envReduced = createMockEnv({ reducedMotion: true });
  await animateEnter(envReduced.targetEl, { variant: "pop-in", win: envReduced.win });
  assert.equal(envReduced.waapiCalls.length, 0);

  // Invalid variant throws RangeError
  assert.throws(() => animateEnter(envReduced.targetEl, { variant: "bounce", win: envReduced.win }), RangeError);
});

test("viewport clipping clamps oversized/off-screen elements and rejects invalid dither options", async () => {
  // Partially clipped element clamps cleanly to viewport [0..1024] x [0..768]
  const clippedEnv = createMockEnv({
    rect: { left: 900, top: 700, width: 300, height: 200, right: 1200, bottom: 900 },
    viewport: { width: 1024, height: 768 },
    dpr: 2,
  });
  const clippedRun = playDitherSend(clippedEnv.targetEl, { win: clippedEnv.win, doc: clippedEnv.doc });
  assert.equal(clippedEnv.attachedNodes.length, 1);
  const canvas = clippedEnv.attachedNodes[0];
  assert.equal(canvas.style.left, "900px");
  assert.equal(canvas.style.top, "700px");
  assert.equal(canvas.style.width, "124px");
  assert.equal(canvas.style.height, "68px");
  assert.equal(canvas.width, 248);
  assert.equal(canvas.height, 136);
  clippedRun.cancel();
  await clippedRun.promise;
  assert.equal(clippedEnv.attachedNodes.length, 0);

  // Completely off-screen element skips safely without mounting a canvas
  const offscreenEnv = createMockEnv({
    rect: { left: -400, top: -200, width: 100, height: 100, right: -300, bottom: -100 },
    viewport: { width: 1024, height: 768 },
  });
  const offscreenRes = await playDitherSend(offscreenEnv.targetEl, { win: offscreenEnv.win, doc: offscreenEnv.doc }).promise;
  assert.equal(offscreenRes.skipped, true);
  assert.equal(offscreenRes.reason, "empty-bounds");
  assert.equal(offscreenEnv.attachedNodes.length, 0);

  // Invalid direction or matrixSize throws synchronously
  assert.throws(
    () => playDitherSend(clippedEnv.targetEl, { direction: "invalid", win: clippedEnv.win, doc: clippedEnv.doc }),
    RangeError,
  );
  assert.throws(
    () => playDitherSend(clippedEnv.targetEl, { matrixSize: 3, win: clippedEnv.win, doc: clippedEnv.doc }),
    RangeError,
  );
});

test("computeDitherCellState handles 4x4 matrix, 1x1 grid, and out-of-range progress cleanly", () => {
  for (const direction of DITHER_DIRECTIONS) {
    const neg = computeDitherCellState({ col: 0, row: 0, cols: 1, rows: 1, progress: -0.5, direction, matrixSize: 4 });
    const nan = computeDitherCellState({ col: 0, row: 0, cols: 1, rows: 1, progress: Number.NaN, direction, matrixSize: 4 });
    const over = computeDitherCellState({ col: 0, row: 0, cols: 1, rows: 1, progress: 2.5, direction, matrixSize: 4 });

    assert.equal(neg.dissolved, false);
    assert.equal(nan.dissolved, false);
    assert.equal(over.dissolved, true);
    assert.equal(over.phase, "dissolved");
  }
});

test("animateRowExit cancels WAAPI animation and restores willChange when AbortSignal fires", async () => {
  const env = createMockEnv();
  const ac = new AbortController();
  const p = animateRowExit(env.targetEl, { direction: "right", signal: ac.signal, win: env.win });
  assert.equal(env.waapiCalls.length, 1);
  ac.abort();
  const res = await p;
  assert.equal(res.cancelled, true);
  assert.equal(env.waapiCalls[0].cancelled, true);
  assert.equal(env.targetEl.style.willChange, "");
});
