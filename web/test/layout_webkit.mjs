// node --test web/test/layout_webkit.mjs
// The check of the layout (layout-faults.js) in WebKit: each planted fault, and the forms that only look like one.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { after, before, test } from 'node:test';

const web = new URL('../', import.meta.url);
const STYLE = `body { margin: 0; font: 16px/24px sans-serif; } .row { display: flex; align-items: center; gap: 8px; } .icon { width: 20px; height: 20px; }
  .flow { height: 300px; overflow-y: auto; } button { font: inherit; height: 44px; border: 0; background: #ddd; }`;
const ICON = '<svg class="icon" viewBox="0 0 20 20"><path d="M2 10h16"/></svg>';

/** name: [the fault, the page, the end of its path] */
const PLANTED = {
  'a page that scrolls to the side': ['sideways', '<div style="width:900px;height:20px">wide</div>'],
  'a list that scrolls to the side': ['sideways', '<div class="flow"><p style="width:900px">wide</p><div style="height:600px"></div></div>', 'div.flow'],
  'a text that its box cuts at the side': ['cut', '<div class="box" style="width:90px;overflow:hidden;white-space:nowrap"><b class="name">A long name of a file</b></div>', 'b.name'],
  'a text that its box cuts below': ['cut', '<div class="box" style="height:34px;overflow:hidden"><p class="name" style="margin:0;width:80px">Two lines of text</p></div>', 'p.name'],
  'a text on a text': ['overlap', '<p class="one" style="margin:0">First line</p><p class="two" style="margin:-20px 0 0">Second line</p>', 'p.two'],
  'a button on a text': ['overlap', '<div style="position:relative"><p class="one" style="margin:0">A line that goes to the end</p><button class="more" style="position:absolute;top:0;left:60px">More</button></div>', 'p.one'],
  'a button outside the screen': ['outside', '<div style="position:fixed;top:0;left:0;right:0;height:50px;overflow:visible"><button class="more" style="position:absolute;right:-30px">More</button></div>', 'button.more'],
  'an icon that is not in the middle of its row': ['uneven', `<div class="row" style="position:relative;height:28px"><b class="name">mira</b><button class="more" style="position:absolute;top:0;right:0;background:none;width:44px">${ICON}</button></div>`, 'button.more'],
};

const GOOD = {
  'a text that ends with dots': '<div style="width:90px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">A long name of a file</div>',
  'a text that ends after two lines with dots': '<p style="width:90px;overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2">A long text that goes over more than the two lines of this box</p>',
  'dots in a button that is as wide as the page': '<main style="overflow:hidden"><button style="display:flex;align-items:center;gap:8px;width:100%"><b>3 replies</b><span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">' + 'A long answer. '.repeat(20) + '</span></button></main>',
  'a table and a code block that scroll to the side': '<div style="overflow-x:auto;width:200px"><table><tr><td style="min-width:400px">A wide cell</td></tr></table></div><pre style="overflow:auto;width:200px;height:60px">one very long line of code that goes on and on and on\n\n\n\n\nend</pre>',
  'a long list with a bar on it': '<div class="flow">' + '<p>A line of the list</p>'.repeat(40) + '</div><nav style="position:fixed;top:120px;left:0;right:0"><button>Send</button></nav>',
  'a pill that floats over a list': '<div style="position:relative;z-index:2;height:0"><button style="margin:4px">New posts</button></div><div class="flow">' + '<p>A line of the list</p>'.repeat(40) + '</div>',
  'a long table that the keyboard can scroll': '<div role="region" tabindex="0" aria-label="Table" style="overflow-x:auto;width:300px"><table>' + '<tr><td style="min-width:500px">A wide cell</td></tr>'.repeat(60) + '</table></div>',
  'a closed drawer and a folded part': '<aside inert style="position:fixed;left:-300px;top:0;width:280px"><button>Hidden</button></aside><div style="height:0;overflow:hidden"><p>Folded</p></div>',
  'a name for a screen reader': '<div class="row"><span style="position:absolute;width:1px;height:1px;overflow:hidden">Unread</span><b>mira</b></div>',
  'large touch areas around small icons': `<div class="row"><b>mira</b><button style="margin:-12px;padding:12px;background:none">${ICON}</button><button style="margin:-12px;padding:12px;background:none">${ICON}</button></div>`,
  'close lines of a text': '<p style="line-height:17px;margin:0">Two lines of a text that stand close to one another and still are easy to read on the screen of a phone.</p>',
  'a wrapped row': '<div class="row" style="flex-wrap:wrap;width:120px"><b>One word</b><b>Two words</b><b>Three</b></div>',
  'a part that is wrong on purpose': '<div data-layout-ok="the preview of a page" style="width:90px;overflow:hidden;white-space:nowrap">A long name of a file</div>',
  'an open menu above the page': '<p>A line of text under the menu, which is long enough</p><div popover id="menu" style="inset:auto;top:0;left:0"><button>Open</button></div><script>menu.showPopover()</script>',
};

let server;
let browser;
let pw;
before(async () => {
  server = createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://localhost');
    if (pathname.startsWith('/src/')) response.setHeader('Content-Type', 'text/javascript').end(readFileSync(new URL('.' + pathname, web)));
    else response.setHeader('Content-Type', 'text/html').end('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body></body></html>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  pw = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
  pw = pw.default || pw;
  browser = await pw.webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER });
});
after(async () => { await browser?.close(); server?.close(); });

async function open(t, profile, body) {
  const context = await browser.newContext(pw.devices[profile]);
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${STYLE}</style></head><body>${body}</body></html>`);
  return page;
}
const look = (page) => page.evaluate(async () => {
  const { describeFault, layoutFaults } = await import('/src/layout-faults.js');
  return layoutFaults().map((fault) => describeFault(fault));
});

for (const profile of ['iPhone 15', 'iPad Pro 11']) {
  test(profile + ': the check finds each planted fault, and only that one', async (t) => {
    for (const [name, [kind, body, place = 'body']] of Object.entries(PLANTED)) {
      const found = await look(await open(t, profile, body));
      assert.deepEqual([...new Set(found.map((fault) => fault.kind))], [kind], `${name}: ${JSON.stringify(found)}`);
      if (place !== 'body') assert.ok(found.some(({ path }) => path.split(' | ').some((one) => one.endsWith(place))), `${name}: ${found[0].path}`);
      assert.match(found[0].detail, /^box -?\d+ -?\d+ \d+ \d+; by -?\d+ -?\d+ \d+ \d+; screen \d+ \d+; text 16px$/);
    }
  });

  test(profile + ': a form that only looks like a fault gives no report', async (t) => {
    for (const [name, body] of Object.entries(GOOD)) assert.deepEqual(await look(await open(t, profile, body)), [], name);
  });
}

// A person stops a list at any height. Lines, icons and boxes of a row then go out of view one by one.
const ROWS = [
  `<label class="row"><input type="checkbox" style="flex:none;width:22px;height:22px;margin:0"><span class="name" style="width:90px">Two lines of text</span></label>`,
  `<div class="row">${ICON}<b class="name" style="width:90px">A name that goes over three lines</b><button>More</button></div>`,
  `<button class="row" style="height:auto;background:none">${ICON}<span class="name" style="width:90px">Two lines of text</span></button>`,
].join('<p>A line of the list</p>');
const scrolled = (page) => page.evaluate(async () => {
  const { describeFault, layoutFaults } = await import('/src/layout-faults.js');
  const flow = document.querySelector('.flow');
  const found = [];
  for (let top = 0; top <= flow.scrollHeight - flow.clientHeight; top++) {
    flow.scrollTop = top;
    for (const fault of layoutFaults()) found.push({ top, ...describeFault(fault) });
  }
  return { found, end: flow.scrollTop };
});

for (const profile of ['iPhone 15', 'iPad Pro 11', 'Desktop Safari']) {
  test(profile + ': a row stays level at each place of its list, and a crooked one is found', async (t) => {
    const list = (rows, style = '') => `<div style="height:40px">Top</div><div class="flow" style="height:200px;${style}">${rows}<div style="height:300px"></div></div>`;
    const good = await scrolled(await open(t, profile, list(ROWS)));
    assert.ok(good.end > 200, 'the list scrolls past its rows');
    assert.deepEqual(good.found, []);
    const boxed = (html) => `<div style="height:240px;width:300px;overflow:hidden">${html}</div>`;
    assert.deepEqual((await scrolled(await open(t, profile, boxed(list(ROWS))))).found, [], 'in a box that cuts');
    const long = '<p style="margin:0;white-space:nowrap">A line that is much longer than the list and fades out at its side</p>'.repeat(9);
    assert.deepEqual((await scrolled(await open(t, profile, boxed(list(long, 'overflow-x:hidden;-webkit-mask-image:linear-gradient(90deg,#000 80%,transparent);mask-image:linear-gradient(90deg,#000 80%,transparent)'))))).found, [], 'lines that fade out');
    const log = `<div class="row"><b>Log</b><div class="flow" style="height:96px;width:200px">${'A long text of a log. '.repeat(60)}</div></div>`;
    assert.deepEqual((await scrolled(await open(t, profile, log))).found, [], 'a list in a row');
    const { found } = await scrolled(await open(t, profile, list(ROWS.replace('margin:0', 'margin:0 0 24px'))));
    assert.deepEqual([...new Set(found.map((fault) => fault.kind))], ['uneven']);
    assert.ok(found.some(({ top }) => top === 24), 'also with its first line out of view');
    // A folded text in the list is not part of its row.
    const folded = '<div class="row"><b>mira</b><div style="height:24px;overflow:hidden">Shown<br>Folded<br>Folded</div></div>';
    assert.deepEqual((await scrolled(await open(t, profile, list(folded + '<div style="height:200px"></div>')))).found, []);
  });
}

test('a page that does not change gets one look', async (t) => {
  const page = await open(t, 'iPhone 15', '<main><p>Quiet</p></main>');
  await page.clock.install();
  await page.evaluate(async () => {
    const { append } = Element.prototype;
    globalThis.looks = 0;
    // Each look puts a probe for the safe area in the page.
    document.body.append = function (...nodes) { looks += 1; return append.apply(this, nodes); };
    const { watchLayout } = await import('/src/layout-faults.js');
    watchLayout({ viewOf: () => 'You', report: () => {} });
  });
  await page.clock.runFor(60_000);
  const first = await page.evaluate(() => looks);
  assert.ok(first >= 1 && first <= 2, first + ' looks');
  await page.evaluate(() => { document.querySelector('p').textContent = 'New'; });
  await page.clock.runFor(60_000);
  assert.equal(await page.evaluate(() => looks), first + 1, 'a change gets one more');
});

test('a quiet page reports a fault once, a passing one never, and no text of the page', async (t) => {
  const page = await open(t, 'iPhone 15', '<main></main>');
  await page.clock.install();
  await page.evaluate(async () => {
    const { watchLayout } = await import('/src/layout-faults.js');
    globalThis.told = [];
    watchLayout({ viewOf: () => 'You', report: (fault) => told.push(fault) });
  });
  const FAULT = '<div style="width:90px;overflow:hidden;white-space:nowrap"><b class="name">Secret name of a file</b></div>';
  const show = (html) => page.evaluate((text) => { document.querySelector('main').innerHTML = text; }, html);
  const told = () => page.evaluate(() => told);
  await show(FAULT);
  await page.clock.runFor(1600);
  await show('');
  await page.clock.runFor(12_000);
  assert.deepEqual(await told(), [], 'one look is not enough');
  await show(FAULT);
  await page.clock.runFor(12_000);
  assert.equal((await told()).length, 1);
  await show(FAULT + '<p>more</p>');
  await page.clock.runFor(20_000);
  const all = await told();
  assert.equal(all.length, 1, 'the same fault goes once');
  assert.deepEqual([all[0].view, all[0].kind], ['You', 'cut']);
  assert.doesNotMatch(JSON.stringify(all), /Secret/);
});
