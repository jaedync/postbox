// Tells the hub about the errors of this page, so an agent finds a fault before its reader has to describe it.
// A report holds the place, the error and the kind of device. Addresses, ids and the text of threads stay here.
import { loadStoredToken } from "./api.js";

const REPORTS = "/api/client-errors";
const MAX_REPORTS = 20;
const MAX_TEXT = 300;
const MAX_FRAMES = 4;
// The page and the hub stay the same after these: the connection was lost, or a newer request replaced this one.
const LOST = /^(?:Load failed|Failed to fetch|NetworkError|The hub did not answer|The network connection was lost|The Internet connection appears to be offline)/;
/** The page sent something wrong, or the hub failed. The other codes are normal answers, such as "not found". */
const FAULTS = new Set([400, 403, 413, 415, 422, 500, 501]);
/** Browsers give these to a page that has no fault, or without anything to find it by. */
const EMPTY = /^(?:Script error\.?$|ResizeObserver loop)/;

const reported = new WeakMap();

const cut = (text) => text
  .replace(/\b[a-z][a-z+.-]*:\/\/\S+/gi, "(address)")
  .replace(/[\w-]{24,}/g, "(id)")
  .slice(0, MAX_TEXT);

export function describeError(error) {
  const text = typeof error === "string" ? error : error?.message ?? (error === null ? "null" : typeof error);
  const frames = [...String(error?.stack ?? "").matchAll(/([\w.-]+\.m?js)(?:\?[^:\s]*)?:(\d+):(\d+)/g)];
  return {
    name: String(error?.name ?? "Error"),
    message: cut([error?.status, text].filter(Boolean).join(" ")),
    source: frames.slice(0, MAX_FRAMES).map(([, file, line, column]) => `${file}:${line}:${column}`).join(" "),
  };
}

function deviceOf({ navigator, matchMedia }) {
  const agent = navigator?.userAgent ?? "";
  // An iPad calls itself a Mac.
  const kind = /Macintosh/.test(agent) && navigator.maxTouchPoints > 1 ? "iPad"
    : agent.match(/iPhone|iPad|Android|Macintosh|Windows|Linux/)?.[0].replace("Macintosh", "Mac") ?? "Other";
  const installed = navigator?.standalone ?? matchMedia?.("(display-mode: standalone)").matches;
  const version = agent.match(/(?:Version|Chrome|Firefox)\/([\d.]+)/)?.[1];
  return `${kind} ${installed ? "app" : "browser"}${version ? `, version ${version}` : ""}`;
}

/** A push service that refuses a device also calls that an AbortError. */
const isFault = (area, error) => (area === "push" || error?.name !== "AbortError") && !error?.sessionEnded && error?.status !== 401 && !LOST.test(error?.message ?? "");

/** Sends one error. Each kind goes once for a page. It never throws, because its callers handle an error already. */
export async function reportError(area, step, error, { detail = "", env = globalThis } = {}) {
  if (!isFault(area, error) || !env.fetch) return;
  const { name, message, source } = describeError(error);
  const report = { area, step, name, message: [message, detail].filter(Boolean).join(" "), source };
  const key = JSON.stringify(report);
  const sent = reported.get(env) ?? new Set();
  if (sent.has(key) || sent.size >= MAX_REPORTS) return;
  reported.set(env, sent.add(key));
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
  await reportError("api", path.replace(/\/(?=[^/]*\d)[^/]{8,}/g, "/:id"), error, { env });
}

/** Reports what no code of the page handles. */
export function watchErrors(env = globalThis) {
  env.addEventListener("error", ({ error, message, filename, lineno, colno }) => {
    if (EMPTY.test(error?.message ?? message ?? "")) return;
    void reportError("page", "error", error ?? { message, stack: `${filename}:${lineno}:${colno}` }, { env });
  });
  env.addEventListener("unhandledrejection", ({ reason }) => void reportError("page", "rejection", reason, { env }));
}
