import test from 'node:test';
import assert from 'node:assert/strict';
import { createReadOrder } from '../src/read-order.js';
import { createTopicChanges } from '../src/topic-changes.js';

const ids = ({ threads }) => threads.map((topic) => topic.id).sort();

test('the page keeps its own version of a topic until a list from after the change', () => {
  const changes = createTopicChanges();
  const old = { id: 'a', unread: true };
  const read = { ...old, unread: false };
  const added = { id: 'link', unread: false };
  changes.note([old, { id: 'gone' }], [read, added], 2);
  const rows = [old, { id: 'gone' }, { id: 'b' }];
  const merged = changes.merge(rows, 2, [read, added]);
  assert.deepEqual(merged, { threads: [read, added, { id: 'b' }], kept: true });
  assert.deepEqual(changes.merge(rows, 3, merged.threads), { threads: rows, kept: false }, 'list 3 started after the change');
});

test('loaded details are no change of a row', () => {
  const changes = createTopicChanges();
  const topic = { id: 'a', title: 'A' };
  changes.note([topic], [{ ...topic, messages: [1], events: [], reads: [], artifact: {}, participants: [] }], 1);
  assert.equal(changes.merge([topic], 1, [topic]).kept, false);
  changes.note([topic], [], 1);
  changes.clear();
  assert.deepEqual(ids(changes.merge([topic], 1, [])), ['a'], 'a new session starts without changes');
});

test('in each order of lists and changes, no topic goes back to an older version', () => {
  let seed = 11;
  const next = (limit) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % limit; };
  for (let round = 0; round < 400; round += 1) {
    const reads = createReadOrder();
    const changes = createTopicChanges();
    const hub = new Map();
    const newest = new Map();
    const lists = [];
    const saving = [];
    let version = 0, page = [];
    // The page can lose a topic only after the hub removed it, and then it stays away.
    const check = (when) => {
      const shown = new Map(page.map((topic) => [topic.id, topic.version]));
      for (const [id, seen] of newest) {
        if (seen.gone) assert.ok(!shown.has(id), `round ${round}: ${when} brought ${id} back`);
        else if (!shown.has(id)) {
          assert.ok(!hub.has(id), `round ${round}: ${when} lost ${id}`);
          newest.set(id, { gone: true });
        } else assert.ok(shown.get(id) >= seen.version, `round ${round}: ${when} shows an older ${id}`);
      }
      for (const [id, at] of shown) newest.set(id, { version: at });
    };
    const local = (after, when) => { changes.note(page, after, reads.newest()); page = after; check(when); };
    const answer = () => {
      const { read, rows } = lists.splice(next(lists.length), 1)[0];
      if (read.show()) { page = changes.merge(rows, read.number, page).threads; check('a list'); }
    };
    for (let turn = 0; turn < 60; turn += 1) {
      const id = `t${next(4)}`;
      const kind = next(7);
      if (kind === 0 && (hub.has(id) || !newest.has(id)) && !saving.some((s) => s.id === id)) hub.set(id, { id, version: ++version });
      else if (kind === 1 || kind === 2) lists.push({ read: reads.start(), rows: [...hub.values()] });
      else if (kind === 3 && lists.length) answer();
      else if (kind === 4 && page.some((topic) => topic.id === id) && hub.has(id)) {
        // The hub takes the command now, and the page learns it later.
        const gone = next(3) === 0;
        if (gone) hub.delete(id); else hub.set(id, { id, version: ++version });
        saving.push({ id, gone, row: hub.get(id) });
      } else if (kind === 5 && saving.length) {
        const { id: saved, gone, row } = saving.shift();
        if (gone) local(page.filter((topic) => topic.id !== saved), 'a command');
        else if (hub.get(saved) === row) local([...page.filter((topic) => topic.id !== saved), row], 'a command');
      } else if (kind === 6 && hub.has(id) && !page.some((topic) => topic.id === id)) local([...page, hub.get(id)], 'a link');
    }
    while (lists.length) answer();
    const last = reads.start();
    last.show();
    page = changes.merge([...hub.values()], last.number, page).threads;
    assert.deepEqual(page.map((topic) => topic.version).sort(), [...hub.values()].map((topic) => topic.version).sort(), `round ${round}: a last list shows the hub`);
  }
});
