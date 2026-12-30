// POSTBOX_WEB_DIR tests the web files of a folder on a real hub, without a new build of the hub.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const folder = process.env.POSTBOX_WEB_DIR;
const nameOf = (route) => new URL(route.request().url()).pathname.split('/').pop();
const hashOf = (script) => createHash('sha256').update(script).digest('base64');
// The hub writes first-paint.js into its documents, and the policy of a document names its hash.
const PAGES = { '/': 'channels.html', '/mail': 'index.html' };
const VERSION = /<meta name="postbox-ui-version" content="([^"]*)">/;
const INLINE = /<script>(\/\/ The hub inlines this[\s\S]*?)<\/script>/;

/** Serves the scripts, the styles and the inline script of POSTBOX_WEB_DIR to each page of this context. */
export async function webFromDisk(context) {
  if (!folder) return;
  const file = (type, ...path) => (route) => route.fulfill({ path: join(folder, ...path, nameOf(route)), contentType: type });
  await context.route(/\/src\/[a-z-]+\.js(?:\?|$)/, file('text/javascript', 'src'));
  await context.route(/\/(?:styles|agents|channels)\.css(?:\?|$)/, file('text/css'));
  await context.route(/\/first-paint\.js(?:\?|$)/, file('text/javascript'));
  const script = readFileSync(join(folder, 'first-paint.js'), 'utf8');
  /** The page of the folder with the parts that the hub writes into it. A stranger gets the sign-in page at each address. */
  const pageOf = (path, served) => PAGES[path] && !served.includes('signin-form') && readFileSync(join(folder, PAGES[path]), 'utf8')
    .replace('<script src="./first-paint.js"></script>', () => `<script>${script}</script>`)
    .replace('<html ', served.includes('data-session="none"') ? '<html data-session="none" ' : '<html ')
    .replace('__POSTBOX_UI_VERSION__', VERSION.exec(served)?.[1] ?? '');
  const isDocument = (url) => /^\/(?:$|mail$|index\.html$|login$|landing\.html$|[at]\/)/.test(url.pathname);
  await context.route(isDocument, async (route) => {
    const request = route.request();
    if (!request.isNavigationRequest() || request.frame().parentFrame()) return route.fallback();
    const response = await route.fetch({ maxRedirects: 0 });
    const html = await response.text();
    const served = INLINE.exec(html)?.[1];
    if (response.status() !== 200 || !served) return route.fallback();
    const headers = response.headers();
    const policy = headers['content-security-policy']?.replace(hashOf(served), hashOf(script));
    return route.fulfill({
      response, body: pageOf(new URL(request.url()).pathname, html) || html.replace(served, () => script),
      headers: policy ? { ...headers, 'content-security-policy': policy } : headers,
    });
  });
}
