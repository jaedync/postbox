import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createPaint, visibleWidth } from "../../src/render_text.mjs";

const GOLDEN_DIR = path.resolve(import.meta.dirname, "../golden");

// A stand-in for Pi's theme with the quiet palette: 24-bit foreground per key, bold as SGR 1.
const PALETTE = {
  text: [207, 205, 198], customMessageText: [207, 205, 198], toolOutput: [168, 166, 159], muted: [138, 136, 130],
  dim: [95, 93, 88], border: [58, 57, 54], accent: [143, 180, 200], toolTitle: [143, 180, 200],
  customMessageLabel: [178, 148, 176], success: [143, 174, 122], error: [201, 122, 114], warning: [236, 182, 78],
  mdHeading: [216, 200, 154], mdLink: [143, 180, 200], mdLinkUrl: [95, 93, 88], mdCode: [199, 178, 138],
  mdCodeBlock: [207, 205, 198], mdQuote: [138, 136, 130], mdQuoteBorder: [58, 57, 54], mdHr: [58, 57, 54],
  mdListBullet: [111, 138, 153], mdCodeBlockBorder: [58, 57, 54], selectedBg: [52, 52, 59],
};

export const quietTheme = {
  fg(key, text) {
    const rgb = PALETTE[key];
    if (!rgb) throw new Error(`unknown theme color ${key}`);
    return `\x1b[38;2;${rgb.join(";")}m${text}\x1b[39m`;
  },
  bg(key, text) {
    const rgb = PALETTE[key] ?? [40, 40, 44];
    return `\x1b[48;2;${rgb.join(";")}m${text}\x1b[49m`;
  },
  bold(text) {
    return `\x1b[1m${text}\x1b[22m`;
  },
};

export const colorPaint = createPaint(quietTheme, { noColor: false });
export const plainPaint = createPaint(quietTheme, { noColor: true });

/**
 * Compare lines with a golden file. UPDATE_GOLDEN=1 writes the file.
 * Every line must fit the width.
 */
export function assertGolden(name, lines, width) {
  for (const [i, line] of lines.entries()) {
    assert.ok(visibleWidth(line) <= width, `${name}: line ${i} is ${visibleWidth(line)} columns, wider than ${width}`);
  }
  const file = path.join(GOLDEN_DIR, name);
  const text = lines.join("\n") + "\n";
  if (process.env.UPDATE_GOLDEN === "1" || !fs.existsSync(file)) {
    if (process.env.UPDATE_GOLDEN !== "1" && process.env.CI === "true") assert.fail(`missing golden file ${name}`);
    fs.mkdirSync(GOLDEN_DIR, { recursive: true });
    fs.writeFileSync(file, text);
    return;
  }
  assert.equal(text, fs.readFileSync(file, "utf8"), `golden mismatch: ${name} (UPDATE_GOLDEN=1 to accept)`);
}

/** Golden files at 80 and 120 columns in color, and 80 and 120 with NO_COLOR. */
export function assertGoldenSet(name, render) {
  for (const width of [80, 120]) {
    assertGolden(`${name}.w${width}.ans`, render(width, colorPaint), width);
    assertGolden(`${name}.w${width}.nocolor.txt`, render(width, plainPaint), width);
  }
}
