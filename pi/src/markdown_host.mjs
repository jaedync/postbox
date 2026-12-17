/**
 * Markdown through Pi's own component, the way the transcript draws assistant
 * text: tables, lists, code blocks and headings in the theme's md colors.
 *
 * The Pi entry (pi_extension.mjs) builds the host from Pi's Markdown class and
 * markdown theme. Node tests and other hosts have no host and use the plain
 * renderer in render_text.mjs.
 *
 * Peer text is untrusted. Pi's parser has inputs that cost quadratic time
 * (many emphasis runs in one paragraph) or overflow the stack (deep nesting).
 * Text goes to Pi's component only when `piMarkdownSafe` accepts it, and one
 * layout spends at most a budget of characters there; the rest uses the plain
 * renderer. Links show their address: a peer cannot hide a URL behind a label.
 */
import { markdownLines, reportRenderProblem, sanitizeText } from "./render_text.mjs";

/** Longest text that goes to Pi's component. */
export const PI_MARKDOWN_MAX_CHARS = 8_000;
/** Emphasis runs, code ticks and link or image openers in one paragraph. */
export const PI_MARKDOWN_MAX_MARKERS = 50;
/** Longest quote, list or indent prefix of one line. */
export const PI_MARKDOWN_MAX_PREFIX = 64;
/** Deepest blockquote nesting sent to Pi's component (pi-tui wraps quotes exponentially when width clamps to 1). */
export const PI_MARKDOWN_MAX_QUOTES = 8;
/** Minimum render width for Pi's component; narrower widths use the plain renderer so gutters never overflow. */
export const PI_MARKDOWN_MIN_WIDTH = 4;
/** Characters that one layout (a thread view, one block) sends to Pi's component. */
export const PI_MARKDOWN_LAYOUT_BUDGET = 32_000;

const MARKER = /[*_~]+|!?\[|\]\(|`+/g;
const PREFIX = /^[\s>*+\-\d.)]*/;

/** Deepest leading blockquote marker count across lines. */
function maxQuoteDepth(text) {
  let max = 0;
  for (const line of text.split("\n")) {
    const prefix = PREFIX.exec(line)[0];
    let quotes = 0;
    for (let i = 0; i < prefix.length; i += 1) {
      if (prefix[i] === ">") quotes += 1;
    }
    if (quotes > max) max = quotes;
  }
  return max;
}

/**
 * True when Pi's component lays this text out in bounded time: short enough,
 * few inline markers in each paragraph, and no deep nesting.
 * @param {string} text
 */
export function piMarkdownSafe(text) {
  if (typeof text !== "string" || text.length > PI_MARKDOWN_MAX_CHARS) return false;
  for (const para of text.split(/\n[ \t]*\n/)) {
    let markers = 0;
    for (const _ of para.matchAll(MARKER)) if (++markers > PI_MARKDOWN_MAX_MARKERS) return false;
  }
  if (maxQuoteDepth(text) > PI_MARKDOWN_MAX_QUOTES) return false;
  return text.split("\n").every((line) => PREFIX.exec(line)[0].length <= PI_MARKDOWN_MAX_PREFIX);
}

const same = (text) => text;
/** No colors and no styles: NO_COLOR keeps the layout (tables, bullets, quote bars) only. */
const PLAIN_THEME = Object.freeze({
  heading: same, link: same, linkUrl: same, code: same, codeBlock: same, codeBlockBorder: same, quote: same,
  quoteBorder: same, hr: same, listBullet: same, bold: same, italic: same, strikethrough: same, underline: same,
});
const SGR = /\x1b\[[0-9;:]*m/g;
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/**
 * A Markdown host from Pi's exports.
 * @param {{ Markdown: new (text: string, px: number, py: number, theme: object, style?: object) => { render(width: number): string[] },
 *   getMarkdownTheme: () => object, getCapabilities?: () => { hyperlinks?: boolean }, setCapabilities?: (caps: object) => void }} pi
 */
export function createPiMarkdown(pi) {
  if (typeof pi?.Markdown !== "function" || typeof pi?.getMarkdownTheme !== "function") {
    throw new Error("Pi's Markdown component and getMarkdownTheme are needed");
  }
  // With terminal hyperlinks on, Pi prints only a link's label. For peer text the address must show, so links render as "label (url)".
  const withAddresses = (fn) => {
    const caps = typeof pi.getCapabilities === "function" ? pi.getCapabilities() : null;
    if (!caps?.hyperlinks || typeof pi.setCapabilities !== "function") return fn();
    pi.setCapabilities({ ...caps, hyperlinks: false });
    try {
      return fn();
    } finally {
      pi.setCapabilities(caps);
    }
  };
  return Object.freeze({
    kind: "pi",
    /**
     * @param {string} text
     * @param {number} width
     * @param {{ noColor?: boolean, color?: (text: string) => string }} [opts]
     */
    lines(text, width, opts = {}) {
      const theme = opts.noColor ? PLAIN_THEME : pi.getMarkdownTheme();
      const style = !opts.noColor && typeof opts.color === "function" ? { color: opts.color } : undefined;
      const out = withAddresses(() => new pi.Markdown(text, 0, 0, theme, style).render(Math.max(1, Math.floor(width))));
      return opts.noColor ? out.map((line) => line.replace(OSC, "").replace(SGR, "")) : [...out];
    },
  });
}

/** Characters left for Pi's component in one layout. */
export function createMarkdownBudget(chars = PI_MARKDOWN_LAYOUT_BUDGET) {
  return { left: chars };
}

const blank = (line) => line.replace(SGR, "").trim() === "";

/**
 * Rows for Markdown text. With a Pi host and text it can lay out safely, each
 * row is `{ raw }`: one line from Pi's component, already painted and no wider
 * than `width` by Pi's measure. Otherwise rows of segments from the plain
 * renderer. A failure of Pi's component is reported once and falls back.
 * @param {string} input
 * @param {number} width
 * @param {{ host?: { kind: string, lines: Function } | null, paint?: { noColor: boolean, fg: Function }, color?: string, budget?: { left: number } }} [opts]
 * @returns {Array<Array<{ text: string, color?: string }> | { raw: string }>}
 */
export function markdownRows(input, width, opts = {}) {
  const { host, paint, color, budget } = opts;
  // Callers sanitize already; this keeps escape sequences out of Pi's component whatever the caller does.
  const text = sanitizeText(input);
  const quoteDepth = maxQuoteDepth(text);
  if (host?.kind === "pi" && width >= PI_MARKDOWN_MIN_WIDTH && 2 * quoteDepth < width - 2 && piMarkdownSafe(text) && (!budget || budget.left >= text.length)) {
    try {
      const lines = host.lines(text, width, { noColor: paint?.noColor === true, color: color && paint ? (t) => paint.fg(color, t) : undefined });
      if (budget) budget.left -= text.length;
      while (lines.length && blank(lines[lines.length - 1])) lines.pop();
      while (lines.length && blank(lines[0])) lines.shift();
      return lines.map((raw) => ({ raw }));
    } catch (err) {
      reportRenderProblem("Pi's Markdown component", err);
    }
  }
  return markdownLines(text, width, { color });
}

/** True for a row from Pi's component. */
export function isRawRow(row) {
  return Boolean(row) && !Array.isArray(row) && typeof row.raw === "string";
}

/** Plain text of either row kind, with ANSI escape sequences removed. */
export function rowPlainText(row) {
  if (isRawRow(row)) return row.raw.replace(OSC, "").replace(SGR, "");
  return Array.isArray(row) ? row.map((seg) => (typeof seg?.text === "string" ? seg.text : "")).join("") : "";
}

/** True for an empty row of either kind: a paragraph break. */
export function isBlankRow(row) {
  if (isRawRow(row)) return blank(row.raw);
  return Array.isArray(row) && row.every((seg) => typeof seg?.text === "string" && seg.text.trim() === "");
}
