// Tells the hub about the errors of this page, so an agent finds a fault before its reader has to describe it.
// A report holds the place, the error and the kind of device. Addresses, ids and the text of threads stay here.
import { loadStoredToken } from "./api.js";

const REPORTS = "/api/client-errors";
const MAX_REPORTS = 20;
const MAX_LAYOUT_REPORTS = 12;
const MAX_TEXT = 300;
const MAX_FRAMES = 4;
const MAX_STACK = 4000;
// The page and the hub stay the same after these: the connection was lost, or a newer request replaced this one.
const LOST = /^(?:Load failed|Failed to fetch|NetworkError|The hub did not answer|The network connection was lost|The Internet connection appears to be offline)/;
/** The page sent something wrong, or the hub failed. The other codes are normal answers, such as "not found". */
const FAULTS = new Set([400, 403, 413, 415, 422, 500, 501]);
/** The words of the addresses of the hub. Each other part of an address can be a name. */
const ROUTE_WORDS = new Set("api admin answers artifacts auth channel channels command comments decisions device devices events files follow handoff history hunks items keep library lan-session login logout me messages notifications password peers pending photo profile-photos push reactions read remove reroute restore search send status subscriptions threads ticket timeline tokens trash vapid-public-key view".split(" "));
/** Browsers give these to a page that has no fault, or without anything to find it by. */
const EMPTY = /^(?:Script error\.?$|ResizeObserver loop)/;

const reported = new WeakMap();

const cut = (text) => text
  .slice(0, 4 * MAX_TEXT)
  .replace(/\b[a-z][a-z+.-]*:\/\/\S+/gi, "(address)")
  .replace(/[\w.+-]+@[\w-]+\.[\w.-]+|\b[\w-]+(?:\.[\w-]+)+\/\S*/g, "(address)")
  .replace(/[\w-]{24,}/g, "(id)")
  .slice(0, MAX_TEXT);

export function describeError(error) {
  const text = typeof error === "string" ? error : error?.message ?? (error === null ? "null" : typeof error);
  // A browser quotes the text that it could not read, and that can be the text of a thread.
  const said = error?.name === "SyntaxError" ? String(text).replace(/(["'`])[^]*\1/g, "(text)") : String(text);
  const frames = [...String(error?.stack ?? "").slice(-MAX_STACK).matchAll(/([\w.-]+\.m?js)(?:\?[^:\s]*)?:(\d+):(\d+)/g)];
  return {
    name: String(error?.name ?? "Error"),
    message: cut([error?.status, said].filter(Boolean).join(" ")),
    source: frames.slice(0, MAX_FRAMES).map(([, file, line, column]) => `${file}:${line}:${column}`).join(" "),
  };
}

function deviceOf({ navigator, matchMedia }) {
  const agent = navigator?.userAgent ?? "";
  // An iPad calls itself a Mac.
  const kind = /Macintosh/.test(agent) && navigator.maxTouchPoints > 1 ? "iPad"
    : agent.match(/iPhone|iPad|Android|Macintosh|Windows/)?.[0].replace("Macintosh", "Mac") ?? (/Linux/.test(agent) ? "Linux" : "Other");
  const installed = navigator?.standalone ?? matchMedia?.("(display-mode: standalone)").matches;
  const version = (agent.match(/(?:Version|Chrome|Firefox)\/([\d.]+)/) ?? agent.match(/ OS (\d+(?:_\d+)+) like Mac/))?.[1].replaceAll("_", ".");
  return `${kind} ${installed ? "app" : "browser"}${version ? `, version ${version}` : ""}`;
}

/** A push service that refuses a device also calls that an AbortError. */
const isFault = (area, error) => (area === "push" || error?.name !== "AbortError") && !error?.sessionEnded && error?.status !== 401 &&
  (Boolean(error?.status) || !LOST.test(error?.message ?? "")); // The client says "did not answer" also for a hub that failed.

/** Sends one error. Each kind goes once for a page. It never throws, because its callers handle an error already. */
export async function reportError(area, step, error, { detail = "", env = globalThis } = {}) {
  if (!isFault(area, error)) return;
  const { name, message, source } = describeError(error);
  const report = { area, step, name, message: [message, detail].filter(Boolean).join(" "), source };
  await send(report, JSON.stringify(report), MAX_REPORTS, env);
}

/** Sends one fault of the layout (layout-faults.js). The rectangles differ each time, so they are not part of its key. */
export async function reportLayout({ view, kind, path, detail }, env = globalThis) {
  await send({ area: "layout", step: view, name: kind, message: detail, source: path }, ["layout", view, kind, path].join(" "), MAX_LAYOUT_REPORTS, env);
}

/** `limit` is for one page, and for the errors and the layout on their own. */
async function send(report, key, limit, env) {
  if (!env.fetch) return;
  const all = reported.get(env) ?? {};
  const sent = (all[limit] ??= new Set());
  reported.set(env, all);
  if (sent.has(key) || sent.size >= limit) return;
  sent.add(key);
  try {
    // Not through the API client: a report must not ask for a sign-in or end the session of the page.
    const token = loadStoredToken();
    const res = await env.fetch(REPORTS, {
      method: "POST", credentials: "same-origin", keepalive: true,
      headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
      body: JSON.stringify({ ...report, device: deviceOf(env), ui_version: env.document?.querySelector?.('meta[name="postbox-ui-version"]')?.content ?? "" }),
    });
    if (!res.ok) console.warn("The hub did not take the report of an error.", res.status);
  } catch (failure) {
    console.warn("The report of an error was not sent.", failure?.name);
  }
}

/** The API client calls this for each answer of the hub that is an error. */
export async function reportRefusal(error, url, env = globalThis) {
  if (!FAULTS.has(error?.status)) return;
  const path = url ? new URL(url).pathname : "";
  await reportError("api", path.replace(/[^/]+/g, (part) => (ROUTE_WORDS.has(part) ? part : ":id")), error, { env });
}

/** Reports what no code of the page handles. */
export function watchErrors(env = globalThis) {
  env.addEventListener("error", ({ error, message, filename, lineno, colno }) => {
    if (EMPTY.test(error?.message ?? message ?? "")) return;
    void reportError("page", "error", error ?? { message, stack: `${filename}:${lineno}:${colno}` }, { env });
  });
  env.addEventListener("unhandledrejection", ({ reason }) => void reportError("page", "rejection", reason, { env }));
}
