// The hub inlines this before stylesheets in both documents. Do not wait for
// app modules or store a second copy of the user's preference. The parity test
// checks the first two colors against the full compiler for every preset.
(() => {
  const presets = {
    'airmail-light': ['light', '#ffffff', '#141f30'],
    'airmail-dark': ['dark', '#1b212a', '#e9eef6'],
    'letterpress-light': ['light', '#fffefa', '#202421'],
    'letterpress-dark': ['dark', '#1c1e1d', '#f8f6ee'],
    'carbon-light': ['light', '#ffffff', '#16191f'],
    'carbon-dark': ['dark', '#16181d', '#f3f5f8'],
    'cassis-light': ['light', '#fffefd', '#241d29'],
    'cassis-dark': ['dark', '#1c171e', '#f7f1f4'],
    'postmark-light': ['light', '#fffdf8', '#202238'],
    'postmark-dark': ['dark', '#181a26', '#f8f4ea'],
    'harbor-light': ['light', '#fbfcf9', '#142d2d'],
    'harbor-dark': ['dark', '#111e21', '#e2f0ec'],
    'honey-light': ['light', '#fdfaf2', '#30291f'],
    'honey-dark': ['dark', '#201b16', '#f8edd8'],
    'ink-light': ['light', '#ffffff', '#111c2b'],
    'ink-dark': ['dark', '#101620', '#eff4fc'],
    'warm-paper-light': ['light', '#faf8f5', '#1c1917'],
    'warm-paper-dark': ['dark', '#141312', '#ece9e2'],
    'catppuccin-latte': ['light', '#eff1f5', '#494c66'],
    'catppuccin-mocha': ['dark', '#1e1e2e', '#cdd6f4'],
    'tokyo-night-day': ['light', '#e1e2e7', '#274285'],
    'tokyo-night': ['dark', '#1a1b26', '#c0caf5'],
    'rose-pine-dawn': ['light', '#faf4ed', '#504c6f'],
    'rose-pine': ['dark', '#191724', '#e0def4'],
    'gruvbox-light': ['light', '#fbf1c7', '#3c3836'],
    'gruvbox-dark': ['dark', '#282828', '#ebdbb2'],
    'kanagawa-lotus': ['light', '#f2ecbc', '#494958'],
    'kanagawa-wave': ['dark', '#1f1f28', '#dcd7ba'],
    'nord': ['dark', '#2e3440', '#d8dee9'],
    'solarized-light': ['light', '#fdf6e3', '#455359'],
    'solarized-dark': ['dark', '#002b36', '#b0babb'],
  };
  const families = [
    ['airmail', 'airmail-light', 'airmail-dark'],
    ['letterpress', 'letterpress-light', 'letterpress-dark'],
    ['carbon', 'carbon-light', 'carbon-dark'],
    ['cassis', 'cassis-light', 'cassis-dark'],
    ['postmark', 'postmark-light', 'postmark-dark'],
    ['harbor', 'harbor-light', 'harbor-dark'],
    ['honey', 'honey-light', 'honey-dark'],
    ['ink', 'ink-light', 'ink-dark'],
    ['warm-paper', 'warm-paper-light', 'warm-paper-dark'],
    ['catppuccin', 'catppuccin-latte', 'catppuccin-mocha'],
    ['tokyo-night-pair', 'tokyo-night-day', 'tokyo-night'],
    ['rose-pine-pair', 'rose-pine-dawn', 'rose-pine'],
    ['gruvbox', 'gruvbox-light', 'gruvbox-dark'],
    ['kanagawa', 'kanagawa-lotus', 'kanagawa-wave'],
    ['solarized', 'solarized-light', 'solarized-dark'],
  ];
  const root = document.documentElement;
  const media = matchMedia('(prefers-color-scheme: dark)');
  function read(key) {
    try { return localStorage.getItem(key)?.trim(); }
    catch { return null; } // Private browsing can disable storage.
  }
  function custom() {
    let scheme;
    try { scheme = JSON.parse(read('postbox.custom_theme.v1')); }
    catch { return null; }
    const hex = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
    if (!hex(scheme?.background) || !hex(scheme.foreground) || !['light','dark'].includes(scheme.appearance)) return null;
    if (scheme.accent && !hex(scheme.accent)) return null;
    if (Array.isArray(scheme.ansi) && (scheme.ansi.length > 16 || scheme.ansi.some(c => !hex(c)))) return null;
    // The foreground from an import may have no contrast until compilation.
    const [r,g,b] = scheme.background.slice(1).match(/../g).map(c => parseInt(c,16) / 255)
      .map(v => v <= 0.04045 ? v/12.92 : ((v+0.055)/1.055)**2.4);
    const ink = r*0.2126 + g*0.7152 + b*0.0722 > 0.179 ? '#000000' : '#ffffff';
    return [scheme.appearance, scheme.background, ink];
  }
  function paint() {
    const saved = read('postbox_theme');
    const mode = ['light','dark'].includes(saved) ? saved : 'system';
    const dark = mode === 'system' ? media.matches : mode === 'dark';
    const preset = read('postbox_theme_preset');
    const family = families.find(([id]) => id === preset) ?? families[0];
    const fixed = Object.hasOwn(presets,preset) ? presets[preset] : null;
    const [scheme, bg, fg] = (preset === 'custom' && custom()) || fixed || presets[family[dark ? 2 : 1]];
    root.dataset.theme = mode;
    root.style.colorScheme = scheme;
    root.style.setProperty('--bg', bg);
    root.style.setProperty('--fg', fg);
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.content = bg;
  }
  paint();
  if (!root.hasAttribute('data-startup')) {
    media.addEventListener('change', paint);
    return;
  }

  // A delayed app may still finish. A failed stylesheet must never reveal
  // unstyled controls, even if all scripts finish successfully.
  const transitions = {
    loading: { slow:'delayed', error:'failed', ready:'ready' },
    delayed: { error:'failed', ready:'ready' },
    failed: {}, ready: {},
  };
  function transition(event) {
    const next = transitions[root.dataset.startup]?.[event];
    if (!next) return;
    root.dataset.startup = next;
    if (next === 'ready' || next === 'failed') {
      clearTimeout(deadline);
      window.removeEventListener('error', assetError, true);
      window.removeEventListener('postbox-ready', ready);
    }
  }
  function assetError({target}) {
    if (target?.matches?.('link[rel="stylesheet"],script[type="module"]')) transition('error');
  }
  const ready = () => transition('ready');
  function loadStyle(preload) {
    return new Promise((resolve, reject) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.media = 'not all';
      link.href = preload.href;
      link.onload = () => resolve(link);
      link.onerror = reject;
      document.head.append(link);
    });
  }
  // Each sheet sets the property that its preload names (data-mark).
  // WebKit can use a sheet some milliseconds after its media change. The first question comes at
  // once and the next ones follow with the shortest timer, because the app waits for the answer.
  // A timer and not a frame: a tab in the background draws no frames.
  async function stylesApply(marks) {
    const styles = getComputedStyle(root);
    const applied = key => styles.getPropertyValue(key).trim() === '1';
    const end = Date.now() + 1000;
    for (let asked = 0; asked < 40 || Date.now() < end; asked++) {
      if (marks.every(applied)) return true;
      await new Promise(done => setTimeout(done, 4));
    }
    return false;
  }
  // Parser-blocking styles prevent even the retry control from painting. Start
  // the module only after the styles apply: it may send read receipts on render.
  async function launch() {
    const sheets = document.querySelectorAll('link[rel="preload"][as="style"]');
    try {
      const links = await Promise.all(Array.from(sheets, loadStyle));
      for (const link of links) link.media = 'all';
      if (!(await stylesApply(Array.from(sheets, sheet => sheet.dataset.mark)))) return transition('error');
      const script = document.createElement('script');
      script.type = 'module';
      script.src = document.querySelector('link[data-entry]').href;
      document.head.append(script);
    } catch {
      transition('error');
    }
  }
  document.addEventListener('DOMContentLoaded', launch, {once:true});
  const deadline = setTimeout(() => transition('slow'), 8000);
  window.addEventListener('error', assetError, true);
  window.addEventListener('postbox-ready', ready);
  // WebKit keeps a failed preload across a reload and never requests that file
  // again. A new fetch of the same address replaces it.
  function refetchAssets() {
    const hints = document.querySelectorAll('link[rel="modulepreload"],link[rel="preload"][as="style"]');
    const files = Array.from(hints, async ({href}) => (await fetch(href, {cache:'reload'})).arrayBuffer());
    return Promise.race([Promise.allSettled(files), new Promise(done => setTimeout(done, 5000))]);
  }
  document.addEventListener('click', async ({target}) => {
    if (target.id !== 'startup-reload') return;
    if (root.dataset.startup === 'failed') {
      target.disabled = true;
      await refetchAssets();
      target.disabled = false;
    }
    window.postboxStartReload();
  });
})();
// Notification clicks. The service worker relays a click to an open page as a
// message (sw.js openAlert). This script runs first in both documents, so a click
// that arrives before the app module runs or on the sign-in page still opens its
// thread: the address names it.
// A reload that this page starts (sign-in, Retry, a UI update) carries the address it
// had then. Until the new page loads, a history move or a notification click starts
// it again from the new address. In the app the router decides (window.postboxRouter):
// it keeps the page when the new address holds a link. The history listeners exist
// only while a reload is pending: an idle popstate listener here changed how WebKit
// returns from the HTML full view.
(() => {
  const VALID_ID = /^[A-Za-z0-9_-]{1,128}$/;
  const VALID_CHANNEL = /^[a-z0-9][a-z0-9._-]{0,39}$/;
  const targets = {
    'postbox:open-thread': ({ threadId }) => '#/thread/' + threadId,
    'postbox:open-post': ({ threadId, channel }) => typeof channel === 'string' && VALID_CHANNEL.test(channel) ? '#/c/' + channel + '/t/' + threadId : null,
  };
  if (typeof navigator === 'undefined' || typeof location === 'undefined') return;
  // The app saves its current address, whether a link is held, the time of the last
  // notification click and the time it left (ui-version.js saveNavigation). A request
  // carries the address of the moment it started (performance.timeOrigin), so only a
  // load that began while that app page was still open takes the state: a reload of
  // it, or any load when a notification came after the load began. A page between
  // them (an error page that tries again) left the app page before this load began.
  // Any page load clears the state.
  try {
    if (typeof sessionStorage !== 'undefined' && sessionStorage) {
      const raw = sessionStorage.getItem('postbox.reload_target.v1');
      sessionStorage.removeItem('postbox.reload_target.v1');
      const saved = JSON.parse(raw || 'null');
      const started = typeof performance !== 'undefined' ? Number(performance.timeOrigin) : NaN;
      const type = typeof performance !== 'undefined' ? performance.getEntriesByType?.('navigation')?.[0]?.type : null;
      // A state without 'hidden' (releases before 8f1ac0c) cannot show which page saved it.
      const fromApp = Number(saved?.hidden) >= started;
      const newer = type === 'reload' || Number(saved?.notice) >= Math.floor(started);
      const url = fromApp && newer && typeof saved?.href === 'string' ? new URL(saved.href, location.href) : null;
      if (url && url.origin === location.origin) {
        if (url.href !== location.href) history.replaceState(history.state, '', url.href);
        if (saved.held === true) window.postboxStartHeld = true;
      }
    }
  } catch (error) {
    console.warn('Could not read the reload target.', error?.name);
  }
  const restart = () => {
    if (window.postboxReloadPending && !window.postboxRouter) location.reload();
  };
  window.postboxStartReload = () => {
    if (!window.postboxReloadPending) {
      window.postboxReloadPending = true;
      if (!window.postboxRouter) {
        window.addEventListener('hashchange', restart);
        window.addEventListener('popstate', restart);
      }
    }
    location.reload();
  };
  navigator.serviceWorker?.addEventListener('message', ({ origin, data }) => {
    if (origin !== location.origin || !Object.hasOwn(targets, data?.type ?? '')) return;
    if (typeof data.threadId !== 'string' || !VALID_ID.test(data.threadId)) return;
    const hash = targets[data.type](data);
    if (!hash) return;
    // The app saves this time: a load that began earlier then takes this visit.
    window.postboxNoticeAt = Date.now();
    // A click for the open address fires no navigation event, but it is a new visit.
    if (location.hash.replace(/^#thread/, '#/thread') === hash) window.dispatchEvent(new Event('postbox-reopen'));
    else location.hash = hash; // hashchange restarts a pending reload
    window.dispatchEvent(new Event('postbox-notice'));
  });
})();
