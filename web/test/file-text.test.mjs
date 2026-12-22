import test from 'node:test';
import assert from 'node:assert/strict';
import { colorLines, fileHref, formatSize, guessDelimiter, numberOf, parseDelimited, resolveInBundle } from '../src/file-text.js';

const view = { base_url: '/a/abc_-1/', entry: 'docs/report.md', files: [{ path: 'docs/report.md' }, { path: 'docs/img/a b#1.png' }, { path: 'clip.mp4' }] };

test('sizes use the units that a file manager shows', () => {
  assert.deepEqual([0, 999, 1000, 18450917, 999950, 5e9].map(formatSize), ['0 B', '999 B', '1 KB', '18.5 MB', '1 MB', '5 GB']);
});

test('a file link keeps each path part and refuses a folder that the server did not make', () => {
  assert.equal(fileHref(view, 'docs/img/a b#1.png'), '/a/abc_-1/docs/img/a%20b%231.png');
  assert.equal(fileHref(view, 'clip.mp4', { download: true }), '/a/abc_-1/clip.mp4?download=1');
  for (const base_url of ['https://other.test/a/x/', '//other.test/a/', '/a/../api/', 'javascript:alert(1)//', '', undefined]) assert.equal(fileHref({ base_url }, 'x'), null);
});

test('a relative link in a report finds its file and never leaves the artifact', () => {
  assert.equal(resolveInBundle(view, 'img/a%20b%231.png').href, '/a/abc_-1/docs/img/a%20b%231.png');
  assert.equal(resolveInBundle(view, '../clip.mp4').file.path, 'clip.mp4');
  for (const raw of ['../../etc/passwd', '../../../clip.mp4', '/api/threads', 'https://x.test/a.png', 'data:image/png;base64,AA', '#top', 'missing.png', '%E0%A4%A', null]) assert.equal(resolveInBundle(view, raw), null, String(raw));
});

test('a table keeps delimiters, line breaks and quotes inside its cells', () => {
  const { rows, complete } = parseDelimited('\ufeffname,note\r\n"a, b","line 1\nline 2"\r\n"say ""hi""",\n\nlast,1');
  assert.deepEqual(rows, [['name', 'note'], ['a, b', 'line 1\nline 2'], ['say "hi"', ''], ['last', '1']]);
  assert.equal(complete, true);
  assert.equal(parseDelimited('a\nb\nc\n', ',', 2).complete, false);
  assert.equal(guessDelimiter('a\tb\tc\n1,5\t2\t3'), '\t');
});

test('any table survives a write and a read', () => {
  let state = 7;
  const next = (to) => { state = (state * 48271) % 2147483647; return state % to; };
  const letters = ['a', ',', '"', '\n', ' ', 'é', ';', '\t', '0'];
  for (let run = 0; run < 400; run += 1) {
    const width = 2 + next(4);
    const rows = Array.from({ length: 1 + next(8) }, () => Array.from({ length: width }, () => Array.from({ length: next(6) }, () => letters[next(letters.length)]).join('')));
    const text = rows.map((row) => row.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(',')).join('\n');
    assert.deepEqual(parseDelimited(text, ',').rows, rows);
  }
});

test('numbers sort as numbers and other cells do not', () => {
  assert.deepEqual(['1,200', '-3.5', '$4.20', '12 %', '1e3', '', 'v2', '2026-12-21'].map(numberOf), [1200, -3.5, 4.2, 12, 1000, null, null, null]);
});

test('code colors never change the text and follow a comment over lines', () => {
  const source = ['const a = "x // y"; // note', '/* open', 'still */ return 42;', "it's '", ''];
  for (const extension of ['js', 'py', 'sql', 'html', 'unknown', 'constructor']) assert.deepEqual(colorLines(source, extension).map((parts) => parts.map((part) => part[1]).join('')), source, extension);
  const js = colorLines(source, 'js');
  assert.deepEqual(js[0].map((part) => part[0]), ['word', '', 'string', '', 'comment']);
  assert.deepEqual(js[1], [['comment', '/* open']]);
  assert.deepEqual(js[2].slice(0, 1), [['comment', 'still */']]);
});
