// Pi's pi-tui package for tests that compare with Pi's own code: PI_TUI_DIR, else the copy
// inside a global Pi install (npm root -g). Null when there is none; those tests skip and say so.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function findDir() {
  if (process.env.PI_TUI_DIR) return process.env.PI_TUI_DIR;
  let root = "";
  try {
    root = execFileSync("npm", ["root", "-g"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
  } catch {
    return null; // No npm: no global Pi to compare with.
  }
  for (const rel of ["@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-tui", "@earendil-works/pi-tui"]) {
    const dir = path.join(root, rel);
    if (fs.existsSync(path.join(dir, "dist/index.js"))) return dir;
  }
  return null;
}

export const PI_TUI_DIR = findDir();
export const PI_TUI_VERSION = PI_TUI_DIR ? JSON.parse(fs.readFileSync(path.join(PI_TUI_DIR, "package.json"), "utf8")).version : null;
/** The pi-tui module, or null. */
export const piTui = PI_TUI_DIR ? await import(path.join(PI_TUI_DIR, "dist/index.js")) : null;
