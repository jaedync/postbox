// The library of the demo and of the interface tests. The hub makes the real one (GET /api/library).
const TYPES = { markdown: 'document', html: 'page', form: 'form', gallery: 'image', motion: 'video', dashboard: 'data', diff: 'diff', card: 'other' };
const VIEWERS = { markdown: 'document', text: 'document', pdf: 'document', page: 'page', table: 'data', image: 'image', video: 'video', audio: 'audio', model: 'model' };
const BLOCKS = 14;

const plain = (text) => text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`]+/g, '').trim();
function ofMarkdown(text, title) {
  const blocks = [];
  for (const line of text.slice(0, 8000).split('\n')) {
    const [, heading, item, quote, row] = /^(?:#{1,6} (.+)|\s*(?:[-*]|\d+\.) (.+)|> (.+)|\|(.+)\|)$/.exec(line.trimEnd()) || [];
    if (row && /^[\s:|-]+$/.test(row) || !line.trim() || line.startsWith('```')) continue;
    if (row) blocks.push({ role: 'tr', text: row.split('|').map(plain).join(' | ') });
    else if (heading && !blocks.length && plain(heading) === title) continue;
    else blocks.push(heading ? { role: 'h', text: plain(heading) } : item ? { role: 'li', text: plain(item) } : quote ? { role: 'q', text: plain(quote) } : { role: 'p', text: plain(line) });
    if (blocks.length === BLOCKS) break;
  }
  return blocks;
}
const labelOf = (option) => (typeof option === 'string' ? option : option?.label || option?.value || '');
const ofForm = (fields) => fields.flatMap(({ label, options = [] }) => [{ role: 'q', text: label || '' }, ...options.slice(0, 4).map((option) => ({ role: 'o', text: labelOf(option) }))]).slice(0, BLOCKS);
const ofDiff = (files) => files.flatMap(({ hunks = [] }) => hunks).flatMap(({ lines = [] }) => lines).slice(0, BLOCKS)
  .map(({ kind, text }) => ({ role: { add: 'add', del: 'del' }[kind] || 'ctx', text: text || ' ' }));

export function previewOf({ kind, title, text = '', fields = [], files = [], kpis = [] }) {
  if (kind === 'form') return ofForm(fields);
  if (kind === 'diff') return ofDiff(files);
  if (kind === 'dashboard') return kpis.slice(0, 6).map(({ label, value }) => ({ role: 'm', text: `${label}\t${value}` }));
  return kind === 'markdown' ? ofMarkdown(text, title) : [];
}
export const typeOf = (kind, view) => TYPES[kind] || VIEWERS[view?.viewer] || 'other';

/** `items` hold what the hub sends for each artifact. */
export function demoLibrary(items, { type, q = '', before, limit = 60 } = {}) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const found = items.filter(({ title, author_handle: agent, author }) => words.every((word) => `${title} ${agent || author || ''}`.toLowerCase().includes(word)))
    .sort((a, b) => b.updated_at - a.updated_at || (a.id < b.id ? 1 : -1));
  const counts = { all: found.length };
  for (const item of found) counts[item.type] = (counts[item.type] || 0) + 1;
  const cursorOf = ({ updated_at: time, id }) => `${time}.${id}`;
  const list = found.filter((item) => !type || item.type === type);
  const start = before ? list.findIndex((item) => cursorOf(item) === before) + 1 : 0;
  const page = list.slice(start, start + limit);
  return { items: page, counts, next: start + limit < list.length ? cursorOf(page.at(-1)) : null };
}
