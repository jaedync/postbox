// The mock of the two public file routes: /a/<cap>/<path> (artifact files) and /viewer/<file>.
// It sends the same headers as the hub behind its proxy, so a frame, a byte range or a policy that
// fails here fails there too. crates/postbox-server/tests/file_serving.rs pins the real headers.
import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';

export const CAP_TTL_SECONDS = 12 * 3600;
const CDN = 'https://cdn.jsdelivr.net https://unpkg.com https://esm.sh https://cdnjs.cloudflare.com https://fonts.googleapis.com https://fonts.gstatic.com';
const MIME = {
  html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4a: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg',
  pdf: 'application/pdf', glb: 'model/gltf-binary', gltf: 'model/gltf+json', stl: 'model/stl', obj: 'model/obj', ply: 'model/ply', '3mf': 'model/3mf', usdz: 'model/vnd.usdz+zip',
  csv: 'text/csv; charset=utf-8', tsv: 'text/tab-separated-values; charset=utf-8', md: 'text/markdown; charset=utf-8', txt: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8',
  woff2: 'font/woff2', wasm: 'application/wasm', zip: 'application/zip'
};
const VIEWERS = [
  ['page', /^html?$/], ['image', /^(png|jpe?g|gif|webp|avif|svg|bmp|ico)$/], ['video', /^(mp4|mov|m4v|webm)$/], ['audio', /^(m4a|mp3|wav|ogg|flac|aac)$/],
  ['model', /^(glb|gltf|stl|obj|ply|3mf|fbx|dae|usdz)$/], ['pdf', /^pdf$/], ['markdown', /^(md|markdown)$/], ['table', /^(csv|tsv)$/],
  ['text', /^(txt|log|json|jsonl|js|mjs|ts|tsx|jsx|py|rs|go|sh|css|toml|ya?ml|xml|sql|c|h|cpp|java|rb|diff|patch|mtl|ini|conf)$/]
];
const extension = (path) => extname(path).slice(1).toLowerCase();
export const mimeOf = (path) => MIME[extension(path)] || (viewerOf(path) === 'text' ? 'text/plain; charset=utf-8' : 'application/octet-stream');
export const viewerOf = (path) => VIEWERS.find(([, wanted]) => wanted.test(extension(path)))?.[0] || 'download';

/** A folder or a Map of path to Buffer. Returns the `view` that the API gives for an artifact. */
export async function bundleView(cap, source, { entry, poster = false } = {}) {
  const files = [];
  if (source instanceof Map) for (const [path, bytes] of source) files.push({ path, size: bytes.length });
  else for (const path of await readdir(source, { recursive: true })) { const info = await stat(join(source, path)); if (info.isFile()) files.push({ path: path.split(sep).join('/'), size: info.size }); }
  files.sort((a, b) => a.path.localeCompare(b.path));
  for (const file of files) Object.assign(file, { mime: mimeOf(file.path), viewer: viewerOf(file.path) });
  const chosen = entry || files.find((file) => file.path === 'index.html')?.path || (files.length === 1 ? files[0].path : null);
  return {
    viewer: chosen ? viewerOf(chosen) : 'folder', entry: chosen, base_url: `/a/${cap}/`, expires_at: Math.floor(Date.now() / 1000) + CAP_TTL_SECONDS,
    file_count: files.length, total_bytes: files.reduce((sum, file) => sum + file.size, 0), poster_url: poster ? `/a/${cap}/~poster` : null, files
  };
}

function send(req, res, bytes, headers) {
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let from = 0; let to = bytes.length - 1; let status = 200;
  if (range && (range[1] || range[2])) {
    from = range[1] ? Number(range[1]) : Math.max(0, bytes.length - Number(range[2]));
    to = range[1] && range[2] ? Math.min(Number(range[2]), to) : to;
    if (from > to) { res.writeHead(416, { ...headers, 'Content-Range': `bytes */${bytes.length}` }); res.end(); return; }
    status = 206;
  }
  const extra = status === 206 ? { 'Content-Range': `bytes ${from}-${to}/${bytes.length}` } : {};
  res.writeHead(status, { ...headers, ...extra, 'Accept-Ranges': 'bytes', 'Content-Length': to - from + 1, 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range, Content-Length' });
  res.end(req.method === 'HEAD' ? undefined : bytes.subarray(from, to + 1));
}

/** Answers a file request and returns true, or returns false for every other path. */
async function readFileOrNull(filePath) {
  try {
    return await readFile(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'EISDIR' || err?.code === 'ENOTDIR') return null;
    throw err;
  }
}

export async function serveFiles(req, res, { bundles = {}, webRoot }) {
  const url = new URL(req.url, 'http://mock');
  const host = `http://${req.headers.host}`;
  const viewer = /^\/viewer\/(.+)$/.exec(url.pathname);
  const file = /^\/a\/([^/]+)\/(.*)$/.exec(url.pathname);
  if (!viewer && !file) return false;
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Range', 'Access-Control-Allow-Methods': 'GET, HEAD' }); res.end(); return true; }
  const missing = () => { res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' }); res.end('Not found'); return true; };
  if (viewer) {
    const name = normalize(viewer[1]);
    if (name.startsWith('..')) return missing();
    const folder = name.endsWith('.html') ? 'viewer' : 'viewer/dist';
    const bytes = await readFileOrNull(join(webRoot, folder, name));
    if (!bytes) return missing();
    const policy = `sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads; default-src 'none'; script-src ${host} blob: 'unsafe-eval' 'wasm-unsafe-eval'; style-src ${host} 'unsafe-inline'; img-src ${host} data: blob:; connect-src ${host} data: blob:; font-src ${host} data: blob:; worker-src blob:; frame-ancestors ${host}`;
    send(req, res, bytes, { 'Content-Type': name.endsWith('.data') ? 'application/octet-stream' : mimeOf(name), 'Content-Security-Policy': policy, 'Cache-Control': 'no-cache' });
    return true;
  }
  const source = bundles[file[1]];
  if (!source) return missing();
  let path = decodeURIComponent(file[2]) || 'index.html';
  const special = path === '~download' || path === '~poster';
  if (special) path = path === '~poster' ? 'poster.png' : [...(source.files || source).keys()][0];
  const bytes = source instanceof Map ? source.get(path) : await readFileOrNull(join(source, normalize(path)));
  if (!bytes) return missing();
  const policy = `sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock; default-src ${host} ${CDN} data: blob: 'unsafe-inline' 'unsafe-eval'; frame-ancestors ${host}`;
  const name = path.split('/').pop();
  send(req, res, bytes, { 'Content-Type': mimeOf(path), 'Content-Security-Policy': policy, 'Cache-Control': 'private, max-age=3600', ...(url.searchParams.has('download') || special ? { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` } : {}) });
  return true;
}
