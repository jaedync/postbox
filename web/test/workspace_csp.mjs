// Run the static and mock WebKit gates under the same policy as the hub.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const read = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const hash = createHash('sha256').update(read('first-paint.js')).digest('base64');
const policy = read('workspace.csp').trim().replace('__FIRST_PAINT_HASH__', hash);

export function applyWorkspaceCsp(res, path) {
  if (path === '/index.html') res.setHeader('Content-Security-Policy', policy);
}
