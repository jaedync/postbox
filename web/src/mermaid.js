// Pure-JS, zero-innerHTML, offline-safe SVG renderer for common Mermaid diagrams.
// Supports: flowchart / graph (TD, TB, LR, RL, BT), sequenceDiagram, and stateDiagram(-v2).
// Unsupported diagram types return null so callers render a safe formatted <pre><code> fallback.

const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_SOURCE_BYTES = 50_000;
const MAX_NODES = 200;
const MAX_EDGES = 500;
const MAX_SEQUENCE_EVENTS = 200;
let diagramCounter = 0;

function maxOf(nums, fallback = 0) {
  let best = fallback;
  let has = false;
  for (const n of nums) {
    if (!has || n > best) {
      best = n;
      has = true;
    }
  }
  return best;
}

function minOf(nums, fallback = 0) {
  let best = fallback;
  let has = false;
  for (const n of nums) {
    if (!has || n < best) {
      best = n;
      has = true;
    }
  }
  return best;
}

function stripQuotes(raw) {
  const s = String(raw || "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function splitLabelLines(raw) {
  const cleaned = stripQuotes(raw).replace(/<br\s*\/?>/gi, "\n").replace(/\\n/g, "\n");
  const lines = cleaned
    .split("\n")
    .map((l) => l.trim())
    .filter((l, idx, arr) => l.length > 0 || arr.length === 1);
  return lines.length > 0 ? lines : [""];
}

function measureTextWidth(text, charPx = 7.6) {
  return Math.max(24, Math.ceil(String(text || "").length * charPx));
}

function parseNodeToken(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;

  // Match shapes from most specific delimiters to simplest:
  // id(["label"]), id(("label")), id["label"], id("label"), id{"label"}, or bare id
  const patterns = [
    { re: /^([A-Za-z0-9_.-]+)\(\[([\s\S]+)\]\)$/, shape: "stadium" },
    { re: /^([A-Za-z0-9_.-]+)\(\(([\s\S]+)\)\)$/, shape: "circle" },
    { re: /^([A-Za-z0-9_.-]+)\[([\s\S]+)\]$/, shape: "rect" },
    { re: /^([A-Za-z0-9_.-]+)\(([\s\S]+)\)$/, shape: "round" },
    { re: /^([A-Za-z0-9_.-]+)\{([\s\S]+)\}$/, shape: "diamond" },
    { re: /^([A-Za-z0-9_.-]+)$/, shape: "bare" },
  ];

  for (const { re, shape } of patterns) {
    const m = trimmed.match(re);
    if (m) {
      const id = m[1];
      const label = shape === "bare" ? id : stripQuotes(m[2]);
      return { id, label, shape: shape === "bare" ? "rect" : shape, explicit: shape !== "bare" };
    }
  }
  return null;
}

// Match an edge connector between two node tokens in flowchart/graph syntax.
const EDGE_PATTERNS = [
  // Pipe-labeled arrows: -->|label|, -.->|label|, ==>|label|, ---|label|
  { re: /^(-{2,}>)\|([^|]+)\|/, style: "solid", arrow: true },
  { re: /^(-\.+->)\|([^|]+)\|/, style: "dashed", arrow: true },
  { re: /^(={2,}>)\|([^|]+)\|/, style: "thick", arrow: true },
  { re: /^(-{3,})\|([^|]+)\|/, style: "solid", arrow: false },
  // Inline-labeled arrows: -- label -->, -. label .->, == label ==>, -- label ---
  { re: /^--\s+([^->\n]+?)\s+-+>/, style: "solid", arrow: true },
  { re: /^-\.\s+([^.\n]+?)\s+\.+->/, style: "dashed", arrow: true },
  { re: /^==\s+([^=>\n]+?)\s+=+>/, style: "thick", arrow: true },
  { re: /^--\s+([^-\n]+?)\s+---/, style: "solid", arrow: false },
  // Plain arrows: -->, -.->, ==>, ---
  { re: /^(-{2,}>)/, style: "solid", arrow: true },
  { re: /^(-\.+->)/, style: "dashed", arrow: true },
  { re: /^(={2,}>)/, style: "thick", arrow: true },
  { re: /^(-{3,})/, style: "solid", arrow: false },
];

function splitFlowchartChain(line) {
  // Split a line into alternating [nodeRaw, edgeInfo, nodeRaw, ...] while respecting quotes/brackets.
  const parts = [];
  let i = 0;
  let buf = "";
  let depth = 0;
  let quote = null;

  const flushNode = () => {
    const s = buf.trim();
    if (s) parts.push({ kind: "node", raw: s });
    buf = "";
  };

  while (i < line.length) {
    const ch = line[i];
    if (quote) {
      buf += ch;
      if (ch === quote && line[i - 1] !== "\\") quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      i += 1;
      continue;
    }
    if (ch === "[" || ch === "(" || ch === "{") {
      depth += 1;
      buf += ch;
      i += 1;
      continue;
    }
    if (ch === "]" || ch === ")" || ch === "}") {
      depth = Math.max(0, depth - 1);
      buf += ch;
      i += 1;
      continue;
    }
    if (depth === 0 && (ch === "-" || ch === "=")) {
      const slice = line.slice(i);
      let matched = null;
      for (const pat of EDGE_PATTERNS) {
        const m = slice.match(pat.re);
        if (m) {
          matched = { len: m[0].length, style: pat.style, arrow: pat.arrow, label: m[2] ? stripQuotes(m[2]) : m[1] && pat.re.source.includes("\\s+") ? stripQuotes(m[1]) : "" };
          break;
        }
      }
      if (matched) {
        flushNode();
        parts.push({ kind: "edge", style: matched.style, arrow: matched.arrow, label: matched.label });
        i += matched.len;
        continue;
      }
    }
    buf += ch;
    i += 1;
  }
  flushNode();
  return parts;
}

function parseFlowchart(lines, direction) {
  const nodes = new Map();
  const edges = [];
  const subgraphs = [];
  const sgStack = [];

  let limitExceeded = null;

  const upsertNode = (parsed) => {
    if (!parsed || limitExceeded) return null;
    const prev = nodes.get(parsed.id);
    if (!prev) {
      if (nodes.size >= MAX_NODES) {
        limitExceeded = "node limit exceeded";
        return null;
      }
      nodes.set(parsed.id, {
        id: parsed.id,
        label: parsed.label,
        shape: parsed.shape,
      });
    } else if (parsed.explicit) {
      prev.label = parsed.label;
      prev.shape = parsed.shape;
    }
    if (sgStack.length > 0) {
      sgStack[sgStack.length - 1].nodeIds.add(parsed.id);
    }
    return parsed.id;
  };

  let dir = direction || "TD";

  for (const rawLine of lines) {
    const line = rawLine.trim().replace(/;$/, "");
    if (!line || line.startsWith("%%")) continue;
    if (/^(classDef|class|style|linkStyle|click)\b/i.test(line)) continue;

    const dirMatch = line.match(/^direction\s+(TD|TB|LR|RL|BT)\b/i);
    if (dirMatch) {
      dir = dirMatch[1].toUpperCase();
      continue;
    }

    const sgMatch = line.match(/^subgraph\s+(.+)$/i);
    if (sgMatch) {
      const rest = sgMatch[1].trim();
      const bracketTitle = rest.match(/^[A-Za-z0-9_.-]+\s*\[(.+)\]$/);
      const title = stripQuotes(bracketTitle ? bracketTitle[1] : rest);
      const sg = { title, nodeIds: new Set() };
      subgraphs.push(sg);
      sgStack.push(sg);
      continue;
    }
    if (/^end$/i.test(line)) {
      sgStack.pop();
      continue;
    }

    const parts = splitFlowchartChain(line);
    if (parts.length === 1 && parts[0].kind === "node") {
      upsertNode(parseNodeToken(parts[0].raw));
      if (limitExceeded) return { supported: false, kind: "flowchart", reason: limitExceeded };
      continue;
    }
    for (let p = 0; p + 2 < parts.length; p += 2) {
      const left = parts[p];
      const edge = parts[p + 1];
      const right = parts[p + 2];
      if (left.kind !== "node" || edge.kind !== "edge" || right.kind !== "node") continue;
      const fromSpecs = left.raw.split("&").map((s) => upsertNode(parseNodeToken(s))).filter(Boolean);
      if (limitExceeded) return { supported: false, kind: "flowchart", reason: limitExceeded };
      const toSpecs = right.raw.split("&").map((s) => upsertNode(parseNodeToken(s))).filter(Boolean);
      if (limitExceeded) return { supported: false, kind: "flowchart", reason: limitExceeded };
      if (edges.length + fromSpecs.length * toSpecs.length > MAX_EDGES) {
        return { supported: false, kind: "flowchart", reason: "edge limit exceeded" };
      }
      for (const from of fromSpecs) {
        for (const to of toSpecs) {
          edges.push({ from, to, label: edge.label || "", style: edge.style, arrow: edge.arrow });
        }
      }
    }
  }

  if (nodes.size === 0) {
    return { supported: false, kind: "flowchart", reason: "empty diagram" };
  }
  return {
    supported: true,
    kind: "flowchart",
    direction: dir === "TB" ? "TD" : dir,
    nodes: [...nodes.values()],
    edges,
    subgraphs: subgraphs.filter((sg) => sg.nodeIds.size > 0).map((sg) => ({ title: sg.title, nodeIds: [...sg.nodeIds] })),
  };
}

function parseStateDiagram(lines) {
  const nodes = new Map();
  const edges = [];
  let direction = "TD";

  let limitExceeded = null;

  const ensureState = (id, label = null, shape = "round") => {
    if (limitExceeded) return;
    const existing = nodes.get(id);
    if (!existing) {
      if (nodes.size >= MAX_NODES) {
        limitExceeded = "node limit exceeded";
        return;
      }
      nodes.set(id, { id, label: label ?? id, shape });
    } else if (label) {
      existing.label = label;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim().replace(/;$/, "");
    if (!line || line.startsWith("%%")) continue;
    const dirMatch = line.match(/^direction\s+(TD|TB|LR|RL|BT)\b/i);
    if (dirMatch) {
      direction = dirMatch[1].toUpperCase();
      continue;
    }
    const aliasMatch = line.match(/^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$/i);
    if (aliasMatch) {
      ensureState(aliasMatch[2], aliasMatch[1], "round");
      continue;
    }
    const transMatch = line.match(/^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$/);
    if (transMatch) {
      const fromId = transMatch[1] === "[*]" ? "__start__" : transMatch[1];
      const toId = transMatch[2] === "[*]" ? "__end__" : transMatch[2];
      const label = (transMatch[3] || "").trim();
      ensureState(fromId, fromId === "__start__" ? "" : null, fromId === "__start__" ? "start" : "round");
      ensureState(toId, toId === "__end__" ? "" : null, toId === "__end__" ? "end" : "round");
      if (limitExceeded) return { supported: false, kind: "state", reason: limitExceeded };
      if (edges.length >= MAX_EDGES) return { supported: false, kind: "state", reason: "edge limit exceeded" };
      edges.push({ from: fromId, to: toId, label, style: "solid", arrow: true });
      continue;
    }
    const descMatch = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/);
    if (descMatch) {
      ensureState(descMatch[1], descMatch[2].trim(), "round");
      if (limitExceeded) return { supported: false, kind: "state", reason: limitExceeded };
    }
  }

  if (nodes.size === 0) {
    return { supported: false, kind: "state", reason: "empty diagram" };
  }
  return {
    supported: true,
    kind: "state",
    direction: direction === "TB" ? "TD" : direction,
    nodes: [...nodes.values()],
    edges,
    subgraphs: [],
  };
}

function parseSequenceDiagram(lines) {
  const participants = new Map();
  const events = [];

  let limitExceeded = null;

  const ensureParticipant = (id, label = null, kind = "participant") => {
    if (limitExceeded) return;
    const cleanId = id.trim();
    if (!cleanId) return;
    if (!participants.has(cleanId)) {
      if (participants.size >= MAX_NODES) {
        limitExceeded = "participant limit exceeded";
        return;
      }
      participants.set(cleanId, { id: cleanId, label: label ? stripQuotes(label) : cleanId, kind });
    } else if (label) {
      participants.get(cleanId).label = stripQuotes(label);
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("%%")) continue;
    if (/^(autonumber|activate|deactivate|loop|alt|else|opt|par|and|end|rect|box)\b/i.test(line)) continue;

    const partMatch = line.match(/^(participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i);
    if (partMatch) {
      ensureParticipant(partMatch[2], partMatch[3] || partMatch[2], partMatch[1].toLowerCase());
      continue;
    }

    const noteMatch = line.match(/^Note\s+(right of|left of|over)\s+([^:]+):\s*(.+)$/i);
    if (noteMatch) {
      const targets = noteMatch[2].split(",").map((s) => s.trim()).filter(Boolean);
      for (const t of targets) ensureParticipant(t);
      if (limitExceeded) return { supported: false, kind: "sequence", reason: limitExceeded };
      if (events.length >= MAX_SEQUENCE_EVENTS) {
        return { supported: false, kind: "sequence", reason: "sequence event limit exceeded" };
      }
      events.push({
        type: "note",
        placement: noteMatch[1].toLowerCase(),
        targets,
        text: noteMatch[3].trim(),
      });
      continue;
    }

    const msgMatch = line.match(
      /^([A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*)\s*(-->>|->>|-->|->|--x|-x|--\)|-\))\s*[+-]?([A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*)\s*:\s*(.*)$/,
    );
    if (msgMatch) {
      const from = msgMatch[1];
      const op = msgMatch[2];
      const to = msgMatch[3];
      const text = msgMatch[4].trim();
      ensureParticipant(from);
      ensureParticipant(to);
      if (limitExceeded) return { supported: false, kind: "sequence", reason: limitExceeded };
      if (events.length >= MAX_SEQUENCE_EVENTS) {
        return { supported: false, kind: "sequence", reason: "sequence event limit exceeded" };
      }
      events.push({
        type: "message",
        from,
        to,
        dashed: op.startsWith("--"),
        arrow: op.includes(">") || op.includes(")"),
        text,
      });
    }
  }

  if (participants.size === 0 || events.length === 0) {
    return { supported: false, kind: "sequence", reason: "empty diagram" };
  }
  return {
    supported: true,
    kind: "sequence",
    participants: [...participants.values()],
    events,
  };
}

export function parseMermaid(source) {
  const text = String(source || "");
  if (text.length > MAX_SOURCE_BYTES) {
    return { supported: false, kind: "unknown", reason: "source exceeds size limit" };
  }
  const rawLines = text
    .replace(/\r\n/g, "\n")
    .split("\n");
  let firstIdx = 0;
  while (firstIdx < rawLines.length && (!rawLines[firstIdx].trim() || rawLines[firstIdx].trim().startsWith("%%"))) {
    firstIdx += 1;
  }
  if (firstIdx >= rawLines.length) {
    return { supported: false, kind: "unknown", reason: "empty source" };
  }

  const header = rawLines[firstIdx].trim();
  const rest = rawLines.slice(firstIdx + 1);

  const flowMatch = header.match(/^(?:flowchart|graph)(?:\s+(TD|TB|LR|RL|BT))?\s*;?$/i);
  if (flowMatch) {
    return parseFlowchart(rest, (flowMatch[1] || "TD").toUpperCase());
  }
  if (/^sequenceDiagram\s*;?$/i.test(header)) {
    return parseSequenceDiagram(rest);
  }
  if (/^stateDiagram(?:-v2)?\s*;?$/i.test(header)) {
    return parseStateDiagram(rest);
  }
  return { supported: false, kind: header.split(/\s+/)[0] || "unknown", reason: "unsupported diagram type" };
}

function svgEl(tag, attrs = {}, text = null) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) el.setAttribute(k, String(v));
  }
  if (text != null) el.textContent = String(text);
  return el;
}

function appendMultilineText(svgParent, x, y, lines, { lineHeight = 16, className = "mermaid-label" } = {}) {
  const text = svgEl("text", {
    x,
    y,
    "text-anchor": "middle",
    "dominant-baseline": "central",
    class: className,
  });
  if (lines.length === 1) {
    text.textContent = lines[0];
  } else {
    const startY = y - ((lines.length - 1) * lineHeight) / 2;
    lines.forEach((line, idx) => {
      const tspan = svgEl("tspan", { x, y: startY + idx * lineHeight }, line);
      text.append(tspan);
    });
  }
  svgParent.append(text);
  return text;
}

function layoutGraph(ast) {
  const nodeMap = new Map();
  const inDegree = new Map();
  const adj = new Map();

  for (const n of ast.nodes) {
    const lines = splitLabelLines(n.label);
    const maxLineW = maxOf(lines.map((l) => measureTextWidth(l, 7.6)), 24);
    let width;
    let height;
    if (n.shape === "start" || n.shape === "end") {
      width = 24;
      height = 24;
    } else if (n.shape === "diamond") {
      width = Math.max(96, maxLineW + 44);
      height = Math.max(54, lines.length * 16 + 34);
    } else if (n.shape === "circle") {
      const d = Math.max(56, maxLineW + 24, lines.length * 16 + 24);
      width = d;
      height = d;
    } else {
      width = Math.max(92, maxLineW + 28);
      height = Math.max(40, lines.length * 17 + 18);
    }
    nodeMap.set(n.id, { ...n, lines, width, height, layer: 0, x: 0, y: 0 });
    inDegree.set(n.id, 0);
    adj.set(n.id, []);
  }

  for (const e of ast.edges) {
    if (!nodeMap.has(e.from) || !nodeMap.has(e.to)) continue;
    if (e.from === e.to) continue;
    adj.get(e.from).push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) || 0) + 1);
  }

  // Topological rank assignment with cycle-safe visit cap and deduplicated queue.
  const queue = [];
  const inQueue = new Set();
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) {
      queue.push(id);
      inQueue.add(id);
    }
  }
  if (queue.length === 0 && ast.nodes.length > 0) {
    queue.push(ast.nodes[0].id);
    inQueue.add(ast.nodes[0].id);
  }

  const visited = new Set();
  let steps = 0;
  const maxSteps = Math.max(32, ast.nodes.length * ast.nodes.length * 2);

  while (queue.length > 0 && steps < maxSteps) {
    steps += 1;
    const cur = queue.shift();
    inQueue.delete(cur);
    visited.add(cur);
    const curLayer = nodeMap.get(cur).layer;
    for (const nxt of adj.get(cur) || []) {
      const nxtNode = nodeMap.get(nxt);
      if (nxtNode.layer < curLayer + 1 && curLayer + 1 < ast.nodes.length) {
        nxtNode.layer = curLayer + 1;
      }
      const nextDeg = (inDegree.get(nxt) || 1) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg <= 0 && !visited.has(nxt) && !inQueue.has(nxt)) {
        queue.push(nxt);
        inQueue.add(nxt);
      }
    }
  }

  const layers = new Map();
  for (const node of nodeMap.values()) {
    const arr = layers.get(node.layer) || [];
    arr.push(node);
    layers.set(node.layer, arr);
  }

  const sortedRanks = [...layers.keys()].sort((a, b) => a - b);
  const horizontal = ast.direction === "LR" || ast.direction === "RL";
  const reverse = ast.direction === "BT" || ast.direction === "RL";
  const pad = 28;
  const gapMain = horizontal ? 64 : 52;
  const gapCross = horizontal ? 28 : 34;

  const rankMetrics = sortedRanks.map((rank) => {
    const items = layers.get(rank);
    const mainSize = maxOf(items.map((n) => (horizontal ? n.width : n.height)), 40);
    const crossTotal =
      items.reduce((acc, n) => acc + (horizontal ? n.height : n.width), 0) +
      Math.max(0, items.length - 1) * gapCross;
    return { rank, items, mainSize, crossTotal };
  });

  const maxCross = Math.max(maxOf(rankMetrics.map((r) => r.crossTotal), 120), 120);
  const ordered = reverse ? [...rankMetrics].reverse() : rankMetrics;

  let mainCursor = pad;
  for (const rm of ordered) {
    let crossCursor = pad + (maxCross - rm.crossTotal) / 2;
    for (const node of rm.items) {
      if (horizontal) {
        node.x = mainCursor + rm.mainSize / 2;
        node.y = crossCursor + node.height / 2;
        crossCursor += node.height + gapCross;
      } else {
        node.x = crossCursor + node.width / 2;
        node.y = mainCursor + rm.mainSize / 2;
        crossCursor += node.width + gapCross;
      }
    }
    mainCursor += rm.mainSize + gapMain;
  }

  const totalMain = mainCursor - gapMain + pad;
  const totalCross = maxCross + pad * 2;
  const width = Math.ceil(horizontal ? totalMain : totalCross);
  const height = Math.ceil(horizontal ? totalCross : totalMain);

  return { nodeMap, width, height, horizontal };
}

function renderGraphSvg(ast) {
  const { nodeMap, width, height, horizontal } = layoutGraph(ast);
  const markerId = `pb-mmd-arrow-${++diagramCounter}`;

  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    width,
    height,
    class: "mermaid-svg",
    role: "img",
    "aria-label": `${ast.kind === "state" ? "State" : "Flowchart"} diagram`,
  });

  const defs = svgEl("defs");
  const marker = svgEl("marker", {
    id: markerId,
    viewBox: "0 0 10 10",
    refX: "8.5",
    refY: "5",
    markerWidth: "7",
    markerHeight: "7",
    orient: "auto-start-reverse",
  });
  marker.append(svgEl("path", { d: "M 1 1.5 L 9 5 L 1 8.5 z", class: "mermaid-arrow-head" }));
  defs.append(marker);
  svg.append(defs);

  // Subgraph container boxes
  for (const sg of ast.subgraphs || []) {
    const members = sg.nodeIds.map((id) => nodeMap.get(id)).filter(Boolean);
    if (members.length === 0) continue;
    const minX = minOf(members.map((n) => n.x - n.width / 2), 0) - 14;
    const maxX = maxOf(members.map((n) => n.x + n.width / 2), 0) + 14;
    const minY = minOf(members.map((n) => n.y - n.height / 2), 0) - 22;
    const maxY = maxOf(members.map((n) => n.y + n.height / 2), 0) + 14;
    const g = svgEl("g", { class: "mermaid-subgraph" });
    g.append(
      svgEl("rect", {
        x: minX,
        y: minY,
        width: maxX - minX,
        height: maxY - minY,
        rx: 8,
        class: "mermaid-subgraph-box",
      }),
      svgEl("text", { x: minX + 10, y: minY + 13, class: "mermaid-subgraph-title" }, sg.title),
    );
    svg.append(g);
  }

  // Edges
  const edgeLayer = svgEl("g", { class: "mermaid-edges" });
  for (const e of ast.edges) {
    const a = nodeMap.get(e.from);
    const b = nodeMap.get(e.to);
    if (!a || !b) continue;

    let d;
    let labelX;
    let labelY;

    if (e.from === e.to) {
      const rx = a.x + a.width / 2;
      const ry = a.y;
      d = `M ${rx} ${ry - 8} C ${rx + 36} ${ry - 26}, ${rx + 36} ${ry + 26}, ${rx} ${ry + 8}`;
      labelX = rx + 34;
      labelY = ry;
    } else if (horizontal) {
      const forward = b.x >= a.x;
      const x1 = forward ? a.x + a.width / 2 : a.x - a.width / 2;
      const y1 = a.y;
      const x2 = forward ? b.x - b.width / 2 : b.x + b.width / 2;
      const y2 = b.y;
      if (!forward) {
        const arcY = Math.min(y1, y2) - Math.max(a.height, b.height) / 2 - 22;
        d = `M ${a.x} ${a.y - a.height / 2} Q ${(a.x + b.x) / 2} ${arcY} ${b.x} ${b.y - b.height / 2}`;
        labelX = (a.x + b.x) / 2;
        labelY = arcY + 10;
      } else {
        const mx = (x1 + x2) / 2;
        d = `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
        labelX = mx;
        labelY = (y1 + y2) / 2;
      }
    } else {
      const forward = b.y >= a.y;
      const x1 = a.x;
      const y1 = forward ? a.y + a.height / 2 : a.y - a.height / 2;
      const x2 = b.x;
      const y2 = forward ? b.y - b.height / 2 : b.y + b.height / 2;
      if (!forward) {
        const arcX = Math.max(a.x + a.width / 2, b.x + b.width / 2) + 28;
        d = `M ${a.x + a.width / 2} ${a.y} Q ${arcX} ${(a.y + b.y) / 2} ${b.x + b.width / 2} ${b.y}`;
        labelX = arcX - 8;
        labelY = (a.y + b.y) / 2;
      } else {
        const my = (y1 + y2) / 2;
        d = `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`;
        labelX = (x1 + x2) / 2;
        labelY = my;
      }
    }

    const cls = `mermaid-edge mermaid-edge-${e.style}`;
    const pathAttrs = { d, class: cls, fill: "none" };
    if (e.arrow) pathAttrs["marker-end"] = `url(#${markerId})`;
    edgeLayer.append(svgEl("path", pathAttrs));

    if (e.label) {
      const lw = measureTextWidth(e.label, 6.8) + 12;
      const lh = 20;
      edgeLayer.append(
        svgEl("rect", {
          x: labelX - lw / 2,
          y: labelY - lh / 2,
          width: lw,
          height: lh,
          rx: 4,
          class: "mermaid-edge-label-bg",
        }),
        svgEl(
          "text",
          {
            x: labelX,
            y: labelY,
            "text-anchor": "middle",
            "dominant-baseline": "central",
            class: "mermaid-edge-label",
          },
          e.label,
        ),
      );
    }
  }
  svg.append(edgeLayer);

  // Nodes
  const nodeLayer = svgEl("g", { class: "mermaid-nodes" });
  for (const node of nodeMap.values()) {
    const g = svgEl("g", { class: `mermaid-node mermaid-node-${node.shape}` });
    const left = node.x - node.width / 2;
    const top = node.y - node.height / 2;

    if (node.shape === "start") {
      g.append(svgEl("circle", { cx: node.x, cy: node.y, r: 9, class: "mermaid-state-start" }));
    } else if (node.shape === "end") {
      g.append(
        svgEl("circle", { cx: node.x, cy: node.y, r: 11, class: "mermaid-state-end-outer" }),
        svgEl("circle", { cx: node.x, cy: node.y, r: 6.5, class: "mermaid-state-start" }),
      );
    } else if (node.shape === "diamond") {
      const pts = [
        `${node.x},${top}`,
        `${left + node.width},${node.y}`,
        `${node.x},${top + node.height}`,
        `${left},${node.y}`,
      ].join(" ");
      g.append(svgEl("polygon", { points: pts, class: "mermaid-node-box" }));
      appendMultilineText(g, node.x, node.y, node.lines);
    } else if (node.shape === "circle") {
      g.append(
        svgEl("ellipse", {
          cx: node.x,
          cy: node.y,
          rx: node.width / 2,
          ry: node.height / 2,
          class: "mermaid-node-box",
        }),
      );
      appendMultilineText(g, node.x, node.y, node.lines);
    } else {
      const rx = node.shape === "stadium" ? node.height / 2 : node.shape === "round" ? 10 : 5;
      g.append(
        svgEl("rect", {
          x: left,
          y: top,
          width: node.width,
          height: node.height,
          rx,
          class: "mermaid-node-box",
        }),
      );
      appendMultilineText(g, node.x, node.y, node.lines);
    }
    nodeLayer.append(g);
  }
  svg.append(nodeLayer);
  return svg;
}

function renderSequenceSvg(ast) {
  const markerId = `pb-mmd-seq-${++diagramCounter}`;
  const padX = 24;
  const padY = 20;
  const boxH = 36;
  const colGap = 36;
  const rowStep = 44;

  const cols = ast.participants.map((p) => {
    const w = Math.max(100, measureTextWidth(p.label, 7.6) + 28);
    return { ...p, width: w, cx: 0 };
  });

  let cursorX = padX;
  for (const col of cols) {
    col.cx = cursorX + col.width / 2;
    cursorX += col.width + colGap;
  }
  const colById = new Map(cols.map((c) => [c.id, c]));

  const width = Math.ceil(cursorX - colGap + padX);
  const topBoxY = padY;
  const firstEventY = topBoxY + boxH + 30;
  const lastEventY = firstEventY + Math.max(0, ast.events.length - 1) * rowStep;
  const bottomBoxY = lastEventY + 26;
  const height = Math.ceil(bottomBoxY + boxH + padY);

  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    width,
    height,
    class: "mermaid-svg mermaid-svg-sequence",
    role: "img",
    "aria-label": "Sequence diagram",
  });

  const defs = svgEl("defs");
  const marker = svgEl("marker", {
    id: markerId,
    viewBox: "0 0 10 10",
    refX: "8.5",
    refY: "5",
    markerWidth: "7",
    markerHeight: "7",
    orient: "auto-start-reverse",
  });
  marker.append(svgEl("path", { d: "M 1 1.5 L 9 5 L 1 8.5 z", class: "mermaid-arrow-head" }));
  defs.append(marker);
  svg.append(defs);

  // Lifelines
  for (const col of cols) {
    svg.append(
      svgEl("line", {
        x1: col.cx,
        y1: topBoxY + boxH,
        x2: col.cx,
        y2: bottomBoxY,
        class: "mermaid-lifeline",
      }),
    );
  }

  // Top & bottom participant boxes
  for (const y of [topBoxY, bottomBoxY]) {
    for (const col of cols) {
      svg.append(
        svgEl("rect", {
          x: col.cx - col.width / 2,
          y,
          width: col.width,
          height: boxH,
          rx: 6,
          class: "mermaid-node-box",
        }),
        svgEl(
          "text",
          {
            x: col.cx,
            y: y + boxH / 2,
            "text-anchor": "middle",
            "dominant-baseline": "central",
            class: "mermaid-label",
          },
          col.label,
        ),
      );
    }
  }

  // Messages and notes
  ast.events.forEach((ev, idx) => {
    const y = firstEventY + idx * rowStep;
    if (ev.type === "note") {
      const targetCols = ev.targets.map((t) => colById.get(t)).filter(Boolean);
      if (targetCols.length === 0) return;
      const minX = minOf(targetCols.map((c) => c.cx), 0);
      const maxX = maxOf(targetCols.map((c) => c.cx), 0);
      const noteW = Math.max(maxX - minX + 40, measureTextWidth(ev.text, 6.8) + 22);
      const cx = (minX + maxX) / 2;
      svg.append(
        svgEl("rect", {
          x: cx - noteW / 2,
          y: y - 13,
          width: noteW,
          height: 26,
          rx: 4,
          class: "mermaid-note-box",
        }),
        svgEl(
          "text",
          {
            x: cx,
            y,
            "text-anchor": "middle",
            "dominant-baseline": "central",
            class: "mermaid-edge-label",
          },
          ev.text,
        ),
      );
      return;
    }

    const fromCol = colById.get(ev.from);
    const toCol = colById.get(ev.to);
    if (!fromCol || !toCol) return;

    const cls = ev.dashed ? "mermaid-edge mermaid-edge-dashed" : "mermaid-edge mermaid-edge-solid";
    if (fromCol.id === toCol.id) {
      const d = `M ${fromCol.cx} ${y - 8} C ${fromCol.cx + 42} ${y - 8}, ${fromCol.cx + 42} ${y + 12}, ${fromCol.cx + 4} ${y + 12}`;
      svg.append(svgEl("path", { d, fill: "none", class: cls, ...(ev.arrow ? { "marker-end": `url(#${markerId})` } : {}) }));
      svg.append(
        svgEl("text", { x: fromCol.cx + 46, y: y + 2, "dominant-baseline": "central", class: "mermaid-edge-label" }, ev.text),
      );
    } else {
      const dir = toCol.cx > fromCol.cx ? 1 : -1;
      const x1 = fromCol.cx;
      const x2 = toCol.cx - dir * 4;
      svg.append(
        svgEl("line", {
          x1,
          y1: y,
          x2,
          y2: y,
          class: cls,
          ...(ev.arrow ? { "marker-end": `url(#${markerId})` } : {}),
        }),
      );
      if (ev.text) {
        svg.append(
          svgEl(
            "text",
            {
              x: (x1 + x2) / 2,
              y: y - 9,
              "text-anchor": "middle",
              class: "mermaid-edge-label",
            },
            ev.text,
          ),
        );
      }
    }
  });

  return svg;
}

/**
 * Render supported Mermaid diagrams into a safe SVGElement using createElementNS + textContent.
 * Returns null when the diagram type is unsupported or invalid.
 */
export function renderMermaidSvg(source) {
  const ast = parseMermaid(source);
  if (!ast.supported) return null;
  if (ast.kind === "sequence") return renderSequenceSvg(ast);
  return renderGraphSvg(ast);
}
