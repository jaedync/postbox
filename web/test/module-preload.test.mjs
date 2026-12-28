// index.html preloads the scripts that app.js needs to start, so the browser asks for all of them at once.
// Without the list it finds them one level of imports at a time.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

const web = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, web), 'utf8');
const files = readdirSync(new URL('src/', web));
const STATIC = /^(?:import|export)\s(?:[^'"();=]*\sfrom\s*)?['"]\.\/([^'"]+)['"]/gm;
const DYNAMIC = /\bimport\(\s*['"]\.\/([^'"]+)['"]/g;
const names = (source, pattern) => [...source.matchAll(pattern)].map(([, name]) => name);

/** The scripts that the static imports of `entry` reach, with `entry`. */
function staticGraph(entry) {
  const found = new Set([entry]);
  for (const name of found) for (const next of names(read(`src/${name}`), STATIC)) found.add(next);
  return [...found].sort();
}

test('index.html preloads each script of the static import graph of app.js once, and no other', () => {
  const links = [...read('index.html').matchAll(/<link rel="modulepreload" href="([^"]+)"/g)].map(([, href]) => href);
  assert.deepEqual(links.toSorted(), staticGraph('app.js').map((name) => `./src/${name}`));
});

test('the graph sees every import between the scripts', () => {
  for (const name of files) {
    const source = read(`src/${name}`);
    const quoted = names(source, /['"]\.\/([\w-]+\.js)['"]/g).filter((other) => files.includes(other));
    assert.deepEqual([...names(source, STATIC), ...names(source, DYNAMIC)].sort(), quoted.sort(), name);
  }
});
