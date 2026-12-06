// Inbox Zero Calm Watercolor Display controller.
// Synchronizes with the closed `state.calm` machine:
//   Hidden -> Loading -> Ready | Fallback
// Falls back to a procedural SVG watercolor paper-wash when remote/local images
// are offline or unavailable, so zero broken image icons ever appear.

import { captionOf, fnv1a, periodOf, pickPainting, remember, seasonOf, seedOf } from "./calm-pick.js";

const RECENT_MAX = 480;
const STORAGE_RECENT = "postbox_calm_recent";
const STORAGE_NOW = "postbox_calm_now";
const SVG_NS = "http://www.w3.org/2000/svg";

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

function paletteFor(period, season, dark) {
  const lightPalettes = {
    dawn: { sky: "#f2dec9", mist: "#e7c6b3", far: "#9ba9b5", mid: "#7e8e85", near: "#5a6354", accent: "#c45a2d" },
    day: { sky: "#e9efe9", mist: "#d7e2db", far: "#8fa6b2", mid: "#6c8b78", near: "#4c6352", accent: "#b77746" },
    dusk: { sky: "#efd3bd", mist: "#dfa88c", far: "#8a7c8b", mid: "#685c6b", near: "#453e49", accent: "#c45a2d" },
    night: { sky: "#d6dce3", mist: "#b6c2cf", far: "#657488", mid: "#465468", near: "#2f3947", accent: "#9c7a54" },
  };
  const darkPalettes = {
    dawn: { sky: "#2d2521", mist: "#47342b", far: "#55616d", mid: "#404d48", near: "#2c342e", accent: "#d97348" },
    day: { sky: "#242825", mist: "#333d38", far: "#4e636e", mid: "#3d5347", near: "#2a3930", accent: "#c78b56" },
    dusk: { sky: "#2c2220", mist: "#52352b", far: "#574d5a", mid: "#413946", near: "#2b2630", accent: "#d97348" },
    night: { sky: "#1f242b", mist: "#2b3340", far: "#3e4b5c", mid: "#2d3847", near: "#1e2631", accent: "#b7956c" },
  };
  const base = (dark ? darkPalettes : lightPalettes)[period] || (dark ? darkPalettes.day : lightPalettes.day);
  if (season === "winter") {
    return { ...base, mid: dark ? "#4a535c" : "#8e9ca6", near: dark ? "#333b42" : "#66747e" };
  }
  if (season === "autumn") {
    return { ...base, mid: dark ? "#6b4a33" : "#a86d42", near: dark ? "#4a3324" : "#704a30" };
  }
  if (season === "spring") {
    return { ...base, mid: dark ? "#455c47" : "#7fa17e", near: dark ? "#2f4232" : "#557256" };
  }
  return base;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

// Procedural watercolor landscape on archival paper when museum WebP assets are unavailable.
export function buildWatercolorSvg(painting, dark) {
  const seed = fnv1a(painting.id || "postbox-calm");
  const w = 960;
  const h = 620;
  const period = painting.period === "any" ? "day" : painting.period || "day";
  const season = painting.season === "any" ? "summer" : painting.season || "summer";
  const p = paletteFor(period, season, dark);

  const svg = svgEl("svg", {
    viewBox: `0 0 ${w} ${h}`,
    width: w,
    height: h,
    role: "img",
    "aria-label": `${painting.title || "Watercolor landscape"} paper wash`,
    class: "calm-fallback-svg",
  });

  const defs = svgEl("defs");
  const filterId = `wash-${seed % 100000}`;
  const filter = svgEl("filter", { id: filterId, x: "-10%", y: "-10%", width: "120%", height: "120%" });
  filter.append(
    svgEl("feTurbulence", {
      type: "fractalNoise",
      baseFrequency: "0.014",
      numOctaves: "3",
      seed: seed % 997,
      result: "noise",
    }),
    svgEl("feDisplacementMap", {
      in: "SourceGraphic",
      in2: "noise",
      scale: "18",
      xChannelSelector: "R",
      yChannelSelector: "G",
    }),
  );
  defs.append(filter);
  svg.append(defs);

  // Soft paper base
  svg.append(svgEl("rect", { x: 0, y: 0, width: w, height: h, fill: dark ? "#211e1b" : "#f6efe5" }));

  const washGroup = svgEl("g", { filter: `url(#${filterId})` });
  const horizonY = 250 + (seed % 70);
  const sunX = 200 + ((seed >> 4) % 560);
  const sunY = 120 + ((seed >> 8) % 90);

  // Sky wash bands
  washGroup.append(
    svgEl("rect", { x: -20, y: -20, width: w + 40, height: horizonY + 80, fill: p.sky, opacity: "0.85" }),
    svgEl("ellipse", { cx: sunX, cy: sunY, rx: 220, ry: 110, fill: p.mist, opacity: "0.65" }),
    svgEl("circle", { cx: sunX, cy: sunY, r: period === "night" ? 28 : 48, fill: p.accent, opacity: "0.42" }),
  );

  // Layered distant, mid, and foreground hills
  const ridge = (baseY, amp, stepSeed, fill, opacity) => {
    const pts = [`M -20 ${h + 20}`, `L -20 ${baseY}`];
    for (let x = 0; x <= w + 120; x += 120) {
      const wave = Math.sin((x / w) * Math.PI * 2 + stepSeed) * amp;
      const offset = (((seed >> ((x / 120) % 12)) & 15) - 7) * 2.2;
      pts.push(`Q ${x - 60} ${Math.round(baseY + wave + offset)} ${x} ${Math.round(baseY + wave * 0.6)}`);
    }
    pts.push(`L ${w + 20} ${h + 20}`, "Z");
    return svgEl("path", { d: pts.join(" "), fill, opacity });
  };

  washGroup.append(
    ridge(horizonY + 10, 34, (seed % 7) * 0.7, p.far, "0.62"),
    ridge(horizonY + 95, 28, (seed % 11) * 0.9, p.mid, "0.68"),
    ridge(horizonY + 185, 22, (seed % 13) * 1.1, p.near, "0.74"),
  );

  // Subtle reflected water shimmer stroke
  washGroup.append(
    svgEl("ellipse", {
      cx: sunX,
      cy: horizonY + 135,
      rx: 150,
      ry: 24,
      fill: p.mist,
      opacity: "0.35",
    }),
  );

  svg.append(washGroup);
  return svg;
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
    if (!list.length) {
      dispatch({ type: "CALM_HIDE" });
      return;
    }

    let recent = readStorage(STORAGE_RECENT).split(",").filter(Boolean);
    const current = forceNew ? null : storedCurrent(activeKey, list);
    const chosen = current || pickPainting(list, when, recent);
    if (!chosen) {
      dispatch({ type: "CALM_HIDE" });
      return;
    }

    recent = remember(recent, chosen.id, RECENT_MAX);
    writeStorage(STORAGE_RECENT, recent.join(","));
    writeStorage(STORAGE_NOW, `${activeKey}#${chosen.id}`);

    dispatch({ type: "CALM_LOADING", painting: chosen });

    if (!paintingBaseUrl) {
      await Promise.resolve();
      if (mine !== activeTurn) return;
      dispatch({ type: "CALM_FALLBACK", painting: chosen });
      return;
    }

    const img = await loadPaintingImage(chosen, paintingBaseUrl);
    if (mine !== activeTurn) return;

    if (img) {
      dispatch({ type: "CALM_READY", painting: { ...chosen, _img: img } });
    } else {
      dispatch({ type: "CALM_FALLBACK", painting: chosen });
    }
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

      const cap = captionOf(painting);

      const wrapper = document.createElement("section");
      wrapper.className = `calm ${dark ? "on-dark" : "on-paper"}`;
      wrapper.dataset.calmState = calmState.tag;
      wrapper.dataset.paintingId = painting?.id || "";
      wrapper.setAttribute("aria-label", "Inbox zero watercolor");

      const header = document.createElement("p");
      header.className = "calm-zero-label";
      header.textContent = "Inbox clear";

      const art = document.createElement("div");
      art.className = "calm-art";
      art.setAttribute("aria-hidden", "true");

      if (calmState.tag === "Ready" && painting._img) {
        art.append(painting._img);
      } else if (calmState.tag === "Fallback") {
        art.append(buildWatercolorSvg(painting, dark));
      } else {
        const placeholder = document.createElement("div");
        placeholder.className = "calm-loading-frame";
        art.append(placeholder);
      }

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

      if (calmState.tag === "Ready" || calmState.tag === "Fallback") {
        requestAnimationFrame(() => {
          wrapper.classList.add("done");
        });
      }
    },
  };
}
