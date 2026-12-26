#!/usr/bin/env node
// Builds the two file viewers into web/viewer/dist. The output is committed, so the server builds without npm.
//   npm --prefix web/viewer ci && node web/viewer/build.mjs
import { build } from 'esbuild';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const modules = join(here, 'node_modules');
const out = join(here, 'dist');
const three = join(modules, 'three/examples/jsm/libs');
const pdf = join(modules, 'pdfjs-dist');

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const common = { bundle: true, minify: true, target: ['safari16.4', 'chrome111', 'firefox115'], legalComments: 'none', logLevel: 'warning', outdir: out, entryNames: '[name]' };
await build({
  ...common, entryPoints: [join(here, 'src/model.js'), join(here, 'src/pdf.js')], format: 'iife',
  // The loaders find their decoders with import.meta.url. A classic script has none, so give them this folder.
  banner: { js: 'var VIEWER_AT=new URL("x/y",document.currentScript.src).href;' },
  define: { 'import.meta.url': 'VIEWER_AT', 'process.env.NODE_ENV': '"production"' }
});
await build({ ...common, entryPoints: [join(here, 'src/model.css'), join(here, 'src/pdf.css')], loader: { '.svg': 'empty', '.gif': 'empty' }, external: ['instrument-sans.woff2'] });
await build({ ...common, entryPoints: { 'pdf.worker': join(pdf, 'legacy/build/pdf.worker.mjs') }, format: 'iife', define: {} });

await copyFile(join(here, '../fonts/instrument-sans-latin.woff2'), join(out, 'instrument-sans.woff2'));

// The loaders ask for these paths under libs/.
for (const file of ['draco/gltf/draco_wasm_wrapper.js', 'draco/gltf/draco_decoder.wasm', 'basis/basis_transcoder.js', 'basis/basis_transcoder.wasm']) {
  await mkdir(dirname(join(out, 'libs', file)), { recursive: true });
  await copyFile(join(three, file), join(out, 'libs', file));
}

// One file with an index: [u32 index length][index JSON][bytes].
const index = {}; const parts = []; let at = 0;
// Liberation Sans is GPL-2.0, so it stays out: a PDF that names Helvetica or Arial without the font uses the system's.
const pick = [['cmaps', /\.bcmap$/], ['standard_fonts', /^Foxit.*\.pfb$/], ['wasm', /^(openjpeg|jbig2|qcms_bg)\.wasm$/]];
for (const [folder, wanted] of pick) {
  for (const name of (await readdir(join(pdf, folder))).sort()) {
    if (!wanted.test(name)) continue;
    const bytes = await readFile(join(pdf, folder, name));
    index[name] = [at, bytes.length]; parts.push(bytes); at += bytes.length;
  }
}
const head = Buffer.from(JSON.stringify(index));
const size = Buffer.alloc(4); size.writeUInt32LE(head.length);
const pdfDataPath = join(out, 'pdf.data');
const pdfDataTmp = join(out, `.pdf.data.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
try {
  await writeFile(pdfDataTmp, Buffer.concat([size, head, ...parts]));
  await rename(pdfDataTmp, pdfDataPath);
} catch (err) {
  await rm(pdfDataTmp, { force: true });
  throw err;
}
console.log((await readdir(out, { recursive: true })).sort().join('\n'));
