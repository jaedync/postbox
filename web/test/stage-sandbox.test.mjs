import test from 'node:test';
import assert from 'node:assert/strict';

// Minimal DOM harness so createStage runs directly in Node without a browser.
function installDomMock() {
  const makeNode = (tag) => {
    const attrs = new Map();
    const classes = new Set();
    const children = [];
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      dataset: {},
      style: {},
      hidden: false,
      tabIndex: 0,
      children,
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        contains: (n) => classes.has(n),
      },
      setAttribute(name, value) {
        attrs.set(name, String(value));
      },
      getAttribute(name) {
        return attrs.has(name) ? attrs.get(name) : null;
      },
      append(...items) {
        for (const item of items) {
          if (item != null) children.push(item);
        }
      },
      replaceChildren(...items) {
        children.length = 0;
        this.append(...items);
      },
      addEventListener() {},
      removeEventListener() {},
      querySelectorAll() { return []; },
      close() {},
      show() {},
      showModal() {},
      focus() {},
      dispatchEvent() {},
    };
    return node;
  };

  const docEl = { style: { colorScheme: 'light' } };
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    getComputedStyle: globalThis.getComputedStyle,
    MutationObserver: globalThis.MutationObserver,
    CustomEvent: globalThis.CustomEvent,
  };

  globalThis.document = {
    documentElement: docEl,
    hidden: false,
    activeElement: null,
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createTextNode: (text) => ({ textContent: text }),
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.getComputedStyle = () => ({
    getPropertyValue: () => '#ffffff',
  });
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.CustomEvent = class {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  };

  return () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  };
}

function findIframe(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.tagName === 'IFRAME') return node;
  for (const child of node.children || []) {
    const found = findIframe(child);
    if (found) return found;
  }
  return null;
}

test('L1: HTML artifact stage iframe omits clipboard-write and allow-popups-to-escape-sandbox', async () => {
  const restore = installDomMock();
  try {
    const { createStage } = await import('../src/stage.js');
    const stage = createStage({
      title: 'Agent HTML',
      kind: 'html',
      artifact_rev: 1,
      view: {
        viewer: 'page',
        entry: 'index.html',
        base_url: '/a/cap-test/',
        file_count: 1,
        total_bytes: 32,
        files: [{ path: 'index.html', size: 32, mime: 'text/html', viewer: 'page' }],
      },
    });
    const iframe = findIframe(stage.node);
    assert.ok(iframe, 'page stage must mount an iframe');
    const sandbox = iframe.getAttribute('sandbox') || '';
    const allow = iframe.getAttribute('allow') || '';
    assert.ok(sandbox.includes('allow-scripts'), 'page sandbox must keep allow-scripts');
    assert.ok(!sandbox.includes('allow-same-origin'), 'page sandbox must never grant allow-same-origin');
    assert.ok(
      !sandbox.includes('allow-popups-to-escape-sandbox'),
      `L1: page iframe sandbox must omit allow-popups-to-escape-sandbox, got: ${sandbox}`,
    );
    assert.ok(
      !allow.includes('clipboard-write'),
      `L1: page iframe allow must omit clipboard-write, got: ${allow}`,
    );
    assert.equal(iframe.getAttribute('referrerpolicy'), 'no-referrer');
    stage.dispose();

    const pdfStage = createStage({
      title: 'Paper PDF',
      kind: 'files',
      artifact_rev: 1,
      view: {
        viewer: 'pdf',
        entry: 'paper.pdf',
        base_url: '/a/cap-pdf/',
        file_count: 1,
        total_bytes: 64,
        files: [{ path: 'paper.pdf', size: 64, mime: 'application/pdf', viewer: 'pdf' }],
      },
    });
    const pdfIframe = findIframe(pdfStage.node);
    assert.ok(pdfIframe, 'pdf stage must mount an iframe');
    assert.ok(
      !(pdfIframe.getAttribute('allow') || '').includes('clipboard-write'),
      'pdf viewer iframe must not grant clipboard-write',
    );
    pdfStage.dispose();
  } finally {
    restore();
  }
});
