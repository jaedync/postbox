// Tab title, tab icon and app badge: all three say how many requests wait on the reader.
// No count while signed out. Browsers pick among several icon links on their own, so a
// marked state replaces every icon link with one image and the plain state restores them.

export const ATTENTION_CAP = 99;
const ICON_SIZE = 64;
// Drawn on the brand mark, so it must read on light and dark browser chrome alike.
const DOT_COLOR = "#f76b15";
const TOP = "M13 18 A4 4 0 0 1 17 14 H47 A4 4 0 0 1 51 18 V26.5 H39.5 A7.5 7.5 0 0 1 24.5 26.5 H13 Z";
const BOTTOM = "M13 31 H20.876 A12 12 0 0 0 43.124 31 H51 V46 A4 4 0 0 1 47 50 H17 A4 4 0 0 1 13 46 Z";

function validCount(count) {
  return Number.isInteger(count) && count > 0 ? count : 0;
}

export function attentionTitle(base, count) {
  const n = validCount(count);
  if (!n) return base;
  return "(" + (n > ATTENTION_CAP ? ATTENTION_CAP + "+" : n) + ") " + base;
}

// A PNG data URL works in every browser that shows tab icons, including Safari, which
// does not repaint an SVG icon reliably. Returns null where no canvas exists.
export function renderMarkedIcon(doc = globalThis.document) {
  const canvas = doc?.createElement?.("canvas");
  const ctx = canvas?.getContext?.("2d");
  if (!ctx || typeof Path2D !== "function") return null;
  canvas.width = canvas.height = ICON_SIZE;
  ctx.fillStyle = "#1a1a1d";
  ctx.beginPath();
  ctx.roundRect(0, 0, ICON_SIZE, ICON_SIZE, 14);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.fill(new Path2D(TOP));
  ctx.fill(new Path2D(BOTTOM));
  // Cut a ring through the mark so the dot stays distinct at 16 px.
  ctx.globalCompositeOperation = "destination-out";
  ctx.beginPath();
  ctx.arc(50, 14, 17, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = DOT_COLOR;
  ctx.beginPath();
  ctx.arc(50, 14, 13, 0, Math.PI * 2);
  ctx.fill();
  return canvas.toDataURL("image/png");
}

export function createAttention({
  doc = globalThis.document,
  nav = globalThis.navigator,
  base = "Postbox",
  renderIcon = () => renderMarkedIcon(doc),
  report = message => console.warn(message),
} = {}) {
  const originals = Array.from(doc.head.querySelectorAll('link[rel~="icon"]'));
  // The browser or a push can leave a badge even when this page has never set one.
  let shown = null;
  let name = base;
  let marked = null;
  let iconUrl;
  let badgeFailed = false;

  const icon = () => {
    // One drawing serves every count: the title carries the number.
    if (iconUrl === undefined) {
      try {
        iconUrl = renderIcon() || null;
      } catch (error) {
        iconUrl = null;
        report("Postbox could not draw the tab icon: " + (error?.message || error));
      }
    }
    return iconUrl;
  };

  const setTitle = () => {
    const title = attentionTitle(name, shown);
    if (doc.title !== title) doc.title = title;
  };

  const setIcon = () => {
    const url = shown ? icon() : null;
    if (url && !marked) {
      for (const link of originals) link.remove();
      marked = doc.createElement("link");
      marked.rel = "icon";
      marked.type = "image/png";
      marked.sizes = ICON_SIZE + "x" + ICON_SIZE;
      marked.href = url;
      doc.head.append(marked);
    } else if (!url && marked) {
      marked.remove();
      marked = null;
      doc.head.append(...originals);
    }
  };

  const setBadge = () => {
    const call = shown ? nav?.setAppBadge?.(shown) : nav?.clearAppBadge?.();
    // Only installed web apps have a badge; other pages reject the call.
    Promise.resolve(call).catch(error => {
      if (badgeFailed) return;
      badgeFailed = true;
      report("Postbox could not update the app badge: " + (error?.message || error));
    });
  };

  return {
    // The name of the open view, which the count goes in front of.
    rename(next) {
      name = next;
      setTitle();
    },
    // count: requests that wait on the reader, or null while signed out.
    update(count, { reconcile = false } = {}) {
      const next = validCount(count);
      if (next !== shown) {
        shown = next;
        setTitle();
        setIcon();
      } else if (!reconcile) return;
      setBadge();
    },
    get count() {
      return shown;
    },
  };
}
