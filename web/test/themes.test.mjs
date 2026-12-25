import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

import {
  BUILTIN_THEMES,
  BUILTIN_THEME_BY_ID,
  BUILTIN_THEME_LICENSES,
  CUSTOM_THEME_STORAGE_KEY,
  MAX_THEME_BYTES,
  THEME_MODES,
  ThemeValidationError,
  applyThemeTokens,
  compileTerminalTheme,
  contrastRatio,
  detectAppearance,
  ensureContrast,
  loadCustomTheme,
  mixHex,
  parseHex,
  parseItermColorsXml,
  parseTerminalThemeText,
  relativeLuminance,
  resolveActiveTheme,
  rgbToHex,
  saveCustomTheme,
} from "../src/themes.js";

const REQUIRED_CSS_VARS = [
  "--signal",
  "--signal-ink",
  "--bg",
  "--bg-subtle",
  "--bg-hover",
  "--bg-active",
  "--fg",
  "--fg-2",
  "--fg-3",
  "--line",
  "--line-strong",
  "--accent",
  "--accent-ink",
  "--accent-fill",
  "--accent-on-fill",
  "--accent-tint",
  "--agent-tint",
  "--agent-fg",
  "--ok-bg",
  "--ok-fg",
  "--err-bg",
  "--err-fg",
  "--add-bg",
  "--del-bg",
  "--mark-bg",
  "--mark-fg",
  "--code-bg",
  "--code-border",
  "--code-fg",
];

const EXPECTED_BUILTIN_IDS = [
  "airmail-light", "airmail-dark",
  "letterpress-light", "letterpress-dark", "carbon-light", "carbon-dark", "cassis-light", "cassis-dark",
  "postmark-light", "postmark-dark", "harbor-light", "harbor-dark", "honey-light", "honey-dark",
  "ink-light",
  "ink-dark",
  "warm-paper-light",
  "warm-paper-dark",
  "catppuccin-latte",
  "catppuccin-mocha",
  "tokyo-night-day",
  "tokyo-night",
  "rose-pine-dawn",
  "rose-pine",
  "gruvbox-light",
  "gruvbox-dark",
  "kanagawa-lotus",
  "kanagawa-wave",
  "nord",
  "solarized-light",
  "solarized-dark",
];

test("pure color math utilities compute accurate sRGB luminance, mixing, and WCAG contrast", () => {
  assert.deepEqual(parseHex("#faf8f5"), { r: 250, g: 248, b: 245 });
  assert.deepEqual(parseHex("#abc"), { r: 170, g: 187, b: 204 });
  assert.equal(rgbToHex(250, 248, 245), "#faf8f5");
  assert.equal(rgbToHex({ r: 28, g: 25, b: 23 }), "#1c1917");
  assert.equal(mixHex("#000000", "#ffffff", 0.5), "#808080");
  assert.equal(mixHex("#102030", "#304050", 0), "#102030");
  assert.equal(mixHex("#102030", "#304050", 1), "#304050");

  assert.equal(relativeLuminance("#000000"), 0);
  assert.equal(relativeLuminance("#ffffff"), 1);
  assert.equal(Math.round(contrastRatio("#000000", "#ffffff") * 100) / 100, 21);
  assert.equal(contrastRatio("#1c1917", "#1c1917"), 1);

  assert.equal(detectAppearance("#faf8f5"), "light");
  assert.equal(detectAppearance("#141312"), "dark");
  assert.equal(detectAppearance("#2e3440"), "dark");
  assert.equal(detectAppearance("#e1e2e7"), "light");

  // ensureContrast leaves compliant colors untouched and nudges failing colors minimally
  assert.equal(ensureContrast("#1c1917", "#faf8f5", 7.0), "#1c1917");
  const nudgedLight = ensureContrast("#999999", "#ffffff", 4.5);
  assert.ok(contrastRatio(nudgedLight, "#ffffff") >= 4.5);
  assert.ok(contrastRatio(nudgedLight, "#ffffff") < 5.2, "nudge should be minimal");

  const nudgedDark = ensureContrast("#445566", "#141312", 7.0);
  assert.ok(contrastRatio(nudgedDark, "#141312") >= 7.0);
});

test('the default and two alternate families keep their own ink and surfaces in both modes', () => {
  for (const mode of ['light', 'dark']) {
    assert.equal(resolveActiveTheme({mode}).presetId, 'airmail-' + mode);
    const cards = ['airmail','carbon','cassis'].map(presetId => resolveActiveTheme({mode,presetId}).compiled);
    assert.equal(new Set(cards.map(card=>card['--accent-fill'])).size,3);
    for(const card of cards) {
      for(const surface of ['--rail','--stock','--accent-tint','--field']) {
        assert.ok(contrastRatio(card['--fg'],card[surface]) >= 7, card.id + surface);
        assert.ok(contrastRatio(card['--fg-2'],card[surface]) >= 4.5, card.id + surface);
      }
      assert.ok(contrastRatio(card['--keyline'],card['--field']) >= 3, card.id);
      assert.ok(contrastRatio(card['--keyline'],card['--bg']) >= 3, card.id);
      assert.ok(contrastRatio(card['--signal'],card['--stock']) >= 3, card.id);
    }
  }
});

test("Postmark separates the warm primary action from selected text in both modes", () => {
  for (const mode of ["light", "dark"]) {
    const { compiled: tokens, presetId } = resolveActiveTheme({ mode, presetId:'postmark' });
    assert.equal(presetId, "postmark-" + mode);
    assert.ok(contrastRatio(tokens["--accent-on-fill"], tokens["--accent-fill"]) >= 7);
    assert.notEqual(tokens["--accent-ink"], tokens["--accent-fill"]);
    assert.ok(contrastRatio(tokens["--fg-2"], tokens["--accent-tint"]) >= 4.5);
  }
  // Regression for Postmark dark navy sidebar and static Airmail fallback in styles.css.
  const css = fs.readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  const rootSigInk = css.match(/:root\s*\{[\s\S]*?--signal-ink:\s*(#[0-9a-f]{6})/i)?.[1];
  assert.ok(rootSigInk, "styles.css :root must define --signal-ink");
  const airmailRailPress = mixHex("#dee3ea", "#141f30", 0.11);
  assert.ok(contrastRatio(rootSigInk, airmailRailPress) >= 4.5, `static --signal-ink ${rootSigInk} on rail press`);
  const postmarkRule = css.match(/:root\[data-theme-id\^="postmark-"\] :is\(\.sidebar, \.mobile-tab-bar\)\s*\{([^}]*)\}/)?.[1];
  assert.ok(postmarkRule, "styles.css must define Postmark sidebar override");
  const postmarkSigInk = postmarkRule.match(/--signal-ink:\s*(#[0-9a-f]{6})/i)?.[1];
  assert.ok(postmarkSigInk, "Postmark sidebar override must define --signal-ink");
  const postmarkPress = mixHex("#222440", "#fffdf8", 0.11);
  assert.ok(contrastRatio(postmarkSigInk, "#222440") >= 4.5, "Postmark sidebar --signal-ink on navy rail");
  assert.ok(contrastRatio(postmarkSigInk, postmarkPress) >= 4.5, "Postmark sidebar --signal-ink on active press");
});

test("all curated built-in terminal themes exist, have valid 16-color palettes, and pass strict WCAG contrast", () => {
  assert.equal(BUILTIN_THEMES.length, EXPECTED_BUILTIN_IDS.length);
  for (const id of EXPECTED_BUILTIN_IDS) {
    assert.ok(BUILTIN_THEME_BY_ID[id], `missing built-in theme ${id}`);
  }

  // Verify Warm Paper signature defaults are preserved
  const wpLight = compileTerminalTheme(BUILTIN_THEME_BY_ID["warm-paper-light"]);
  assert.equal(wpLight["--bg"], "#faf8f5");
  assert.equal(wpLight["--fg"], "#1c1917");
  assert.equal(wpLight["--accent"], "#a6461f");
  assert.equal(wpLight["--accent-fill"], "#a6461f");
  assert.equal(wpLight["--accent-on-fill"], "#faf8f5");

  const wpDark = compileTerminalTheme(BUILTIN_THEME_BY_ID["warm-paper-dark"]);
  assert.equal(wpDark["--bg"], "#141312");
  assert.equal(wpDark["--fg"], "#ece9e2");
  assert.equal(wpDark["--accent"], "#e08256");
  assert.equal(wpDark["--accent-fill"], "#e08256");
  assert.equal(wpDark["--accent-on-fill"], "#141312");

  for (const scheme of BUILTIN_THEMES) {
    assert.equal(scheme.ansi.length, 16, `${scheme.id} must have 16 ANSI colors`);
    assert.ok(scheme.appearance === "light" || scheme.appearance === "dark");

    const c = compileTerminalTheme(scheme);
    assert.equal(Object.isFrozen(c), true, `${scheme.id} compiled object must be frozen`);
    assert.equal(c.colorScheme, scheme.appearance);

    for (const cssVar of REQUIRED_CSS_VARS) {
      assert.match(c[cssVar], /^#[0-9a-f]{6}$/, `${scheme.id} ${cssVar} must be normalized hex`);
    }

    assert.ok(contrastRatio(c['--signal'], c['--bg']) >= 4.5, scheme.id + ' mobile count');
    const railPress = mixHex(c["--rail"], c["--fg"], 0.11);
    assert.ok(contrastRatio(c["--signal-ink"], c["--rail"]) >= 4.5, `${scheme.id} --signal-ink/--rail`);
    assert.ok(contrastRatio(c["--signal-ink"], railPress) >= 4.5, `${scheme.id} --signal-ink/rail-press`);
    assert.ok(contrastRatio(c["--signal-ink"], c["--stock"]) >= 4.5, `${scheme.id} --signal-ink/--stock`);
    assert.ok(contrastRatio(c["--signal-ink"], c["--bg"]) >= 4.5, `${scheme.id} --signal-ink/--bg`);
    assert.ok(contrastRatio(c["--fg"], c["--bg"]) >= 7.0, `${scheme.id} --fg/--bg`);
    const rail = c["--rail"];
    assert.ok(contrastRatio(c["--fg"], rail) >= 4.5, `${scheme.id} sidebar title contrast`);
    assert.ok(contrastRatio(c["--fg-2"], rail) >= 4.5, `${scheme.id} sidebar label contrast`);
    assert.ok(contrastRatio(c["--fg-2"], c["--bg"]) >= 4.5, `${scheme.id} --fg-2/--bg`);
    assert.ok(contrastRatio(c["--fg-2"], c["--bg-subtle"]) >= 4.5, `${scheme.id} --fg-2/--bg-subtle`);
    assert.ok(contrastRatio(c["--fg-3"], c["--bg"]) >= 4.5, `${scheme.id} --fg-3/--bg`);
    assert.ok(contrastRatio(c["--fg-3"], c["--bg-subtle"]) >= 4.5, `${scheme.id} --fg-3/--bg-subtle`);
    assert.ok(contrastRatio(c["--accent-ink"], c["--bg"]) >= 4.5, `${scheme.id} --accent-ink/--bg`);
    assert.ok(contrastRatio(c["--accent-ink"], c["--bg-active"]) >= 4.5, `${scheme.id} selected Mail title`);
    assert.ok(contrastRatio(c["--accent-ink"], c["--accent-tint"]) >= 4.5, `${scheme.id} --accent-ink/--accent-tint`);
    assert.ok(
      contrastRatio(c["--accent-on-fill"], c["--accent-fill"]) >= 4.5,
      `${scheme.id} --accent-on-fill/--accent-fill`,
    );
    assert.ok(contrastRatio(c["--agent-fg"], c["--agent-tint"]) >= 4.5, `${scheme.id} --agent-fg/--agent-tint`);
    assert.ok(contrastRatio(c["--agent-fg"], c["--bg"]) >= 4.5, `${scheme.id} --agent-fg/--bg`);
    assert.ok(contrastRatio(c["--ok-fg"], c["--ok-bg"]) >= 4.5, `${scheme.id} --ok-fg/--ok-bg`);
    assert.ok(contrastRatio(c["--ok-fg"], c["--bg"]) >= 4.5, `${scheme.id} --ok-fg/--bg`);
    assert.ok(contrastRatio(c["--err-fg"], c["--err-bg"]) >= 4.5, `${scheme.id} --err-fg/--err-bg`);
    assert.ok(contrastRatio(c["--err-fg"], c["--bg"]) >= 4.5, `${scheme.id} --err-fg/--bg`);
    assert.ok(contrastRatio(c["--mark-fg"], c["--mark-bg"]) >= 4.5, `${scheme.id} --mark-fg/--mark-bg`);
    assert.ok(contrastRatio(c["--code-fg"], c["--code-bg"]) >= 7.0, `${scheme.id} --code-fg/--code-bg`);
  }
});

// CIE lightness, because it follows what the eye can tell apart in a dark theme too.
function lightness(hex) {
  const y = relativeLuminance(hex);
  return y <= 216 / 24389 ? y * (24389 / 27) : 116 * Math.cbrt(y) - 16;
}

test("every theme gives the desk, the tray and the sheet their own surface, and text stays legible on each", () => {
  for (const scheme of BUILTIN_THEMES) {
    const c = compileTerminalTheme(scheme);
    const zones = ["--rail", "--stock", "--bg"].map((key) => lightness(c[key]));
    const step = scheme.appearance === "dark" ? 1.6 : 3;
    assert.ok(zones[1] - zones[0] >= step, `${scheme.id} tray over desk: ${(zones[1] - zones[0]).toFixed(2)}`);
    assert.ok(zones[2] - zones[1] >= step, `${scheme.id} sheet over tray: ${(zones[2] - zones[1]).toFixed(2)}`);
    assert.ok(lightness(c["--raised"]) >= zones[2], `${scheme.id} raised surface`);
    for (const zone of ["--rail", "--stock", "--bg", "--raised"]) {
      for (const ink of ["--fg", "--fg-2", "--fg-3"]) assert.ok(contrastRatio(c[ink], c[zone]) >= 4.5, `${scheme.id} ${ink} on ${zone}: ${contrastRatio(c[ink], c[zone]).toFixed(2)}`);
    }
  }
});

test("compileTerminalTheme auto-nudges low-contrast imported schemes to satisfy WCAG AA/AAA", () => {
  const lowContrast = {
    id: "custom-faint",
    name: "Faint Custom",
    appearance: "dark",
    background: "#1c1f26",
    foreground: "#4b5263",
    cursor: "#778899",
    selectionBackground: "#2c313c",
    ansi: [
      "#1c1f26", "#664444", "#446644", "#666644", "#445566", "#664466", "#446666", "#666666",
      "#333333", "#775555", "#557755", "#777755", "#556677", "#775577", "#557777", "#888888",
    ],
  };

  const c = compileTerminalTheme(lowContrast);
  assert.ok(contrastRatio(c["--fg"], c["--bg"]) >= 7.0);
  assert.ok(contrastRatio(c["--fg-2"], c["--bg"]) >= 4.5);
  assert.ok(contrastRatio(c["--fg-3"], c["--bg"]) >= 4.5);
  assert.ok(contrastRatio(c["--accent-ink"], c["--bg"]) >= 4.5);
  assert.ok(contrastRatio(c["--accent-on-fill"], c["--accent-fill"]) >= 4.5);
  assert.ok(contrastRatio(c["--ok-fg"], c["--ok-bg"]) >= 4.5);
  assert.ok(contrastRatio(c["--err-fg"], c["--err-bg"]) >= 4.5);
});

test("parseItermColorsXml parses real macOS plist XML with out-of-order keys, integer/real, clamping, and missing optionals", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- exported from iTerm2 -->
<plist version="1.0">
<dict>
  <key>Ansi 0 Color</key>
  <dict>
    <key>Color Space</key>
    <string>sRGB</string>
    <key>Green Component</key>
    <real>0.2</real>
    <key>Red Component</key>
    <real>-0.05</real>
    <key>Blue Component</key>
    <real>1.05</real>
  </dict>
  <key>Ansi 4 Color</key>
  <dict>
    <key>Red Component</key>
    <real>0.2</real>
    <key>Green Component</key>
    <real>0.4</real>
    <key>Blue Component</key>
    <real>0.8</real>
  </dict>
  <key>Background Color</key>
  <dict>
    <key>Blue Component</key>
    <real>0.1490196078</real>
    <key>Green Component</key>
    <real>0.1058823529</real>
    <key>Red Component</key>
    <real>0.1019607843</real>
  </dict>
  <key>Foreground Color</key>
  <dict>
    <key>Red Component</key>
    <integer>1</integer>
    <key>Green Component</key>
    <real>0.9803921569</real>
    <key>Blue Component</key>
    <real>0.9411764706</real>
  </dict>
  <key>Bold Color</key>
  <dict>
    <key>Red Component</key>
    <integer>1</integer>
    <key>Green Component</key>
    <integer>1</integer>
    <key>Blue Component</key>
    <integer>1</integer>
  </dict>
</dict>
</plist>`;

  const scheme = parseItermColorsXml(xml, "Tokyo Export");
  assert.equal(scheme.id, "custom-tokyo-export");
  assert.equal(scheme.name, "Tokyo Export");
  assert.equal(scheme.appearance, "dark");
  assert.equal(scheme.background, "#1a1b26");
  assert.equal(scheme.foreground, "#fffaf0");
  // Missing Cursor Color falls back cleanly to foreground
  assert.equal(scheme.cursor, "#fffaf0");
  // Clamping: -0.05 -> 00, 0.2 -> 33, 1.05 -> ff
  assert.equal(scheme.ansi[0], "#0033ff");
  assert.equal(scheme.ansi[4], "#3366cc");
  assert.equal(scheme.ansi.length, 16);

  // Auto-detection via parseTerminalThemeText
  const autoDetected = parseTerminalThemeText(`\uFEFF  ${xml}`, "Auto XML");
  assert.equal(autoDetected.background, "#1a1b26");
  assert.equal(autoDetected.name, "Auto XML");

  const compiled = compileTerminalTheme(scheme);
  assert.ok(contrastRatio(compiled["--fg"], compiled["--bg"]) >= 7.0);
});

test("parseTerminalThemeText parses Ghostty/Rex palette syntax and Kitty colorN syntax", () => {
  const ghostty = `
# Ghostty theme file
name = "Harbor Light"
background = #f7f4ec # warm bg
foreground = #1f2428
cursor-color = #c2552d
selection-background = #dfd8c8
palette = 0=#1f2428
palette = 1=#b8322a
palette = 2=#276738
palette = 4=#25589e
palette = 6=#216b68
palette = 12=#3874c4
font-family = JetBrains Mono
`;

  const g = parseTerminalThemeText(ghostty, "Fallback");
  assert.equal(g.name, "Harbor Light");
  assert.equal(g.id, "custom-harbor-light");
  assert.equal(g.appearance, "light");
  assert.equal(g.background, "#f7f4ec");
  assert.equal(g.foreground, "#1f2428");
  assert.equal(g.cursor, "#c2552d");
  assert.equal(g.selectionBackground, "#dfd8c8");
  assert.equal(g.ansi[0], "#1f2428");
  assert.equal(g.ansi[1], "#b8322a");
  assert.equal(g.ansi[12], "#3874c4");

  const kitty = `
# Kitty config
background #161821
foreground #d2d4de
cursor #84a0c6
selection_background #272c42
color0 #161821
color1 #e27878
color2 #b4be82
color4 #84a0c6
color6 #89b8c2
color15 #d2d4de
`;

  const k = parseTerminalThemeText(kitty, "Iceberg Dark");
  assert.equal(k.name, "Iceberg Dark");
  assert.equal(k.appearance, "dark");
  assert.equal(k.background, "#161821");
  assert.equal(k.foreground, "#d2d4de");
  assert.equal(k.cursor, "#84a0c6");
  assert.equal(k.selectionBackground, "#272c42");
  assert.equal(k.ansi[1], "#e27878");
  assert.equal(k.ansi[6], "#89b8c2");
  assert.equal(k.ansi[15], "#d2d4de");

  const compiled = compileTerminalTheme(k);
  assert.ok(contrastRatio(compiled["--fg"], compiled["--bg"]) >= 7.0);
  assert.ok(contrastRatio(compiled["--accent-ink"], compiled["--bg"]) >= 4.5);
});

test("parsers reject adversarial, malformed, and oversized inputs with ThemeValidationError", () => {
  assert.throws(() => parseTerminalThemeText(""), ThemeValidationError);
  assert.throws(() => parseTerminalThemeText(null), ThemeValidationError);
  assert.throws(
    () => parseTerminalThemeText("a".repeat(MAX_THEME_BYTES + 1)),
    ThemeValidationError,
  );
  assert.throws(
    () => parseTerminalThemeText("background = #111111\nforeground = #ffffff\n<script>alert(1)</script>"),
    ThemeValidationError,
  );
  assert.throws(
    () => parseItermColorsXml("<?xml version=\"1.0\"?><!DOCTYPE x [<!ENTITY xxe SYSTEM \"file:///etc/passwd\">]><plist><dict></dict></plist>"),
    ThemeValidationError,
  );
  assert.throws(
    () => parseTerminalThemeText("background = #111111\nforeground = not-a-hex"),
    ThemeValidationError,
  );
  assert.throws(
    () => parseTerminalThemeText("background = #111111\nforeground = #ffffff\npalette = 99=#123456"),
    ThemeValidationError,
  );
  assert.throws(
    () => parseTerminalThemeText("background = #111111\n"),
    ThemeValidationError,
  );
  assert.throws(
    () => parseItermColorsXml("<plist><dict><key>Background Color</key><dict><key>Red Component</key><real>0.1</real></dict></dict></plist>"),
    ThemeValidationError,
  );
});

test("resolveActiveTheme handles system/light/dark modes, paired families, explicit presets, and custom schemes", () => {
  assert.deepEqual(THEME_MODES, ["system", "light", "dark"]);

  const sysLight = resolveActiveTheme({ mode: "system", presetId: "warm-paper", systemPrefersDark: false });
  assert.equal(sysLight.presetId, "warm-paper-light");
  assert.equal(sysLight.appearance, "light");

  const sysDark = resolveActiveTheme({ mode: "system", presetId: "warm-paper", systemPrefersDark: true });
  assert.equal(sysDark.presetId, "warm-paper-dark");
  assert.equal(sysDark.appearance, "dark");

  const catLight = resolveActiveTheme({ mode: "light", presetId: "catppuccin", systemPrefersDark: true });
  assert.equal(catLight.presetId, "catppuccin-latte");
  assert.equal(catLight.appearance, "light");

  const catDark = resolveActiveTheme({ mode: "dark", presetId: "catppuccin", systemPrefersDark: false });
  assert.equal(catDark.presetId, "catppuccin-mocha");
  assert.equal(catDark.appearance, "dark");

  // Explicit preset IDs resolve directly to that exact preset
  const explicitNord = resolveActiveTheme({ mode: "light", presetId: "nord", systemPrefersDark: false });
  assert.equal(explicitNord.presetId, "nord");
  assert.equal(explicitNord.appearance, "dark");

  const explicitTokyo = resolveActiveTheme({ mode: "light", presetId: "tokyo-night", systemPrefersDark: false });
  assert.equal(explicitTokyo.presetId, "tokyo-night");
  assert.equal(explicitTokyo.appearance, "dark");

  // Custom scheme
  const custom = parseTerminalThemeText("background = #101418\nforeground = #e6edf3", "Custom Midnight");
  const resolvedCustom = resolveActiveTheme({ mode: "light", presetId: "custom", customScheme: custom });
  assert.equal(resolvedCustom.source, "custom");
  assert.equal(resolvedCustom.presetId, "custom-custom-midnight");
  assert.equal(resolvedCustom.compiled["--bg"], "#101418");

  // Invalid custom / unknown preset falls back cleanly
  const fallback = resolveActiveTheme({ mode: "dark", presetId: "nonexistent" });
  assert.equal(fallback.presetId, "airmail-dark");
});

test("applyThemeTokens sets CSS variables, color-scheme, and data-theme-id cleanly", () => {
  const props = new Map();
  const attrs = new Map();
  const fakeRoot = {
    style: {
      setProperty(k, v) {
        props.set(k, v);
      },
    },
    setAttribute(k, v) {
      attrs.set(k, v);
    },
  };

  const compiled = compileTerminalTheme(BUILTIN_THEME_BY_ID["catppuccin-mocha"]);
  applyThemeTokens(fakeRoot, compiled);

  assert.equal(props.get("color-scheme"), "dark");
  assert.equal(props.get("--bg"), "#1e1e2e");
  assert.equal(attrs.get("data-theme-id"), "catppuccin-mocha");
  for (const cssVar of REQUIRED_CSS_VARS) {
    assert.ok(props.has(cssVar), `missing applied CSS var ${cssVar}`);
  }
});

test("saveCustomTheme and loadCustomTheme validate, persist, recover from corrupt storage, and clear cleanly", () => {
  const backing = new Map();
  const fakeStorage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => backing.set(k, String(v)),
    removeItem: (k) => backing.delete(k),
  };

  assert.equal(loadCustomTheme(fakeStorage), null);

  const custom = parseTerminalThemeText("background = #1b222c\nforeground = #e2e8f0", "Slate");
  assert.equal(saveCustomTheme(custom, fakeStorage), true);
  assert.ok(backing.has(CUSTOM_THEME_STORAGE_KEY));

  const reloaded = loadCustomTheme(fakeStorage);
  assert.deepEqual(reloaded, custom);

  // Corrupt JSON in storage returns null instead of throwing
  backing.set(CUSTOM_THEME_STORAGE_KEY, "{not valid json");
  assert.equal(loadCustomTheme(fakeStorage), null);

  // Invalid scheme in storage returns null
  backing.set(CUSTOM_THEME_STORAGE_KEY, JSON.stringify({ background: "oops" }));
  assert.equal(loadCustomTheme(fakeStorage), null);

  // Rejects saving invalid scheme
  assert.throws(() => saveCustomTheme({ background: "bad" }, fakeStorage), ThemeValidationError);

  // Clearing with null removes storage entry
  assert.equal(saveCustomTheme(null, fakeStorage), true);
  assert.equal(backing.has(CUSTOM_THEME_STORAGE_KEY), false);
});

test("parseItermColorsXml rejects pathological ReDoS payloads in linear time (<50ms)", () => {
  const payloads = [
    "<plist><dict>" + "<a ".repeat(40000),
    "<?xml".repeat(24000),
    "<!--".repeat(30000),
    "<!DOCTYPE".repeat(12000),
  ];
  for (const payload of payloads) {
    const t0 = performance.now();
    assert.throws(() => parseTerminalThemeText(payload), ThemeValidationError);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 50, `parser took ${elapsedMs.toFixed(1)}ms on adversarial input`);
  }
});

test("resolveActiveTheme is immune to Object.prototype property names", () => {
  for (const dangerous of ["toString", "constructor", "__proto__", "valueOf", "hasOwnProperty"]) {
    const resolved = resolveActiveTheme({
      mode: "light",
      presetId: dangerous,
      systemPrefersDark: false,
    });
    assert.equal(resolved.presetId, "airmail-light");
    assert.equal(resolved.appearance, "light");
  }
});

test("applyThemeTokens enforces strict CSS property allowlist and hex value validation", () => {
  const props = new Map();
  const attrs = new Map();
  const fakeRoot = {
    style: { setProperty: (k, v) => props.set(k, v) },
    setAttribute: (k, v) => attrs.set(k, v),
  };

  const compiled = {
    ...compileTerminalTheme(BUILTIN_THEME_BY_ID["warm-paper-light"]),
    "--evil-injected": "url(https://evil.example/leak)",
  };
  applyThemeTokens(fakeRoot, compiled);
  assert.equal(props.has("--evil-injected"), false);
  assert.equal(props.get("--bg"), "#faf8f5");

  assert.throws(
    () =>
      applyThemeTokens(fakeRoot, {
        ...compileTerminalTheme(BUILTIN_THEME_BY_ID["warm-paper-light"]),
        "--bg": "red; background:url(https://evil.example)",
      }),
    ThemeValidationError,
  );

  assert.throws(
    () =>
      applyThemeTokens(fakeRoot, {
        ...compileTerminalTheme(BUILTIN_THEME_BY_ID["warm-paper-light"]),
        colorScheme: "invalid-scheme",
      }),
    ThemeValidationError,
  );
});

const ALLOWED_OSI_SPDX = new Set(["MIT", "Apache-2.0", "MIT AND Apache-2.0"]);
const HTTPS_UPSTREAM_RE = /^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9._~:/?#[\]@!$&'()*+,;=-]+$/;

test("every built-in theme declares frozen OSI-approved permissive license metadata", () => {
  for (const scheme of BUILTIN_THEMES) {
    assert.ok(scheme.license && typeof scheme.license === "object", `${scheme.id} missing license`);
    assert.equal(Object.isFrozen(scheme.license), true, `${scheme.id} license must be frozen`);
    assert.ok(
      ALLOWED_OSI_SPDX.has(scheme.license.spdx),
      `${scheme.id} has non-approved SPDX: ${scheme.license.spdx}`,
    );
    assert.ok(
      typeof scheme.license.author === "string" && scheme.license.author.trim().length > 0,
      `${scheme.id} missing author`,
    );
    assert.ok(
      typeof scheme.license.copyright === "string" && scheme.license.copyright.trim().length > 0,
      `${scheme.id} missing copyright`,
    );
    assert.ok(
      typeof scheme.license.upstream === "string" && scheme.license.upstream.trim().length > 0,
      `${scheme.id} missing upstream`,
    );
    if (/^(airmail|letterpress|carbon|cassis|postmark|warm-paper|ink|harbor|honey)-/.test(scheme.id)) {
      assert.ok(
        scheme.license.upstream.includes("Postbox"),
        `${scheme.id} must declare Postbox origin`,
      );
      assert.equal(scheme.license.spdx, "MIT");
    } else {
      assert.match(
        scheme.license.upstream,
        HTTPS_UPSTREAM_RE,
        `${scheme.id} upstream must be a valid HTTPS URL`,
      );
    }
  }

  // Verify Tokyo Night dual-attribution specifics
  assert.equal(BUILTIN_THEME_BY_ID["tokyo-night"].license.spdx, "MIT");
  assert.equal(BUILTIN_THEME_BY_ID["tokyo-night-day"].license.spdx, "MIT AND Apache-2.0");
  assert.equal(
    BUILTIN_THEME_BY_ID["tokyo-night-day"].license.upstream,
    "https://github.com/folke/tokyonight.nvim",
  );
});

test("BUILTIN_THEME_LICENSES exports frozen summary entries covering every built-in theme once", () => {
  assert.ok(Array.isArray(BUILTIN_THEME_LICENSES));
  assert.equal(Object.isFrozen(BUILTIN_THEME_LICENSES), true);
  assert.ok(BUILTIN_THEME_LICENSES.length >= 8);

  const coveredIds = new Set();
  for (const entry of BUILTIN_THEME_LICENSES) {
    assert.equal(Object.isFrozen(entry), true);
    assert.equal(Object.isFrozen(entry.themeIds), true);
    assert.ok(typeof entry.name === "string" && entry.name.trim().length > 0);
    assert.ok(ALLOWED_OSI_SPDX.has(entry.spdx));
    assert.ok(typeof entry.author === "string" && entry.author.trim().length > 0);
    assert.ok(typeof entry.copyright === "string" && entry.copyright.trim().length > 0);
    assert.ok(typeof entry.upstream === "string" && entry.upstream.trim().length > 0);
    assert.ok(entry.themeIds.length > 0);

    for (const id of entry.themeIds) {
      assert.ok(BUILTIN_THEME_BY_ID[id], `unknown theme id in BUILTIN_THEME_LICENSES: ${id}`);
      assert.equal(coveredIds.has(id), false, `duplicate theme id in BUILTIN_THEME_LICENSES: ${id}`);
      coveredIds.add(id);
      assert.equal(BUILTIN_THEME_BY_ID[id].license.spdx, entry.spdx);
      assert.equal(BUILTIN_THEME_BY_ID[id].license.copyright, entry.copyright);
      assert.equal(BUILTIN_THEME_BY_ID[id].license.upstream, entry.upstream);
    }
  }

  assert.equal(coveredIds.size, BUILTIN_THEMES.length);
});
