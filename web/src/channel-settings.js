// Settings: the photo and the colors of the reader, push notifications on this device, the password and the sign-out.
import { normalizePasswordStatus, saveStoredToken } from './api.js';
import { button } from './channel-parts.js';
import { createPasswordSettings } from './password-settings.js';
import { mountChannelPush, mountPushSettings } from './push.js';
import { BUILTIN_THEMES, DEFAULT_FAMILY, THEME_PAIRS, compileTerminalTheme } from './themes.js';
import { el } from './viewers.js';

const FAMILIES = [DEFAULT_FAMILY, 'letterpress', 'cassis', 'postmark'];
const MODES = ['system', 'light', 'dark'];
const capital = (word) => word[0].toUpperCase() + word.slice(1);

function group(title, ...children) {
  return el('section', 'settings-card', el('h2', 'section-heading', title), ...children);
}

/** `theme`: `read()` gives { mode, family, dark }, and `choose(change)` saves it and draws the page. */
function appearance(theme) {
  const modes = el('div', 'theme-options');
  const samples = el('div', 'color-samples');
  function sample(family, now) {
    const scheme = BUILTIN_THEMES.find((entry) => entry.id === THEME_PAIRS[family][now.dark ? 'dark' : 'light']);
    const tokens = compileTerminalTheme(scheme);
    const list = el('span', 'sample-list', el('i'), el('i'), el('i'));
    const page = el('span', 'sample-page', list, el('span', 'sample-pane', el('strong', null, 'Aa'), el('i'), el('i')));
    page.setAttribute('aria-hidden', 'true');
    const node = button('color-sample', capital(family), () => { theme.choose({ family }); draw(); }, page, el('span', 'sample-label', capital(family)));
    node.setAttribute('aria-pressed', String(now.family === family));
    const colors = { rail: tokens['--rail'], tray: tokens['--stock'], signal: tokens['--signal'], bg: scheme.background, fg: scheme.foreground, accent: scheme.accent, mark: scheme.selectionBackground };
    for (const [name, value] of Object.entries(colors)) node.style.setProperty('--sample-' + name, value);
    return node;
  }
  function draw() {
    const now = theme.read();
    modes.replaceChildren(...MODES.map((mode) => {
      const node = button('btn btn-quiet theme-option-btn' + (now.mode === mode ? ' is-active' : ''), capital(mode), () => { theme.choose({ mode }); draw(); });
      node.setAttribute('aria-pressed', String(now.mode === mode));
      return node;
    }));
    samples.replaceChildren(...FAMILIES.map((family) => sample(family, now)));
  }
  draw();
  return { node: group('Appearance', modes, samples), draw };
}

export function createSettings(api, { photos, theme, notice, leave }) {
  let node = null;
  let look = null;
  const show = (raw) => {
    const status = normalizePasswordStatus(raw);
    password.sync({ ...status, passwordConfigured: status.passwordSource !== 'none' });
  };
  const password = createPasswordSettings({ api, onChanged: show, onRefused: () => void readPassword() });
  async function readPassword() {
    try {
      const status = await api.getPasswordStatus();
      password.section.hidden = status === null;
      if (status) show(status);
    } catch (error) {
      console.warn('The password status did not load:', error?.status ?? error?.name);
      password.section.hidden = true;
    }
  }

  /** A channel can have another choice since the last visit. */
  const choices = el('div', 'push-choices');
  async function readChoices() {
    if (choices.querySelector(':disabled')) return; // A change is on its way.
    const fresh = el('div');
    try {
      await mountChannelPush(fresh, { api });
      choices.replaceChildren(...fresh.children);
    } catch (error) {
      console.warn('The push choices of the channels did not load:', error?.status ?? error?.name);
    }
  }

  const signOut = button('btn btn-secondary', 'Sign out', async () => {
    signOut.disabled = true;
    try {
      await api.logout();
    } catch (error) {
      // The session can still be valid, so the page must not show that it ended.
      console.warn('The hub did not confirm the sign-out:', error?.status ?? error?.name);
      signOut.disabled = false;
      notice('You are still signed in. Try again.', true);
      return;
    }
    photos.clear();
    saveStoredToken('');
    leave();
  });

  return {
    /** One set of controls for the life of the page, so a change that is on its way keeps its place. */
    open() {
      if (!node) {
        look = appearance(theme);
        const push = el('div', 'push-controls');
        const alerts = group('Push notifications', push, choices);
        const mail = el('a', 'settings-link', 'Devices, tokens and trash');
        mail.href = '/mail#/settings';
        password.section.hidden = true;
        node = el('div', 'settings', photos.settings(), look.node, alerts, password.section, el('div', 'settings-foot', signOut, mail));
        mountPushSettings(push, { api });
      }
      look.draw();
      password.reset();
      void readPassword();
      void readChoices();
      return node;
    },
  };
}
