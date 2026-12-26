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

export function hasUnsavedFormDraft(doc = typeof document !== "undefined" ? document : null) {
  if (!doc || typeof doc.querySelectorAll !== "function") return false;
  const textareas = doc.querySelectorAll("textarea");
  for (const el of textareas) {
    if (el.disabled || el.readOnly) continue;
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

export function createUiVersionController({
  bootedVersion = readBootedUiVersion(),
  storage = typeof window !== "undefined" ? window.sessionStorage : null,
  hasDraft = () => hasUnsavedFormDraft(),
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
  let pendingVersion = null;
  let reloading = false;
  let lastHealthCheckAt = 0;
  let disposed = false;

  // Clear any old reload guard once we successfully booted onto the target version.
  const initialGuard = readReloadGuard(storage);
  if (cleanBooted && initialGuard && initialGuard.targetVersion === cleanBooted) {
    clearReloadGuard(storage);
  }

  function performReload(targetVersion, { manual = false } = {}) {
    if (disposed || reloading) return false;
    reloading = true;
    if (!manual && isValidUiVersion(targetVersion)) {
      if (!writeReloadGuard(storage, targetVersion, now())) {
        // Without its guard an update could reload again and again: the reader decides.
        reloading = false;
        onUpdatePending?.(targetVersion, { loopGuarded: true });
        return false;
      }
    } else if (manual) {
      clearReloadGuard(storage);
    }
    onReloading?.(targetVersion);
    reload();
    return true;
  }

  function observeServerVersion(rawVersion) {
    if (disposed || demoMode || !cleanBooted) return { action: "ignored" };
    if (!isValidUiVersion(rawVersion)) return { action: "ignored" };
    const serverVersion = rawVersion.trim();

    const guard = readReloadGuard(storage);
    const decision = shouldAllowAutoReload({
      bootedVersion: cleanBooted,
      serverVersion,
      guard,
      nowMs: now(),
    });

    if (decision.reason === "up_to_date") {
      pendingVersion = null;
      return { action: "up_to_date" };
    }

    pendingVersion = serverVersion;

    if (decision.reason === "loop_guarded") {
      onUpdatePending?.(serverVersion, { loopGuarded: true });
      return { action: "deferred", reason: "loop_guarded", version: serverVersion };
    }

    if (typeof hasDraft === "function" && hasDraft()) {
      onUpdatePending?.(serverVersion, { loopGuarded: false });
      return { action: "deferred", reason: "unsaved_draft", version: serverVersion };
    }

    if (!performReload(serverVersion, { manual: false })) {
      return { action: "deferred", reason: "no_guard", version: serverVersion };
    }
    return { action: "reloading", version: serverVersion };
  }

  function flushPendingIfIdle() {
    if (disposed || demoMode || !pendingVersion || reloading) return false;
    if (typeof hasDraft === "function" && hasDraft()) return false;
    const guard = readReloadGuard(storage);
    const decision = shouldAllowAutoReload({
      bootedVersion: cleanBooted,
      serverVersion: pendingVersion,
      guard,
      nowMs: now(),
    });
    if (!decision.reload) return false;
    return performReload(pendingVersion, { manual: false });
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
    reloading = false;
  }

  return {
    bootedVersion: cleanBooted,
    getPendingVersion: () => pendingVersion,
    saveNavigation,
    cancelReload,
    observeServerVersion,
    flushPendingIfIdle,
    checkServerVersionNow,
    reloadNow: () => performReload(pendingVersion || cleanBooted, { manual: true }),
    dispose() {
      disposed = true;
      if (doc && typeof doc.removeEventListener === "function") {
        doc.removeEventListener("visibilitychange", onVisibilityChange);
      }
    },
  };
}
