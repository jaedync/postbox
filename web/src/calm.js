// Server-universal Inbox Zero Calm Watercolor controller.
// Synchronizes with the closed `state.calm` machine:
//   Hidden -> Loading -> Ready | Fallback
// Fetches the shared server-time painting from `GET /api/calm/current` (Central Time by default)
// with zero per-browser localStorage history and zero "New painting" button.

import { captionOf, periodOf, pickPainting, seasonOf, seedOf } from "./calm-pick.js";

let catalogPromise = null;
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

function loadPaintingImage(url, w, h) {
  return new Promise((resolve) => {
    const img = new Image();
    img.alt = "";
    img.decoding = "async";
    img.width = w || 1400;
    img.height = h || 1000;
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

export function createCalmController({
  dispatch,
  isDark,
  paintingBaseUrl = "/paintings",
  demoMode = false,
  getToken = null,
  withSession = (send) => send(),
  label = "Inbox is clear",
  quiet = "No messages in Inbox.",
}) {
  let activeTurn = 0;
  // The turn that still waits for its painting. sync() runs on each change of the workspace.
  let waitingTurn = 0;
  let activeSlotKey = "";
  let renderedSignature = "";

  function localSlotKey() {
    const now = new Date();
    return `${seedOf(now)}|${periodOf(now)}|${seasonOf(now)}`;
  }

  async function resolveUniversalPainting() {
    if (!demoMode) {
      try {
        const res = await withSession(() => {
          const headers = {};
          const token = typeof getToken === "function" ? getToken() : "";
          if (token) {
            headers.Authorization = `Bearer ${token}`;
          }
          return fetch("/api/calm/current", {
            cache: "no-cache",
            credentials: "same-origin",
            headers,
          });
        });
        if (res.ok) {
          const data = await res.json();
          if (data && data.available && data.painting) {
            return {
              slotKey: `${data.date}|${data.period}|${data.season}`,
              painting: data.painting,
              url: data.painting.url || `${paintingBaseUrl}/${data.painting.id}.webp`,
            };
          }
          if (data && data.available === false) {
            return { slotKey: `${data.date}|${data.period}|${data.season}`, painting: null, url: null };
          }
        }
      } catch (err) {
        console.warn("Could not load daily painting from server; using local catalog.", err?.name || err);
      }
    }

    if (!paintingBaseUrl) {
      return { slotKey: localSlotKey(), painting: null, url: null };
    }
    const list = await loadCatalog();
    if (!list.length) {
      return { slotKey: localSlotKey(), painting: null, url: null };
    }
    const now = new Date();
    const when = { seed: seedOf(now), period: periodOf(now), season: seasonOf(now) };
    const chosen = pickPainting(list, when);
    return {
      slotKey: `${when.seed}|${when.period}|${when.season}`,
      painting: chosen,
      url: chosen ? `${paintingBaseUrl}/${chosen.id}.webp` : null,
    };
  }

  async function paint() {
    const mine = ++activeTurn;
    waitingTurn = mine;
    const resolved = await resolveUniversalPainting();
    if (mine !== activeTurn) return;
    waitingTurn = 0;
    activeSlotKey = resolved.slotKey;

    if (!resolved.painting || !resolved.url) {
      dispatch({ type: "CALM_FALLBACK", painting: null });
      return;
    }

    dispatch({ type: "CALM_LOADING", painting: resolved.painting });
    const img = await loadPaintingImage(resolved.url, resolved.painting.w, resolved.painting.h);
    if (mine !== activeTurn) return;

    if (img) {
      dispatch({ type: "CALM_READY", painting: { ...resolved.painting, _img: img } });
      return;
    }

    dispatch({ type: "CALM_FALLBACK", painting: null });
  }

  return {
    sync(shouldShow, currentCalmTag) {
      if (!shouldShow) {
        if (waitingTurn) {
          activeTurn += 1;
          waitingTurn = 0;
        }
        if (currentCalmTag !== "Hidden") {
          activeTurn += 1;
          renderedSignature = "";
          dispatch({ type: "CALM_HIDE" });
        }
        return;
      }
      const nextKey = localSlotKey();
      if ((currentCalmTag === "Hidden" && !waitingTurn) || (activeSlotKey && nextKey !== activeSlotKey && demoMode)) {
        void paint();
      }
    },
    renderInto(container, calmState) {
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
      wrapper.setAttribute("aria-label", label);

      if (calmState.tag === "Ready" && painting?._img) {
        const art = document.createElement("div");
        art.className = "calm-art";
        art.setAttribute("aria-hidden", "true");
        art.append(painting._img);

        const cap = captionOf(painting);
        const caption = document.createElement("p");
        caption.className = "calm-cap";
        const titleNode = document.createElement("strong");
        titleNode.textContent = cap.title;
        caption.append(titleNode, ` · ${cap.by}`);
        if (cap.museum && cap.page) {
          caption.append(" · ");
          const link = document.createElement("a");
          link.href = cap.page;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent = `${cap.museum} ↗`;
          caption.append(link);
        }

        wrapper.append(art, caption);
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
        wrapper.append(art);
        container.replaceChildren(wrapper);
        return;
      }

      // Quiet typography fallback when painting files are absent.
      wrapper.classList.add("done");
      const note = document.createElement("p");
      note.className = "calm-quiet-note";
      note.textContent = quiet;
      wrapper.append(note);
      container.replaceChildren(wrapper);
    },
  };
}
