#!/usr/bin/env node
// node scripts/build-preview.mjs <empty-output-directory>
// For an offline build, point ESBUILD_MODULE at an installed esbuild 0.28.2 module.
// The resulting index.html needs no server, browser storage or network access.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";

const web = resolve(import.meta.dirname, "../web");
const version = "0.28.2";

function loadBundler() {
  const require = createRequire(import.meta.url);
  const path = process.env.ESBUILD_MODULE || execFileSync("npx", [
    "--yes", `--package=esbuild@${version}`, "node", "-p",
    'require.resolve("esbuild", {paths: process.env.PATH.split(require("node:path").delimiter)})',
  ], { encoding: "utf8" }).trim();
  const bundler = require(path);
  if (bundler.version !== version) throw new Error(`Use esbuild ${version}.`);
  return bundler;
}

// These are build-time seams in the real web client. Never ship an unpatched
// client or silently fall back to the development fixtures if a seam moves.
function position(source, marker) {
  const start = source.indexOf(marker);
  if (start === -1 || start !== source.lastIndexOf(marker)) {
    throw new Error(`Expected exactly one preview marker in web/: ${marker}`);
  }
  return start;
}

function replace(source, marker, text) {
  const start = position(source, marker);
  return source.slice(0, start) + text + source.slice(start + marker.length);
}

function until(source, marker, next, text = "") {
  const start = position(source, marker);
  const end = position(source, next);
  if (end <= start) throw new Error(`Unexpected preview marker order: ${marker}`);
  return source.slice(0, start) + text + source.slice(end);
}

function offlineApi(source) {
  // Retain createApiClient's demo operations, including answer submission, but
  // omit all HTTP/SSE code, sample credentials and device enrollment methods.
  source = source.slice(0, position(source, "async function doFetch(url, options)")) +
    'throw new Error("This preview requires demo mode.");\n}';
  source = until(source, "function buildDemoFixtures()", "const isTransientStatus =",
    'import { buildDemoFixtures } from "../../scripts/preview-fixtures.mjs";\n');
  source = until(source, "async approveDevice(", "async listTokens(");
  source = until(source, "async createToken(", "async getAdminStatus(");
  source = until(source, "async loginWithPassword(", "async getPasswordStatus(");
  return until(source, "async changePassword(", "async listPeers(");
}

function offlineApp(source) {
  source = replace(source, 'const demoMode = params.get("demo") === "1";', "const demoMode = true;");
  // Keep appearance settings and shortcuts, not credential or local file inputs.
  source = until(source, "function renderAuthGate()", "function renderWorkspaceQueueOrThread()",
    'function renderAuthGate() { throw new Error("Sign-in is unavailable in the demo."); }\n');
  source = until(source, "const pwSection =", "const themeSection =");
  source = until(source, "const importRow =", "const licensesDetails =");
  source = until(source, 'if (typeof entry.upstream === "string"', 'row.append(head, meta);');
  source = replace(source, 'paintingBaseUrl: "/paintings"', 'paintingBaseUrl: ""');
  // The channels are a page of their own, and the preview is one file.
  source = until(source, `{
      id: "act-channels",`, `{
      id: "act-settings",`);
  source = replace(source, '["channels", document.getElementById("nav-channels-link")], ', '');
  return until(source, "const devSection =", "const keysSection =");
}

function offlineSource(name, source) {
  switch (name) {
    case "app.js": return offlineApp(source);
    case "api.js": return offlineApi(source);
    case "password-settings.js":
      return "export function createPasswordSettings() { return { sync() {}, reset() {} }; }";
    case "client-errors.js":
      return "export function watchErrors() {} export function reportRefusal() {} export function reportError() {}";
    case "push.js":
      return "export function initPush() {} export function mountPushSettings() {} export async function mountChannelPush() {}";
    case "calm.js":
      source = replace(source, 'paintingBaseUrl = "/paintings"', 'paintingBaseUrl = ""');
      // Use the normal no-art fallback. Do not fetch or bundle the museum catalog.
      source = until(source, "let catalogPromise =", "function loadPaintingImage(");
      return until(source, "async function resolveUniversalPainting()", "async function paint()",
        "async function resolveUniversalPainting() { return { slotKey: localSlotKey(), painting: null, url: null }; }\n");
    case "renderers.js":
      // Even Markdown typed into a new post must not open a URL or load an image.
      return replace(source, "return SAFE_URL_RE.test(trimmed) ? trimmed : null;", "return null;");
    case "themes.js":
      // Keep the license text. Remove links to the upstream sites.
      return source.replace(/upstream: "https:\/\/[^"\n]+"/g, "upstream: null");
    default: return source;
  }
}

function routeDemoForms() {
  // Opaque frames can suppress the native form submit event. The offline app
  // only changes in-memory fixtures and has no external submission route.
  document.addEventListener("click", event => {
    const button = event.target.closest('button[type="submit"]');
    if (!button?.form || button.disabled || event.defaultPrevented) return;
    event.preventDefault();
    if (button.form.reportValidity()) {
      button.form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: button }));
    }
  });
}

async function bundle() {
  const result = await loadBundler().build({
    entryPoints: [join(web, "src/app.js")],
    bundle: true, write: false, format: "iife", target: "es2022", minify: true,
    // Shadow browser capabilities in the bundle, never on the host page.
    define: {
      "window.localStorage": "demoStorage", "globalThis.localStorage": "demoStorage",
      "window.sessionStorage": "null", "globalThis.fetch": "undefined",
      "window.isSecureContext": "false", navigator: "{}", Notification: "undefined", PushManager: "undefined",
    },
    banner: { js: "(() => { const demoStorage = { getItem: () => null, setItem() {}, removeItem() {} };" },
    footer: { js: "(" + routeDemoForms.toString() + ")();})();" },
    plugins: [{ name: "preview", setup(build) {
      build.onLoad({ filter: /\.js$/ }, ({ path }) => ({
        contents: offlineSource(basename(path), readFileSync(path, "utf8")), loader: "js",
      }));
    } }],
  });
  if (result.outputFiles.length !== 1 || result.warnings.length) throw new Error("Unexpected preview bundle output.");
  return result.outputFiles[0].text;
}

function styles() {
  const css = ["styles.css", "agents.css"].map(name => readFileSync(join(web, name), "utf8")).join("\n");
  const inline = css.replace(/url\("\.\/fonts\/([a-z0-9-]+\.woff2)"\)/g, (_, name) => {
    const font = readFileSync(join(web, "fonts", name));
    return `url("data:font/woff2;base64,${font.toString("base64")}")`;
  });
  if (/@import\b|url\((?!"data:)|<\/style/i.test(inline)) throw new Error("Unsupported resource in styles.css.");
  return inline;
}

async function buildPreview(out) {
  mkdirSync(out, { recursive: true });
  if (readdirSync(out).length) throw new Error("Choose an empty output directory.");
  const js = await bundle();
  const hash = createHash("sha256").update(js).digest("base64");
  const csp = `default-src 'none'; connect-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; font-src data:; img-src data:`;
  let html = readFileSync(join(web, "index.html"), "utf8");
  html = replace(html, '<meta charset="utf-8">', `<meta charset="utf-8">\n  <meta http-equiv="Content-Security-Policy" content="${csp}">`);
  // Offline previews start with the in-memory palette and one CSP-approved bundle.
  html = replace(html, '<script src="./first-paint.js"></script>', '');
  html = replace(html, ' data-startup="loading"', '');
  html = replace(html, '<link rel="preload" as="style" href="./agents.css" data-mark="--postbox-agents">', "");
  html = html.replace(/<a [^>]*href="\/channels"[^>]*>[\s\S]*?<\/a>/g, "");
  if (html.includes("/channels")) throw new Error("The preview still links to the channels.");
  html = replace(html, "__POSTBOX_UI_VERSION__", "demo");
  html = replace(html, "<title>Postbox</title>", "<title>Postbox · Demo</title>");
  html = replace(html, '<span class="brand-name">Postbox</span>', '<span class="brand-name">Postbox</span><span class="demo-label">Demo</span>');
  html = replace(html, '<div id="topbar-right" class="topbar-right">', '<div id="topbar-right" class="topbar-right"><span class="mobile-only meta-text">Demo</span>');
  html = html.replace(/\s*<link rel="(?:manifest|icon|apple-touch-icon|preload|modulepreload)"[^>]*>/g, "");
  html = replace(html, '</head>', `<link rel="icon" href="data:,">\n  <style>${styles()}</style></head>`);
  html = replace(html, '</body>', `<script>${js}</script></body>`);
  if (html.match(/<script\b/gi)?.length !== 1 || html.match(/<\/script>/gi)?.length !== 1 ||
      /\b(?:localStorage|sessionStorage|EventSource|indexedDB)\b|\.serviceWorker\.register\(|\/api\/|pb_demo_|\bhttps?:\/\/(?!www\.w3\.org\/2000\/svg)/i.test(html)) {
    throw new Error("The bundle still contains a network, storage or script reference. Check the preview adapters.");
  }
  const targetPath = join(out, "index.html");
  const tmpPath = join(out, `.index.html.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmpPath, html, { flag: "wx" });
    renameSync(tmpPath, targetPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

const [out, ...extra] = process.argv.slice(2);
if (!out || out.startsWith("-") || extra.length) {
  console.error("Usage: node scripts/build-preview.mjs <empty-output-directory>");
  process.exitCode = 1;
} else {
  await buildPreview(out);
}
