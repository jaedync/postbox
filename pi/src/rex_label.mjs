/**
 * The name of the Rex tab (window) that holds this session, when Pi runs in
 * Rex. Rex sets REX_BLOCK to the terminal block; the window whose layout holds
 * that block carries the tab label. Unnamed tabs read "Window <8 hex>": those
 * defaults are no name.
 */
import { execFile } from "node:child_process";

export const REX_TIMEOUT_MS = 1500;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const BLOCK_ID = /^block:[A-Za-z0-9-]{1,64}$/;
const DEFAULT_WINDOW = /^Window [0-9a-f]{8}$/;
const MAX_DEPTH = 32;

function holdsBlock(node, block, depth = 0) {
  if (depth > MAX_DEPTH || !node || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((child) => holdsBlock(child, block, depth + 1));
  if (node.block_id === block) return true;
  return Object.values(node).some((child) => typeof child === "object" && holdsBlock(child, block, depth + 1));
}

/**
 * The label of the window that holds `block` in a `rex window ls --json`
 * listing, or null for no window or a default name.
 */
export function rexWindowLabel(listing, block) {
  const windows = Array.isArray(listing?.windows) ? listing.windows : [];
  const win = windows.find((w) => w && typeof w === "object" && holdsBlock(w.layers, block));
  const label = typeof win?.label === "string" ? win.label.trim() : "";
  return label && !DEFAULT_WINDOW.test(label) ? label : null;
}

/**
 * Ask Rex for this session's tab label. Resolves to the label, null when the
 * session is not in Rex or the tab has no name, or undefined when Rex could
 * not answer (missing binary, timeout, bad output): the caller then keeps the
 * label it had.
 * @param {{ env?: NodeJS.ProcessEnv, execFileImpl?: typeof execFile, timeoutMs?: number }} [opts]
 * @returns {Promise<string | null | undefined>}
 */
export function readRexTabLabel({ env = process.env, execFileImpl = execFile, timeoutMs = REX_TIMEOUT_MS } = {}) {
  const block = typeof env?.REX_BLOCK === "string" ? env.REX_BLOCK.trim() : "";
  if (!BLOCK_ID.test(block)) return Promise.resolve(null);
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  const args = ["--autostart=false", "--color", "never", "--timeout", `${seconds}s`, "window", "ls", "--json", "-s", block];
  return new Promise((resolve) => {
    try {
      execFileImpl("rex", args, { timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true }, (err, stdout) => {
        if (err) return resolve(undefined);
        try {
          resolve(rexWindowLabel(JSON.parse(String(stdout)), block));
        } catch {
          resolve(undefined);
        }
      });
    } catch {
      resolve(undefined);
    }
  });
}
