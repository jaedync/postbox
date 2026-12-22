// Pure text work for the file viewers: delimited tables, code colors, sizes and file links.

export function formatSize(bytes) {
  const size = Number(bytes) || 0;
  if (size < 1000) return `${size} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = size / 1000; let at = 0;
  while (value >= 999.5 && at < units.length - 1) { value /= 1000; at += 1; }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, '')} ${units[at]}`;
}

const BASE = /^\/a\/[A-Za-z0-9._~-]+\/$/;

/** The link of one file. The server gives the folder; a path can hold any character. */
export function fileHref(view, path, { download = false } = {}) {
  if (!BASE.test(view?.base_url || '')) return null;
  return view.base_url + String(path).split('/').map(encodeURIComponent).join('/') + (download ? '?download=1' : '');
}

/** A relative link in a report becomes the link of a file in the same artifact, or null. */
export function resolveInBundle(view, raw, from = view?.entry || '') {
  if (typeof raw !== 'string' || !raw || /^[a-z][a-z0-9+.-]*:|^\/|^#/i.test(raw)) return null;
  const [path, hash = ''] = raw.split('#');
  const parts = from.split('/').slice(0, -1);
  let decoded;
  try { decoded = decodeURIComponent(path.split('?')[0]); } catch { return null; }
  for (const part of decoded.split('/')) {
    if (part === '..') { if (!parts.length) return null; parts.pop(); } else if (part && part !== '.') parts.push(part);
  }
  const wanted = parts.join('/');
  const file = view?.files?.find((entry) => entry.path === wanted);
  const href = file && fileHref(view, file.path);
  return href ? { file, href: href + (hash ? `#${hash}` : '') } : null;
}

export function guessDelimiter(text) {
  const head = text.slice(0, 20000).split(/\r?\n/).slice(0, 12);
  let best = ','; let score = 0;
  for (const mark of [',', '\t', ';', '|']) {
    const counts = head.filter(Boolean).map((line) => line.split(mark).length - 1);
    const least = Math.min(...counts);
    if (counts.length && least > 0 && least > score) { best = mark; score = least; }
  }
  return best;
}

/** RFC 4180: quoted cells can hold the delimiter, a line break and a doubled quote. */
export function parseDelimited(text, delimiter = guessDelimiter(text), limit = Infinity) {
  const rows = []; let row = []; let cell = ''; let quoted = false; let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const endRow = () => { row.push(cell); cell = ''; if (row.length > 1 || row[0] !== '') rows.push(row); row = []; };
  for (; at < text.length && rows.length < limit; at += 1) {
    const char = text[at];
    if (quoted) {
      if (char !== '"') cell += char;
      else if (text[at + 1] === '"') { cell += '"'; at += 1; } else quoted = false;
    } else if (char === '"' && cell === '') quoted = true;
    else if (char === delimiter) { row.push(cell); cell = ''; } else if (char === '\n') endRow();
    else if (char !== '\r') cell += char;
  }
  if (rows.length < limit && (cell !== '' || row.length)) endRow();
  return { rows, complete: at >= text.length };
}

const NUMBER = /^\s*[-+]?[$€£]?\d[\d,]*(?:\.\d+)?(?:e[-+]?\d+)?\s*%?\s*$/i;
export function numberOf(cell) {
  if (!NUMBER.test(cell || '')) return null;
  const value = Number(cell.replace(/[$€£,%\s]/g, ''));
  return Number.isFinite(value) ? value : null;
}

const WORDS = {
  js: 'as async await break case catch class const continue default delete do else export extends false finally for from function if import in instanceof interface let new null of return static super switch this throw true try type typeof undefined var void while yield',
  py: 'and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield match case self',
  rs: 'as async await break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while dyn',
  go: 'break case chan const continue default defer else fallthrough false for func go goto if import interface map nil package range return select struct switch true type var',
  sh: 'case do done elif else esac export fi for function if in local return set then until while',
  sql: 'add all alter and as asc between by case create default delete desc distinct drop else end exists from group having in index inner insert into is join left like limit not null on or order outer primary references right select set table then union unique update values when where with'
};
const SLASH = { line: '//', open: '/*', close: '*/' };
const HASH = { line: '#' };
const LANGUAGES = {
  js: [SLASH, WORDS.js], mjs: [SLASH, WORDS.js], cjs: [SLASH, WORDS.js], ts: [SLASH, WORDS.js], tsx: [SLASH, WORDS.js], jsx: [SLASH, WORDS.js], json: [SLASH, 'true false null'], jsonl: [SLASH, 'true false null'],
  rs: [SLASH, WORDS.rs], go: [SLASH, WORDS.go], java: [SLASH, WORDS.js], c: [SLASH, WORDS.js], h: [SLASH, WORDS.js], cpp: [SLASH, WORDS.js], css: [{ open: '/*', close: '*/' }, ''],
  py: [HASH, WORDS.py], rb: [HASH, WORDS.py], sh: [HASH, WORDS.sh], bash: [HASH, WORDS.sh], yaml: [HASH, 'true false null'], yml: [HASH, 'true false null'], toml: [HASH, 'true false'], ini: [{ line: ';' }, ''], conf: [HASH, ''],
  sql: [{ line: '--', open: '/*', close: '*/' }, WORDS.sql], html: [{ open: '<!--', close: '-->' }, ''], xml: [{ open: '<!--', close: '-->' }, '']
};
const languageCache = new Map();
const quote = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function languageOf(extension) {
  if (!Object.hasOwn(LANGUAGES, extension)) return null;
  if (!languageCache.has(extension)) {
    const [comment, words] = LANGUAGES[extension];
    const pieces = [];
    if (comment.open) pieces.push(`(?<open>${quote(comment.open)})`);
    if (comment.line) pieces.push(`(?<comment>${quote(comment.line)}.*)`);
    pieces.push('(?<string>"(?:[^"\\\\]|\\\\.)*"|\'(?:[^\'\\\\]|\\\\.)*\'|`(?:[^`\\\\]|\\\\.)*`)', '(?<number>\\b\\d[\\w.]*\\b)');
    if (words) pieces.push(`(?<word>\\b(?:${words.split(' ').join('|')})\\b)`);
    languageCache.set(extension, { close: comment.close, pattern: new RegExp(pieces.join('|'), extension === 'sql' ? 'gi' : 'g') });
  }
  return languageCache.get(extension);
}

/** Splits lines into [kind, text] parts. The parts of a line always join to exactly that line. */
export function colorLines(lines, extension) {
  const language = languageOf(extension);
  if (!language) return lines.map((line) => [['', line]]);
  let inside = false;
  return lines.map((line) => {
    const parts = []; let at = 0;
    const put = (kind, end) => { if (end > at) parts.push([kind, line.slice(at, end)]); at = Math.max(at, end); };
    while (at < line.length) {
      if (inside) {
        const end = line.indexOf(language.close, at);
        inside = end < 0;
        put('comment', inside ? line.length : end + language.close.length);
        continue;
      }
      language.pattern.lastIndex = at;
      const match = language.pattern.exec(line);
      if (!match) { put('', line.length); break; }
      put('', match.index);
      const kind = Object.keys(match.groups).find((name) => match.groups[name] !== undefined);
      if (kind === 'open') { inside = true; continue; }
      put(kind, match.index + match[0].length);
    }
    return parts;
  });
}
