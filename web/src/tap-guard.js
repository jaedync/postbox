// Accidental-delete rapid-key guard and touch scroll-vs-tap guard for Postbox Web PWA.

export const DEFAULT_BURST_WINDOW_MS = 2000;
export const DEFAULT_RAPID_INTERVAL_MS = 260;
export const DEFAULT_BURST_COUNT = 3;
export const TOUCH_SLOP_PX = 10;
export const TOUCH_COAST_MS = 120;

// Blocks destructive keyboard shortcuts (Delete / Backspace / Trash) when keys arrive
// in a rapid typing burst, immediately after editing text, or from key repeat.
export function createKeyGuard({
  burstWindowMs = DEFAULT_BURST_WINDOW_MS,
  rapidIntervalMs = DEFAULT_RAPID_INTERVAL_MS,
  burstCount = DEFAULT_BURST_COUNT,
  now = () => Date.now(),
} = {}) {
  const recentKeys = [];
  let blockedUntil = -Infinity;

  function recordKey(key, { inEditable = false } = {}) {
    const t = now();
    if (inEditable) {
      blockedUntil = Math.max(blockedUntil, t + burstWindowMs);
      recentKeys.length = 0;
      return;
    }

    // Ignore pure modifier presses so Cmd+K or Shift does not count as typing.
    if (key === "Shift" || key === "Control" || key === "Meta" || key === "Alt") {
      return;
    }

    // Keep only timestamps within the rapid-key chain window.
    if (recentKeys.length > 0 && t - recentKeys[recentKeys.length - 1] > rapidIntervalMs) {
      recentKeys.length = 0;
    }
    recentKeys.push(t);
    if (recentKeys.length >= burstCount) {
      blockedUntil = Math.max(blockedUntil, t + burstWindowMs);
    }
  }

  function canRunDestructive({ repeat = false } = {}) {
    if (repeat) {
      return { allowed: false, reason: "key_repeat" };
    }
    const t = now();
    if (t < blockedUntil) {
      return { allowed: false, reason: "typing_burst" };
    }
    return { allowed: true, reason: null };
  }

  function reset() {
    recentKeys.length = 0;
    blockedUntil = -Infinity;
  }

  return { recordKey, canRunDestructive, reset };
}

// Prevents a touch scroll or coast-stopping tap on a scrollable pane from firing a click.
export function guardScrollTaps(node, now = () => performance.now()) {
  if (!node) return;
  let lastScroll = -Infinity;
  let touch = null;

  node.addEventListener(
    "scroll",
    () => {
      lastScroll = now();
      if (touch) touch.scrolled = true;
    },
    { passive: true },
  );

  node.addEventListener(
    "pointerdown",
    (e) => {
      touch =
        e.pointerType === "touch" && e.isPrimary
          ? {
              x: e.clientX,
              y: e.clientY,
              top: node.scrollTop,
              scrolled: now() - lastScroll < TOUCH_COAST_MS,
            }
          : null;
    },
    true,
  );

  node.addEventListener(
    "pointermove",
    (e) => {
      if (
        touch &&
        e.pointerType === "touch" &&
        Math.hypot(e.clientX - touch.x, e.clientY - touch.y) > TOUCH_SLOP_PX
      ) {
        touch.scrolled = true;
      }
    },
    true,
  );

  node.addEventListener(
    "keydown",
    () => {
      touch = null;
    },
    true,
  );

  node.addEventListener(
    "click",
    (e) => {
      const current = touch;
      touch = null;
      if (current && (current.scrolled || node.scrollTop !== current.top)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );
}

/** Work for the next frame. It runs one time, also after many calls in one frame. */
export function createFrameTask(run, {
  request = (fn) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(fn) : setTimeout(fn, 0)),
} = {}) {
  let waits = false;
  return {
    ask() {
      if (waits) return;
      waits = true;
      request(() => {
        waits = false;
        run();
      });
    },
  };
}

/**
 * Work that a scroll asks for, such as the read mark of a post. It runs when the scroll rests, or after
 * `maxMs` of a long scroll, so the frames of the scroll do not measure the page. One timer serves all events.
 */
export function createScrollRest(run, {
  restMs = 90,
  maxMs = 500,
  now = () => performance.now(),
  setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimer = (id) => globalThis.clearTimeout(id),
} = {}) {
  let timer = null;
  let first = 0;
  let last = 0;
  const check = () => {
    timer = null;
    const wait = Math.min(last + restMs, first + maxMs) - now();
    if (wait > 0) timer = setTimer(check, wait);
    else run();
  };
  return {
    scrolled() {
      last = now();
      if (timer !== null) return;
      first = last;
      timer = setTimer(check, restMs);
    },
    /** Runs pending scroll work at once (for example before switching views). Returns false when none waits. */
    flush() {
      if (timer === null) return false;
      clearTimer(timer);
      timer = null;
      run();
      return true;
    },
    stop() {
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
  };
}

/**
 * Work that follows each key in a field, such as a search in a long document. Fast work runs with the key.
 * When it takes longer than `limitMs`, or `isLarge` says so before, it waits until the typing pauses.
 */
export function createTypingTask(run, {
  limitMs = 6,
  waitMs = 120,
  isLarge = () => false,
  now = () => performance.now(),
  setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimer = (id) => globalThis.clearTimeout(id),
} = {}) {
  let timer = null;
  let slow = false;
  const go = () => {
    timer = null;
    const start = now();
    run();
    slow = now() - start > limitMs;
  };
  const stop = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  return {
    typed() {
      stop();
      if (slow || isLarge()) timer = setTimer(go, waitMs);
      else go();
    },
    /** Runs the work that waits. Returns false when none waits. */
    flush() {
      if (timer === null) return false;
      stop();
      go();
      return true;
    },
    stop,
  };
}
