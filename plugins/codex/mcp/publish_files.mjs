// Publish files from disk: kind, title and local references, then resumable uploads.
// The Pi package and the MCP servers hold identical copies of this file. It follows the
// rules of `postbox publish` (crates/postbox-cli/src/publish).

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const fsp = fs.promises;

/** A proxy in front of a hub can limit the size of one request body. */
const PART_BYTES = 16 * 1024 * 1024;
const PARALLEL_FILES = 4;
/** Tries without progress before the upload stops: about 30 seconds. */
const MAX_STALLED_TRIES = 8;
const PART_TIMEOUT_MS = 15 * 60_000;
const PUBLISH_TIMEOUT_MS = 5 * 60_000;
const CHECK_TIMEOUT_MS = 25_000;
const MAX_FILES = 2000;
const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;
/** A larger document goes up as a file, because the hub keeps a body in its database. */
const INLINE_BODY_BYTES = 1024 * 1024;

const SKIPPED_NAMES = new Set([
  ".git", ".hg", ".svn", ".jj", ".DS_Store", "Thumbs.db", "desktop.ini", "node_modules", "__pycache__",
  ".venv", "venv", ".cache", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".direnv", ".idea", ".vscode",
]);
const STRUCTURED_KINDS = new Set(["form", "gallery", "dashboard", "motion", "card"]);
const PAGE = /\.(?:html?|xhtml)$/i;
const MARKDOWN = /\.(?:md|markdown)$/i;
const OUTSIDE = "is outside the folder of the page and was not published";

export class PublishError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = "PublishError";
    this.code = code ?? "publish_error";
    if (status !== undefined) this.status = status;
  }
}

const isLocal = (target) =>
  target !== "" && !/^[/#?\\]/.test(target) && !/^[^/?#]*:/.test(target) && !/[{}$<>]/.test(target);

const blank = (text) => text.replace(/[^\n]/g, " ");

const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi;
const MODULE = /(?:\bfrom\s*|\bimport\s*\(?\s*)(?:"(\.\.?\/[^"]+)"|'(\.\.?\/[^']+)')/g;
const SCRIPT_TEXT = /["'`]((?:\.{0,2}\/)*[\w@%+-][\w./@%+ -]*\.[A-Za-z][A-Za-z0-9]{1,8})["'`]/g;
const TAG = /<[a-zA-Z](?:[^>"']|"[^"]*"|'[^']*')*>/g;
const ATTRIBUTE = /[\s"'](srcset|imagesrcset|src|href|poster|style)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;

/** Local references of one document: `{ target, line, certain }`, each target once. */
export function references(name, text) {
  const found = new Map();
  const add = (at, raw, certain = true) => {
    const target = raw.trim().replaceAll("&amp;", "&");
    if (!isLocal(target) || found.has(target)) return;
    let line = 1;
    for (let i = text.indexOf("\n"); i !== -1 && i < at; i = text.indexOf("\n", i + 1)) line += 1;
    found.set(target, { target, line, certain });
  };
  const scan = (pattern, part, offset, certain = true) => {
    for (const match of part.matchAll(pattern)) {
      const value = match.slice(1).find((group) => group !== undefined);
      if (value !== undefined) add(offset + match.index + match[0].indexOf(value), value, certain);
    }
  };
  const script = (part, offset) => {
    scan(MODULE, part, offset);
    // A plain string is only a guess: a loader call or a list of files.
    scan(SCRIPT_TEXT, part, offset, false);
  };
  const html = () => {
    const clean = text.replace(/<!--.*?-->/gs, blank);
    for (const m of clean.matchAll(/(<style\b[^>]*>)(.*?)<\/style/gis)) scan(CSS_URL, m[2], m.index + m[1].length);
    const markup = clean.replace(/(<script\b[^>]*>)(.*?)(?=<\/script)/gis, (_all, open, body, at) => {
      script(body, at + open.length);
      return open + blank(body);
    });
    for (const tag of markup.matchAll(TAG)) {
      for (const m of tag[0].matchAll(ATTRIBUTE)) {
        const value = m[2] ?? m[3] ?? m[4];
        const at = tag.index + m.index + m[0].indexOf(value);
        const attribute = m[1].toLowerCase();
        if (attribute.endsWith("srcset")) {
          for (const candidate of value.split(",")) add(at, candidate.trim().split(/\s+/)[0]);
        } else if (attribute === "style") scan(CSS_URL, value, at);
        else add(at, value);
      }
    }
  };
  const markdown = () => {
    let offset = 0;
    let inCode = false;
    for (const line of text.split(/(?<=\n)/)) {
      if (line.trimStart().startsWith("```")) inCode = !inCode;
      else if (!inCode) scan(/!?\[[^\]]*\]\(([^)\s]+)[^)]*\)/g, line, offset);
      offset += line.length;
    }
  };
  switch (path.extname(name).toLowerCase()) {
    case ".html": case ".htm": case ".xhtml": html(); break;
    case ".css": scan(CSS_URL, text, 0); break;
    case ".js": case ".mjs": script(text, 0); break;
    case ".md": case ".markdown": markdown(); break;
    case ".gltf": scan(/"uri"\s*:\s*"([^"]+)"/g, text, 0); break;
    case ".obj": scan(/^\s*mtllib\s+(.+?)\s*$/gm, text, 0); break;
    case ".mtl": scan(/^\s*(?:map_\w+|bump|disp|decal|refl|norm)\s+(?:.*\s)?(\S+)\s*$/gim, text, 0); break;
    default:
  }
  return [...found.values()].sort((a, b) => a.line - b.line);
}

const NOFOLLOW_FLAGS =
  fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

/** Open a regular file without following a final symlink and verify `fstat` (and optional inode identity). */
async function openRegularNoFollow(file, expectedIdentity = null) {
  if (fs.constants.O_NOFOLLOW === undefined) {
    const lstat = await fsp.lstat(file);
    if (lstat.isSymbolicLink()) {
      const err = new Error(`refusing to follow symbolic link ${file}`);
      err.code = "ELOOP";
      throw err;
    }
  }
  const handle = await fsp.open(file, NOFOLLOW_FLAGS);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      const err = new Error(`${file} is not a regular file`);
      err.code = "EINVAL";
      throw err;
    }
    if (
      expectedIdentity !== null &&
      (stat.dev !== expectedIdentity.dev || stat.ino !== expectedIdentity.ino)
    ) {
      throw new PublishError(`${file} changed during the upload; publish again`);
    }
    return { handle, stat };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

async function readDocument(file) {
  const { handle, stat } = await openRegularNoFollow(file);
  try {
    if (stat.size > MAX_DOCUMENT_BYTES) return null;
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await handle.readFile());
    } catch (err) {
      if (err instanceof TypeError) return null;
      throw err;
    }
  } finally {
    await handle.close();
  }
}

function decodeTarget(target) {
  const bare = target.replace(/[?#].*$/s, "");
  try {
    return decodeURIComponent(bare);
  } catch {
    return bare;
  }
}

/** Join a relative target to a folder of the artifact. Null when it leaves the artifact. */
function join(folder, target) {
  const parts = folder.split("/").filter(Boolean);
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.pop() === undefined) return null;
  }
  return parts.join("/");
}

const inside = (root, file) => file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const UNRESOLVABLE_REALPATH_CODES = new Set(["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM", "ENAMETOOLONG"]);
async function realOrNull(file) {
  try {
    return await fsp.realpath(file);
  } catch (err) {
    if (UNRESOLVABLE_REALPATH_CODES.has(err?.code)) return null;
    throw err;
  }
}

/** `{ name, file }` of a target, null for a folder without an index page, or a problem text. */
async function locate(root, folder, target) {
  let name = join(folder, target);
  if (name === null) return OUTSIDE;
  let file = await realOrNull(path.join(root, name));
  if (file === null) return "does not exist";
  if ((await fsp.stat(file)).isDirectory()) {
    file = await realOrNull(path.join(file, "index.html"));
    if (file === null) return null;
    name = name === "" ? "index.html" : `${name}/index.html`;
  }
  return inside(root, file) && (await fsp.lstat(file)).isFile() ? { name, file } : OUTSIDE;
}

class FileSet {
  files = new Map();
  warnings = [];

  insert(name, file) {
    const present = this.files.get(name);
    if (present !== undefined && present !== file) {
      throw new PublishError(`${present} and ${file} are both named ${name}; put them in one folder and publish the folder`);
    }
    this.files.set(name, file);
    if (this.files.size > MAX_FILES) {
      throw new PublishError(`more than ${MAX_FILES} files; publish a zip archive or a smaller folder`);
    }
  }

  /** Add a folder below `prefix`. A link that leaves the folder is not followed. */
  async addFolder(folder, prefix) {
    const root = await fsp.realpath(folder);
    const pending = [[root, prefix]];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const [dir, base] = next;
      for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        const name = base + entry.name;
        if (/^\.env(?:\.|$)/.test(entry.name)) this.warnings.push(`skipped ${file}: it can hold secrets`);
        else if (SKIPPED_NAMES.has(entry.name) || entry.name.startsWith("._")) continue;
        else if (/[\\\x00-\x1f\x7f]/.test(name) || name.startsWith("~")) this.warnings.push(`skipped ${file}: the hub does not accept its name`);
        else if (entry.isDirectory()) pending.push([file, `${name}/`]);
        else if (entry.isFile()) this.insert(name, file);
        else if (entry.isSymbolicLink()) {
          const real = await realOrNull(file);
          if (real !== null && inside(root, real) && (await fsp.lstat(real)).isFile()) this.insert(name, real);
          else this.warnings.push(`skipped the link ${file}`);
        }
      }
    }
  }

  /** Add one file, then the local files that it and its style sheets, scripts and pages use. */
  async addFile(file) {
    const name = path.basename(file);
    // The links of a document start at the folder that the caller named, not at a link target.
    const root = await fsp.realpath(path.dirname(file));
    this.insert(name, await fsp.realpath(file));
    const pending = [name];
    for (let doc = pending.pop(); doc !== undefined; doc = pending.pop()) {
      if (!/\.(?:x?html?|css|m?js|md|markdown|gltf|obj|mtl)$/i.test(doc)) continue;
      const text = await readDocument(this.files.get(doc));
      if (text === null) continue;
      const folder = doc.includes("/") ? doc.slice(0, doc.lastIndexOf("/")) : "";
      for (const { target, line, certain } of references(doc, text)) {
        const wanted = decodeTarget(target);
        if (wanted === "") continue;
        let problem = null;
        // A script resolves a plain string from its page, and a module from itself.
        for (const from of certain ? [folder] : [folder, ""]) {
          const place = await locate(root, from, wanted);
          problem = typeof place === "string" ? place : null;
          if (place !== null && typeof place === "object") {
            if (!this.files.has(place.name)) {
              this.insert(place.name, place.file);
              pending.push(place.name);
            }
            break;
          }
        }
        if (problem !== null && certain) this.warnings.push(`${doc}:${line}: ${wanted} ${problem}`);
      }
    }
    return name;
  }
}

function documentTitle(name, text) {
  let raw = "";
  if (PAGE.test(name)) {
    const entities = { lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " ", amp: "&" };
    raw = (/<title[^>]*>(.*?)<\/title/is.exec(text)?.[1] ?? "").replace(/&(lt|gt|quot|#39|nbsp|amp);/g, (_all, key) => entities[key]);
  } else if (MARKDOWN.test(name)) {
    raw = /^#{1,6} +(.*?)#*\s*$/m.exec(text.replace(/^\s*```.*?(?:^\s*```|$(?![\s\S]))/gms, ""))?.[1] ?? "";
  }
  return [...raw.split(/\s+/).filter(Boolean).join(" ")].slice(0, 200).join("");
}

async function fileTitle(file, name = path.basename(file)) {
  const text = PAGE.test(name) || MARKDOWN.test(name) ? await readDocument(file) : null;
  return (text === null ? "" : documentTitle(name, text)) || path.parse(name).name;
}

async function inferKind(file, size, name = path.basename(file)) {
  const ext = path.extname(name).toLowerCase();
  if (ext === ".html" || ext === ".htm") return "html";
  if (MARKDOWN.test(name)) return "markdown";
  if (ext === ".diff" || ext === ".patch") return "diff";
  if (ext !== ".json" || size > INLINE_BODY_BYTES) return "files";
  const { handle, stat } = await openRegularNoFollow(file);
  try {
    if (stat.size > INLINE_BODY_BYTES) return "files";
    const parsed = JSON.parse(await handle.readFile("utf8"));
    if (STRUCTURED_KINDS.has(parsed?.kind)) return parsed.kind;
    return Array.isArray(parsed?.fields) ? "form" : "files";
  } catch (err) {
    if (err instanceof SyntaxError) return "files";
    throw err;
  } finally {
    await handle.close();
  }
}

async function fileDraft(file, size, wantedKind) {
  if (size === 0) throw new PublishError(`${file} is empty`);
  const name = path.basename(file);
  const real = await fsp.realpath(file);
  const kind = wantedKind ?? (await inferKind(real, size, name));
  if (!["html", "markdown", "files"].includes(kind)) {
    const text = await readDocument(real);
    if (text === null) throw new PublishError(`${file} is not UTF-8 text below 16 MB; use kind "files"`);
    const title = path.parse(name).name;
    if (!STRUCTURED_KINDS.has(kind)) return { kind, title, body: text, files: new Map(), warnings: [] };
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new PublishError(`kind "${kind}" needs a JSON file: ${err.message}`);
    }
    const payload = parsed?.kind !== undefined && parsed?.payload !== undefined ? parsed.payload : parsed;
    return { kind, title, payload, files: new Map(), warnings: [] };
  }
  const set = new FileSet();
  const entryName = await set.addFile(file);
  const entryReal = set.files.get(entryName) ?? real;
  const title = await fileTitle(entryReal, entryName);
  // Links between pages use the file name, and a body has none.
  const hasOtherPages = kind === "html" && [...set.files.keys()].some((other) => other !== entryName && PAGE.test(other));
  const text = kind === "files" || size > INLINE_BODY_BYTES || hasOtherPages ? null : await readDocument(entryReal);
  if (text === null || text.trim() === "") {
    return { kind: kind === "html" ? "html" : "files", title, entry: entryName, files: set.files, warnings: set.warnings };
  }
  set.files.delete(entryName);
  return { kind, title, body: text, files: set.files, warnings: set.warnings };
}

/** Same rule as the hub for the file that opens first, but only for a page or a document. */
function titlePage(names) {
  if (names.includes("index.html")) return "index.html";
  if (names.length === 1) return PAGE.test(names[0]) || MARKDOWN.test(names[0]) ? names[0] : null;
  const pages = names.filter((name) => !name.includes("/") && PAGE.test(name));
  return pages.length === 1 ? pages[0] : null;
}

/** Turn paths into one publish request: `{ kind, title, body?, payload?, entry?, files, warnings }`. */
export async function draftPaths(paths, { cwd = process.cwd(), kind } = {}) {
  if (paths.length === 0) throw new PublishError("no path to publish");
  const sources = await Promise.all(
    paths.map(async (given) => {
      const file = path.resolve(cwd, given.replace(/^~(?=\/|$)/, os.homedir()));
      try {
        return { file, stat: await fsp.stat(file) };
      } catch (err) {
        throw new PublishError(`cannot read ${file}: ${err.code ?? err.message}`);
      }
    }),
  );
  const [first] = sources;
  if (sources.length === 1 && !first.stat.isDirectory()) return fileDraft(first.file, first.stat.size, kind);
  if (kind !== undefined && kind !== "files" && kind !== "html") {
    throw new PublishError(`kind "${kind}" takes one file, not a folder or a list`);
  }
  const set = new FileSet();
  for (const { file, stat } of sources) {
    if (!stat.isDirectory()) await set.addFile(file);
    else await set.addFolder(file, sources.length === 1 ? "" : `${path.basename(file)}/`);
  }
  if (set.files.size === 0) throw new PublishError(`${first.file} has no files to publish`);
  const page = titlePage([...set.files.keys()]);
  const base = path.basename(first.file);
  const listTitle = sources.length === 1 ? base : `${base} and ${sources.length - 1} more`;
  const title = page === null ? listTitle : await fileTitle(set.files.get(page), page);
  return { kind: kind ?? "files", title, files: set.files, warnings: set.warnings };
}

async function hashFile(file) {
  let opened;
  try {
    opened = await openRegularNoFollow(file);
  } catch (err) {
    if (err instanceof PublishError) throw err;
    throw new PublishError(`cannot read ${file}: ${err?.code ?? err?.message ?? err}`);
  }
  const { handle, stat } = opened;
  const sha = crypto.createHash("sha256");
  let size = 0;
  let stream = null;
  try {
    stream = handle.createReadStream({ highWaterMark: 1024 * 1024, autoClose: true });
    for await (const chunk of stream) {
      sha.update(chunk);
      size += chunk.length;
    }
  } catch (err) {
    if (stream === null) await handle.close();
    if (err instanceof PublishError) throw err;
    throw new PublishError(`cannot read ${file}: ${err?.code ?? err?.message ?? err}`);
  }
  return {
    file,
    sha256: sha.digest("hex"),
    size,
    identity: { dev: stat.dev, ino: stat.ino },
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** HTTP access to one hub. `headers` holds the token and the identity of the session. */
class Hub {
  constructor(baseUrl, headers) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.headers = headers;
  }

  /** Send JSON, or a part of a file as a stream. Resolves with every HTTP status. */
  async request(method, route, { json, part, timeoutMs = PART_TIMEOUT_MS } = {}) {
    const url = new URL(`${this.baseUrl}${route}`);
    const headers = { ...this.headers, Accept: "application/json" };
    const text = json === undefined ? null : JSON.stringify(json);
    let partHandle = null;
    if (text !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(text));
    } else if (part !== undefined) {
      const opened = await openRegularNoFollow(part.file, part.identity ?? null);
      if (part.length === 0) {
        await opened.handle.close();
      } else {
        partHandle = opened.handle;
      }
      headers["Content-Type"] = "application/octet-stream";
      headers["Content-Length"] = String(part.length);
    }
    try {
      return await new Promise((resolve, reject) => {
        const client = url.protocol === "https:" ? https : http;
        const req = client.request(url, { method, headers, timeout: timeoutMs }, (res) => {
          const chunks = [];
          res.on("error", reject);
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let body = null;
            try {
              body = JSON.parse(raw);
            } catch (err) {
              if (!(err instanceof SyntaxError)) throw err;
              body = null;
            }
            resolve({ status: res.statusCode ?? 0, body, raw });
          });
        });
        req.on("timeout", () => req.destroy(new Error(`${method} ${url.pathname} timed out`)));
        req.on("error", reject);
        if (partHandle === null) {
          req.end(text ?? undefined);
          return;
        }
        const ownedHandle = partHandle;
        partHandle = null;
        const source = ownedHandle.createReadStream({
          start: part.start,
          end: part.start + part.length - 1,
          autoClose: true,
        });
        source.on("error", (err) => req.destroy(err));
        req.on("close", () => source.destroy());
        source.pipe(req);
      });
    } catch (err) {
      if (partHandle !== null) {
        await partHandle.close();
      }
      throw err;
    }
  }

  async json(method, route, json) {
    const answer = await this.request(method, route, { json, timeoutMs: PUBLISH_TIMEOUT_MS });
    if (answer.status >= 200 && answer.status < 300 && answer.body !== null) return answer.body;
    throw httpError(`${method} ${route}`, answer);
  }

  async uploadAll(blobs) {
    const unique = new Map(blobs.map((blob) => [blob.sha256, blob]));
    const answer = await this.request("POST", "/api/blobs/check", { json: { sha256: [...unique.keys()] } });
    if ([404, 405, 503].includes(answer.status)) {
      throw new PublishError("this hub cannot store files; update it, or publish one Markdown or HTML file", { status: answer.status });
    }
    if (!Array.isArray(answer.body?.missing)) throw httpError("POST /api/blobs/check", answer);
    const queue = answer.body.missing.map((sha256) => unique.get(sha256)).filter(Boolean);
    const worker = async () => {
      for (let blob = queue.shift(); blob !== undefined; blob = queue.shift()) await this.upload(blob);
    };
    await Promise.all(Array.from({ length: PARALLEL_FILES }, worker));
  }

  /** Send one file in parts. After an error, ask the hub for its offset and continue there. */
  async upload({ file, sha256, size, identity }) {
    const route = `/api/blobs/${sha256}`;
    let offset = 0;
    let stalled = 0;
    for (;;) {
      const length = Math.min(PART_BYTES, size - offset);
      let next = null;
      let problem;
      try {
        const answer = await this.request("PUT", `${route}?offset=${offset}&size=${size}`, {
          part: { file, start: offset, length, identity },
        });
        if (answer.body?.complete === true) return;
        if (answer.status === 409 || (answer.status >= 200 && answer.status < 300)) next = answer.body?.offset ?? offset;
        else if (answer.status === 422) throw new PublishError(`${file} changed during the upload; publish again`);
        else if (answer.status < 500 || answer.status === 507) throw httpError(`upload of ${file}`, answer);
        else problem = httpError(`upload of ${file}`, answer);
      } catch (err) {
        if (err instanceof PublishError) throw err;
        if (["ENOENT", "EACCES", "EISDIR", "ELOOP", "EINVAL", "ENOTDIR"].includes(err?.code)) {
          throw new PublishError(`cannot read ${file}: ${err.code}`);
        }
        problem = err;
      }
      if (next === null) next = (await this.storedOffset(route)) ?? offset;
      if (next > offset) stalled = 0;
      else if (stalled >= MAX_STALLED_TRIES) {
        throw problem instanceof PublishError ? problem : new PublishError(`the upload of ${file} makes no progress: ${problem?.message ?? "no new bytes"}`);
      } else await wait(250 * 2 ** Math.min(stalled++, 5));
      offset = Math.min(next, size);
    }
  }

  async storedOffset(route) {
    try {
      const { body } = await this.request("GET", route, { timeoutMs: 15_000 });
      // A complete blob needs one more PUT, which the hub answers at once.
      return body?.complete === true ? null : (body?.offset ?? null);
    } catch {
      return null;
    }
  }
}

function httpError(what, { status, body, raw }) {
  const text = body?.error ?? body?.message ?? raw.trim().slice(0, 300);
  return new PublishError(`${what} returned HTTP ${status}: ${text}`, { status, code: body?.code ?? `http_${status}` });
}

function findCli(env) {
  if (env.POSTBOX_BIN) return env.POSTBOX_BIN;
  const folders = [...(env.PATH ?? "").split(path.delimiter), path.join(os.homedir(), ".local/bin")];
  return folders.filter(Boolean).map((dir) => path.join(dir, "postbox")).find((file) => fs.existsSync(file)) ?? null;
}

/** Page check and poster by the postbox CLI. Without the CLI, or with an old one, nothing happens. */
async function checkWithCli({ id, entryFile, baseUrl, token, env }) {
  const cli = findCli(env);
  if (cli === null) return [];
  const args = ["check", id, ...(entryFile ? ["--file", entryFile] : [])];
  // The token goes through the environment: other users can read the arguments of a process.
  const childEnv = { ...env, POSTBOX_SERVER: baseUrl, ...(token ? { POSTBOX_TOKEN: token } : {}) };
  try {
    const { stdout } = await promisify(execFile)(cli, args, { env: childEnv, timeout: CHECK_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
    return stdout.split("\n").filter(Boolean);
  } catch {
    // The artifact is already published; its check is optional.
    return [];
  }
}

/**
 * Publish files, folders or a list of them.
 *
 * @param {{ paths: string[], cwd?: string, kind?: string, title?: string, fields?: Record<string, unknown>,
 *   baseUrl: string, token?: string | null, headers: Record<string, string>, env?: NodeJS.ProcessEnv, check?: boolean }} input
 * @returns {Promise<{ result: any, warnings: string[] }>} the answer of the hub and one line for each problem
 */
export async function publishPaths({ paths, cwd, kind, title, fields = {}, baseUrl, token, headers, env = process.env, check = true }) {
  const draft = await draftPaths(paths, { cwd, kind });
  const hub = new Hub(baseUrl, headers);
  const request = { ...fields, title: title ?? draft.title, kind: draft.kind };
  for (const key of ["body", "payload", "entry"]) if (draft[key] !== undefined) request[key] = draft[key];
  if (draft.files.size > 0) {
    const blobs = [];
    for (const [name, file] of draft.files) blobs.push({ name, ...(await hashFile(file)) });
    await hub.uploadAll(blobs);
    request.files = blobs.map(({ name, sha256 }) => ({ path: name, sha256 }));
  }
  const result = await hub.json("POST", "/api/artifacts", request);
  const warnings = [...draft.warnings];
  if (check && result?.view && result.artifact?.id) {
    const entryFile = draft.files.get(result.view.entry);
    warnings.push(...(await checkWithCli({ id: result.artifact.id, entryFile, baseUrl: hub.baseUrl, token, env })));
  }
  return { result, warnings };
}
