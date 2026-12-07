// Inbox Zero Calm Watercolor Display controller.
// Synchronizes with the closed `state.calm` machine:
//   Hidden -> Loading -> Ready | Fallback
// Displays real public-domain museum watercolors from `/paintings/<id>.webp`.
// When no museum image file is available, displays clean typography only.

import { captionOf, periodOf, pickPainting, remember, seasonOf, seedOf } from "./calm-pick.js";

const RECENT_MAX = 480;
const LOAD_TRIES = 3;
const STORAGE_RECENT = "postbox_calm_recent";
const STORAGE_NOW = "postbox_calm_now";

let catalogPromise = null;
let manifestAvailablePromise = null;
function loadCatalog() {
  if (!catalogPromise) {
    catalogPromise = import("./paintings.js").then(
      (m) => m.PAINTINGS,
      () => {
        catalogPromise = null;
        return [];
      },
    );
  }
  return catalogPromise;
}

function checkPaintingsAvailable(baseUrl) {
  if (!baseUrl) return Promise.resolve(false);
  if (!manifestAvailablePromise) {
    manifestAvailablePromise = fetch(`${baseUrl}/manifest.json`, { cache: "no-cache" })
      .then(async (res) => {
        if (!res.ok) return true; // Older server or test static server without manifest: try loading.
        const data = await res.json().catch(() => null);
        return typeof data?.count === "number" ? data.count > 0 : true;
      })
      .catch(() => true);
  }
  return manifestAvailablePromise;
}

function readStorage(key) {
  try {
    return window.localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

function writeStorage(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Private browsing or quota full: continue without persistence.
  }
}

function loadPaintingImage(painting, baseUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.alt = "";
    img.decoding = "async";
    img.width = painting.w || 1400;
    img.height = painting.h || 1000;
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = `${baseUrl}/${painting.id}.webp`;
  });
}

export function createCalmController({ dispatch, isDark, paintingBaseUrl = "/paintings" }) {
  let activeTurn = 0;
  let activeKey = "";
  let renderedSignature = "";

  function currentWhen() {
    const now = new Date();
    return { seed: seedOf(now), period: periodOf(now), season: seasonOf(now) };
  }

  function keyOf(w) {
    return `${w.seed}|${w.period}|${w.season}`;
  }

  function storedCurrent(key, list) {
    const [storedKey, id] = readStorage(STORAGE_NOW).split("#");
    return storedKey === key ? list.find((p) => p.id === id) || null : null;
  }

  async function paint({ forceNew = false } = {}) {
    const when = currentWhen();
    const mine = ++activeTurn;
    activeKey = keyOf(when);

    const list = await loadCatalog();
    if (mine !== activeTurn) return;
    if (!list.length || !paintingBaseUrl) {
      dispatch({ type: "CALM_FALLBACK", painting: null });
      return;
    }

    const available = await checkPaintingsAvailable(paintingBaseUrl);
    if (mine !== activeTurn) return;
    if (!available) {
      dispatch({ type: "CALM_FALLBACK", painting: null });
      return;
    }

    let recent = readStorage(STORAGE_RECENT).split(",").filter(Boolean);
    let choice = forceNew ? null : storedCurrent(activeKey, list);

    for (let attempt = 0; attempt < LOAD_TRIES; attempt++) {
      const chosen = choice || pickPainting(list, when, recent);
      choice = null;
      if (!chosen) break;

      if (attempt === 0) {
        dispatch({ type: "CALM_LOADING", painting: chosen });
      }

      const img = await loadPaintingImage(chosen, paintingBaseUrl);
      if (mine !== activeTurn) return;

      recent = remember(recent, chosen.id, RECENT_MAX);
      writeStorage(STORAGE_RECENT, recent.join(","));

      if (img) {
        writeStorage(STORAGE_NOW, `${activeKey}#${chosen.id}`);
        dispatch({ type: "CALM_READY", painting: { ...chosen, _img: img } });
        return;
      }
    }

    dispatch({ type: "CALM_FALLBACK", painting: null });
  }

  return {
    sync(shouldShow, currentCalmTag) {
      if (!shouldShow) {
        if (currentCalmTag !== "Hidden") {
          activeTurn += 1;
          renderedSignature = "";
          dispatch({ type: "CALM_HIDE" });
        }
        return;
      }
      const nextKey = keyOf(currentWhen());
      if (currentCalmTag === "Hidden" || nextKey !== activeKey) {
        void paint({ forceNew: false });
      }
    },
    nextPainting() {
      void paint({ forceNew: true });
    },
    renderInto(container, calmState, { onNextPainting }) {
      if (calmState.tag === "Hidden") {
        container.hidden = true;
        container.replaceChildren();
        renderedSignature = "";
        return;
      }

      container.hidden = false;
      const dark = isDark();
      const painting = calmState.painting;
      const sig = `${calmState.tag}:${painting?.id || ""}:${dark ? "d" : "l"}`;
      if (sig === renderedSignature && container.firstElementChild) {
        return;
      }
      renderedSignature = sig;

      const wrapper = document.createElement("section");
      wrapper.className = `calm ${dark ? "on-dark" : "on-paper"}`;
      wrapper.dataset.calmState = calmState.tag;
      wrapper.dataset.paintingId = painting?.id || "";
      wrapper.setAttribute("aria-label", "Inbox clear");

      const header = document.createElement("p");
      header.className = "calm-zero-label";
      header.textContent = "Inbox clear";

      if (calmState.tag === "Ready" && painting?._img) {
        const art = document.createElement("div");
        art.className = "calm-art";
        art.setAttribute("aria-hidden", "true");
        art.append(painting._img);

        const cap = captionOf(painting);
        const footer = document.createElement("div");
        footer.className = "calm-meta";

        const caption = document.createElement("p");
        caption.className = "calm-cap";
        const titleNode = document.createElement("strong");
        titleNode.textContent = cap.title;
        caption.append(titleNode, ` · ${cap.by} · `);

        const link = document.createElement("a");
        link.href = cap.page;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = `${cap.museum} ↗`;
        caption.append(link);

        const nextBtn = document.createElement("button");
        nextBtn.type = "button";
        nextBtn.className = "btn btn-quiet calm-next-btn";
        nextBtn.textContent = "New painting";
        nextBtn.addEventListener("click", onNextPainting);

        footer.append(caption, nextBtn);
        wrapper.append(header, art, footer);
        container.replaceChildren(wrapper);
        requestAnimationFrame(() => {
          wrapper.classList.add("done");
        });
        return;
      }

      if (calmState.tag === "Loading") {
        const art = document.createElement("div");
        art.className = "calm-art";
        art.setAttribute("aria-hidden", "true");
        const placeholder = document.createElement("div");
        placeholder.className = "calm-loading-frame";
        art.append(placeholder);
        wrapper.append(header, art);
        container.replaceChildren(wrapper);
        return;
      }

      // Fallback when painting files are absent: clean typography only, no fake artwork.
      wrapper.classList.add("done");
      wrapper.append(header);
      container.replaceChildren(wrapper);
    },
  };
}
