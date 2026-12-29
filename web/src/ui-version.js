// Loop-safe automatic UI version sync for the Postbox Web PWA.
// Compares the server's embedded asset fingerprint against the booted document's
// `<meta name="postbox-ui-version">` tag and reloads smoothly when a newer deploy lands.

export const UI_VERSION_META_NAME = "postbox-ui-version";
export const UI_VERSION_HEADER = "x-postbox-ui-version";
export const UI_VERSION_PLACEHOLDER = "__POSTBOX_UI_VERSION__";
export const RELOAD_GUARD_STORAGE_KEY = "postbox.ui_reload_guard.v1";
// The page's current address and whether a link is held. app.js keeps it current;
// first-paint.js applies it only when this page is reloaded, and clears it on any
// page load.
export const RELOAD_TARGET_STORAGE_KEY = "postbox.reload_target.v1";
export const RELOAD_GUARD_COOLDOWN_MS = 30_000;
export const VISIBILITY_CHECK_MIN_INTERVAL_MS = 15_000;
// The time to read an error or to press Undo before an update reloads the page.
export const RESULT_GRACE_MS = 10_000;

const VALID_VERSION_RE = /^[a-zA-Z0-9._-]{6,64}$/;

export function isValidUiVersion(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === UI_VERSION_PLACEHOLDER) return false;
  return VALID_VERSION_RE.test(trimmed);
}

export function readBootedUiVersion(doc = typeof document !== "undefined" ? document : null) {
  if (!doc || typeof doc.querySelector !== "function") return null;
  const meta = doc.querySelector(`meta[name="${UI_VERSION_META_NAME}"]`);
  const content = meta?.getAttribute?.("content") ?? meta?.content ?? "";
  return isValidUiVersion(content) ? content.trim() : null;
}

export function readReloadGuard(storage) {
  if (!storage || typeof storage.getItem !== "function") return null;
  try {
    const raw = storage.getItem(RELOAD_GUARD_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (!isValidUiVersion(parsed.targetVersion)) return null;
    const at = Number(parsed.at);
    if (!Number.isFinite(at) || at <= 0) return null;
    return { targetVersion: parsed.targetVersion, at };
  } catch {
    return null;
  }
}

export function writeReloadGuard(storage, targetVersion, nowMs = Date.now()) {
  if (!storage || typeof storage.setItem !== "function" || !isValidUiVersion(targetVersion)) {
    return false;
  }
  try {
    storage.setItem(
      RELOAD_GUARD_STORAGE_KEY,
      JSON.stringify({ targetVersion: targetVersion.trim(), at: nowMs }),
    );
    return true;
  } catch {
    return false;
  }
}

export function clearReloadGuard(storage) {
  if (!storage || typeof storage.removeItem !== "function") return false;
  try {
    storage.removeItem(RELOAD_GUARD_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

export function shouldAllowAutoReload({
  bootedVersion,
  serverVersion,
  guard = null,
  nowMs = Date.now(),
  cooldownMs = RELOAD_GUARD_COOLDOWN_MS,
}) {
  if (!isValidUiVersion(bootedVersion) || !isValidUiVersion(serverVersion)) {
    return { reload: false, reason: "invalid" };
  }
  if (bootedVersion.trim() === serverVersion.trim()) {
    return { reload: false, reason: "up_to_date" };
  }
  if (
    guard &&
    guard.targetVersion === serverVersion.trim() &&
    nowMs - guard.at >= 0 &&
    nowMs - guard.at < cooldownMs
  ) {
    return { reload: false, reason: "loop_guarded" };
  }
  return { reload: true, reason: "newer_available" };
}

/** `isStored` names the text areas whose text decisions.js keeps, and reports, as a draft. */
export function hasUnsavedFormDraft(doc = typeof document !== "undefined" ? document : null, isStored = () => false) {
  if (!doc || typeof doc.querySelectorAll !== "function") return false;
  const textareas = doc.querySelectorAll("textarea");
  for (const el of textareas) {
    if (el.disabled || el.readOnly || isStored(el)) continue;
    if (typeof el.value === "string" && el.value.trim().length > 0) {
      return true;
    }
  }
  const active = doc.activeElement;
  if (active && active.tagName === "INPUT") {
    const type = String(active.type || "text").toLowerCase();
    if (
      (type === "text" || type === "password" || type === "search" || type === "email" || type === "url") &&
      typeof active.value === "string" &&
      active.value.trim().length > 0
    ) {
      return true;
    }
  }
  return false;
}

/**
 * The update of this page: Current, Announced (the hub has another version) or Reloading.
 * Reloading keeps the state `before` it, for a reload that does not replace the page.
 */
export function transitionUpdate(update, event) {
  const reloading = update.tag === "Reloading";
  switch (event.type) {
    case "SAME":
      return reloading ? update : { tag: "Current" };
    case "NEWER":
      return reloading || update.version === event.version ? update : { tag: "Announced", version: event.version };
    case "RELOAD":
      return reloading ? update : { tag: "Reloading", version: event.version, before: update };
    case "RELOAD_FAILED":
      return reloading ? update.before : update;
    default:
      throw new Error(`Unknown update event: ${event.type}`);
  }
}

/** The commands of the reader that run now: Free or Running (a count). */
export function transitionHold(hold, event) {
  switch (event.type) {
    case "BEGIN":
      return { tag: "Running", count: (hold.count ?? 0) + 1 };
    case "SETTLED":
      if (hold.tag !== "Running") return hold;
      return hold.count > 1 ? { tag: "Running", count: hold.count - 1 } : { tag: "Free" };
    default:
      throw new Error(`Unknown hold event: ${event.type}`);
  }
}

/**
 * What the shown notice keeps away: None (nothing), Fresh (a new error or Undo holds each update for a short time)
 * or OldUndo (a reload may come, but no other notice may take the place of the button).
 * Only a command gives a second error more time, so errors of the page itself cannot hold an update for ever.
 */
export function transitionResult(result, event) {
  switch (event.type) {
    case "SHOWN":
      if (event.shows === "Nothing") return result.tag === "None" ? result : { tag: "None" };
      if (result.tag === "Fresh" && result.shows === event.shows && !event.byCommand) return result;
      return { tag: "Fresh", shows: event.shows };
    case "EXPIRED":
      if (result.tag !== "Fresh") return result;
      return { tag: result.shows === "Undo" ? "OldUndo" : "None" };
    default:
      throw new Error(`Unknown result event: ${event.type}`);
  }
}

/**
 * Keeps an update away from the commands of the reader and from their results. A reload between two requests of a
 * command drops the rest of it, and a reload after it drops the error. `onFree` runs when an update can go on.
 */
export function createCommandHold({
  onFree = () => {},
  graceMs = RESULT_GRACE_MS,
  setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimer = (id) => globalThis.clearTimeout(id),
} = {}) {
  let hold = { tag: "Free" };
  let result = { tag: "None" };
  let timer = null;
  const isHeld = () => hold.tag === "Running" || result.tag === "Fresh";
  function moveHold(event) {
    hold = transitionHold(hold, event);
    if (!isHeld()) onFree();
  }
  function moveResult(event) {
    const before = result;
    result = transitionResult(result, event);
    if (result === before) return;
    if (timer !== null) clearTimer(timer);
    timer = result.tag === "Fresh" ? setTimer(() => moveResult({ type: "EXPIRED" }), graceMs) : null;
    if (!isHeld()) onFree();
  }
  return {
    isHeld,
    /** True while a notice of an update would take the place of an old Undo. */
    keepsUndo: () => result.tag === "OldUndo",
    /** Tell it of each change of the notice. `shows` is Error, Undo or Nothing. */
    noticeShown(shows) {
      moveResult({ type: "SHOWN", shows, byCommand: hold.tag === "Running" });
    },
    /** `work` must show its own error: after `run` a reload can come before the notice. */
    async run(work) {
      moveHold({ type: "BEGIN" });
      try {
        return await work();
      } finally {
        moveHold({ type: "SETTLED" });
      }
    },
  };
}

function resolveSessionStorage() {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export function createUiVersionController({
  bootedVersion = readBootedUiVersion(),
  storage = resolveSessionStorage(),
  hasDraft = () => hasUnsavedFormDraft(),
  isBusy = () => false,
  onUpdatePending = null,
  onReloading = null,
  reload = () => {
    if (typeof window !== "undefined" && window.location) {
      window.location.reload();
    }
  },
  fetchImpl = typeof globalThis !== "undefined" ? globalThis.fetch : null,
  now = () => Date.now(),
  demoMode = false,
  doc = typeof document !== "undefined" ? document : null,
} = {}) {
  const cleanBooted = isValidUiVersion(bootedVersion) ? bootedVersion.trim() : null;
  let update = { tag: "Current" };
  const noticed = new Set();
  let lastHealthCheckAt = 0;
  let disposed = false;

  // Clear any old reload guard once we successfully booted onto the target version.
  const initialGuard = readReloadGuard(storage);
  if (cleanBooted && initialGuard && initialGuard.targetVersion === cleanBooted) {
    clearReloadGuard(storage);
  }

  /**
   * One notice for each version. A second one could replace a later notice, such as Undo.
   * `onUpdatePending` returns false when the page cannot show the notice now: a later answer of the hub asks again.
   */
  function announce(version, info) {
    if (noticed.has(version)) return;
    noticed.add(version);
    if (onUpdatePending?.(version, info) === false) noticed.delete(version);
  }

  function performReload(targetVersion, { manual = false } = {}) {
    if (disposed || update.tag === "Reloading") return false;
    if (manual) {
      clearReloadGuard(storage);
    } else if (!writeReloadGuard(storage, targetVersion, now())) {
      // Without its guard an update could reload again and again: the reader decides.
      announce(targetVersion, { loopGuarded: true });
      return false;
    }
    update = transitionUpdate(update, { type: "RELOAD", version: targetVersion });
    onReloading?.(targetVersion);
    reload();
    return true;
  }

  function observeServerVersion(rawVersion) {
    if (disposed || demoMode || !cleanBooted) return { action: "ignored" };
    if (!isValidUiVersion(rawVersion)) return { action: "ignored" };
    const version = rawVersion.trim();
    update = transitionUpdate(update, version === cleanBooted ? { type: "SAME" } : { type: "NEWER", version });
    return updateIfIdle();
  }

  /** Reloads for the announced version, or says what the update waits for. */
  function updateIfIdle() {
    if (update.tag === "Current") return { action: "up_to_date" };
    const { version } = update;
    if (update.tag === "Reloading") return { action: "reloading", version };
    // A command has a time limit, so this wait ends by itself and needs no notice.
    if (isBusy()) return { action: "deferred", reason: "command_running", version };
    const { reason } = shouldAllowAutoReload({
      bootedVersion: cleanBooted,
      serverVersion: version,
      guard: readReloadGuard(storage),
      nowMs: now(),
    });
    if (reason === "loop_guarded") {
      announce(version, { loopGuarded: true });
      return { action: "deferred", reason, version };
    }
    if (hasDraft()) {
      announce(version, { loopGuarded: false });
      return { action: "deferred", reason: "unsaved_draft", version };
    }
    if (!performReload(version)) return { action: "deferred", reason: "no_guard", version };
    return { action: "reloading", version };
  }

  /** Something that held the update ended. True when the page reloads now. */
  function flushPendingIfIdle() {
    if (disposed || demoMode || update.tag !== "Announced") return false;
    return updateIfIdle().action === "reloading";
  }

  async function checkServerVersionNow({ force = false } = {}) {
    if (disposed || demoMode || !cleanBooted || typeof fetchImpl !== "function") {
      return null;
    }
    const ts = now();
    if (!force && ts - lastHealthCheckAt < VISIBILITY_CHECK_MIN_INTERVAL_MS) {
      return null;
    }
    lastHealthCheckAt = ts;
    try {
      const resp = await fetchImpl("/healthz", { cache: "no-store", credentials: "same-origin" });
      if (!resp || !resp.ok) return null;
      const headerVer = resp.headers?.get?.(UI_VERSION_HEADER);
      if (isValidUiVersion(headerVer)) {
        observeServerVersion(headerVer);
        return headerVer.trim();
      }
      let data = null;
      try {
        data = await resp.json();
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        data = null;
      }
      if (isValidUiVersion(data?.ui_version)) {
        observeServerVersion(data.ui_version);
        return data.ui_version.trim();
      }
    } catch {
      return null;
    }
    return null;
  }

  const onVisibilityChange = () => {
    if (doc?.visibilityState === "visible") {
      void checkServerVersionNow();
    }
  };

  if (doc && typeof doc.addEventListener === "function" && !demoMode && cleanBooted) {
    doc.addEventListener("visibilitychange", onVisibilityChange);
  }

  // Returns false when the state could not be saved; then no older state stays behind.
  // notice is the time of the last notification click, hidden the time the page left
  // (pagehide). Both have a fixed width, so that recording them never needs more room.
  function saveNavigation({ href, held, notice = 0, hidden = 0 }) {
    if (!storage || typeof storage.setItem !== "function") return false;
    const time = value => String(Math.max(0, Math.floor(Number(value) || 0))).padStart(13, "0");
    try {
      storage.setItem(RELOAD_TARGET_STORAGE_KEY, JSON.stringify({
        href: String(href), held: held === true, notice: time(notice), hidden: time(hidden),
      }));
      return true;
    } catch {
      try {
        storage.removeItem?.(RELOAD_TARGET_STORAGE_KEY);
      } catch {
        return false;
      }
      return false;
    }
  }

  // The reload did not replace this page (restored from the back-forward cache, an
  // aborted or empty response): let a later update start again.
  function cancelReload() {
    update = transitionUpdate(update, { type: "RELOAD_FAILED" });
  }

  return {
    bootedVersion: cleanBooted,
    getPendingVersion: () => update.version ?? null,
    saveNavigation,
    cancelReload,
    observeServerVersion,
    flushPendingIfIdle,
    checkServerVersionNow,
    reloadNow: () => performReload(update.version ?? cleanBooted, { manual: true }),
    dispose() {
      disposed = true;
      if (doc && typeof doc.removeEventListener === "function") {
        doc.removeEventListener("visibilitychange", onVisibilityChange);
      }
    },
  };
}
