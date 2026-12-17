/**
 * Pi entry point for the Postbox extension.
 *
 * Pi maps these imports to its own copies (Pi docs, extensions.md, "Available
 * Imports"), so message bodies and markdown attachments use Pi's Markdown
 * component and the active theme's md colors, as assistant text does.
 * index.mjs has no Pi dependency: Node tests and other hosts import it and
 * use the plain Markdown renderer.
 */
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { getCapabilities, Markdown, setCapabilities } from "@earendil-works/pi-tui";

import registerPostboxExtension from "./index.mjs";
import { createPiMarkdown } from "./markdown_host.mjs";

/**
 * @param {Parameters<typeof registerPostboxExtension>[0]} pi
 * @param {Parameters<typeof registerPostboxExtension>[1]} [options]
 */
export default function postboxPiExtension(pi, options = {}) {
  const markdown = createPiMarkdown({ Markdown, getMarkdownTheme, getCapabilities, setCapabilities });
  return registerPostboxExtension(pi, { markdown, ...options });
}
