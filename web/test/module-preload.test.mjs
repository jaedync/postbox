// Each page preloads the scripts that its entry needs to start, so the browser asks for all of them at once.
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

for (const [page, entry] of [['index.html', 'app.js'], ['channels.html', 'channels.js']]) {
  test(`${page} preloads each script of the static import graph of ${entry} once, and no other`, () => {
    const links = [...read(page).matchAll(/<link rel="modulepreload" href="([^"]+)"/g)].map(([, href]) => href);
    assert.deepEqual(links.toSorted(), staticGraph(entry).map((name) => `./src/${name}`));
  });

  test(`each style sheet that ${page} preloads sets its own mark`, () => {
    const sheets = [...read(page).matchAll(/<link rel="preload" as="style" href="\.\/([^"]+)" data-mark="([^"]+)">/g)];
    assert.equal(sheets.length, 2);
    for (const [, file, mark] of sheets) assert.match(read(file), new RegExp(`${mark}: 1;`), file);
  });
}

test('the graph sees every import between the scripts', () => {
  for (const name of files) {
    const source = read(`src/${name}`);
    const quoted = names(source, /['"]\.\/([\w-]+\.js)['"]/g).filter((other) => files.includes(other));
    assert.deepEqual([...names(source, STATIC), ...names(source, DYNAMIC)].sort(), quoted.sort(), name);
  }
});
