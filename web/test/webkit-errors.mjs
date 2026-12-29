// Playwright's WebKit backend reports each JavaScript console error as a page error
// (playwright-core WKPage _onConsoleMessage). WebKit logs a same-origin fetch that a
// navigation cancels as "Fetch API cannot load <url> due to access control checks."
// The app makes only same-origin requests, so this text means a cancelled request.
// Playwright splits the text at its first colon (splitErrorMessage): the name is
// "Fetch API cannot load http" and the message is the rest of the address.
export function cancelledFetch(error) {
  return /^(?:Fetch API|EventSource) cannot load https?$/.test(String(error?.name || '')) &&
    /^\/[^\s]+ due to access control checks\.$/.test(String(error?.message || ''));
}
