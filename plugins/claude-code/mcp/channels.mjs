// The channel of a session, the agents that a post wakes, and the report of the work of a session. The hub shows them
// on its channel page. The MCP server has the same file.
import { execFile } from "node:child_process";
import { basename, dirname } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
// The rule of the hub for a channel name.
const CHANNEL_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const GIT_TIMEOUT_MS = 3_000;
// The hub calls an agent silent after 20 minutes without a sign, so a long run reports again.
const REPEAT_MS = 60_000;
const MAX_NOTE_CHARS = 140; // The hub refuses a longer note.

/**
 * @param {unknown} text
 * @returns {string | null}
 */
export function channelNameFrom(text) {
  if (typeof text !== "string") return null;
  const name = text.trim().replace(/^#/, "").toLowerCase().replace(/\s+/g, "-");
  return CHANNEL_NAME.test(name) ? name : null;
}

/**
 * The project of a folder. All worktrees of a repository share one git folder, so they share one channel.
 * POSTBOX_CHANNEL names another channel.
 * @param {string | undefined} cwd
 * @param {Record<string, string | undefined>} [env]
 */
export async function readProjectChannel(cwd, env = process.env) {
  if (env.POSTBOX_CHANNEL) return channelNameFrom(env.POSTBOX_CHANNEL);
  if (!cwd) return null;
  let folder;
  try {
    const { stdout } = await run("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeout: GIT_TIMEOUT_MS });
    folder = stdout.trim();
  } catch {
    return null; // No git, or no repository: this session has no project.
  }
  return channelNameFrom(basename(basename(folder) === ".git" ? dirname(folder) : folder.replace(/\.git$/, "")));
}

const projects = new Map();

/** The project of a folder does not change during a session, so git runs one time for each folder. */
export function projectChannel(cwd) {
  if (!projects.has(cwd)) projects.set(cwd, readProjectChannel(cwd));
  return projects.get(cwd);
}

/**
 * Puts a new thread in a channel. The thread exists at this point, so a refusal is a note for the agent and not a
 * failed tool call: a second call would make the thread again.
 * @returns {Promise<{ channel?: string, channel_note?: string }>}
 */
export async function putInChannel(client, threadId, channel) {
  if (!channel || !threadId) return {};
  try {
    // A folder without a channel of its own goes to the nearest one, so the hub names the channel.
    const placed = await client.httpJson("PUT", `/api/threads/${encodeURIComponent(threadId)}/channel`, { channel });
    return { channel: placed?.channel ?? channel };
  } catch (err) {
    const why = err?.status === 404 ? `The hub has no channel #${channel}` : `The hub did not take the channel (${err?.status ?? err?.code ?? "no answer"})`;
    return { channel_note: `${why}, so the thread is in general` };
  }
}

/** @returns {Promise<string>} words for the end of the tool result */
export async function placeThread(client, threadId, channel) {
  const placed = await putInChannel(client, threadId, channel);
  return placed.channel ? ` in #${placed.channel}` : placed.channel_note ? `. ${placed.channel_note}` : "";
}

const NOT_WOKEN = {
  unknown: "no agent has this name",
  ambiguous: "several agents have this name, so use the full address",
  away: "does not listen now",
  yourself: "is you",
  limit: "this thread has used its agent wakes for now; a post of the owner starts them again",
};

/** Says who has the post now, so that the agent does not wait for one that did not wake. */
export function wakeResult(asked, message) {
  if (!asked) return "";
  const woken = message?.notified ?? [];
  const others = message?.not_woken ?? [];
  if (!woken.length && !others.length) return " Nobody was woken: this Postbox server is too old for it.";
  const names = woken.map(({ notify_peer }) => notify_peer.split("@")[0]).join(", ");
  const reasons = others.map(({ name, reason }) => `${name} (${NOT_WOKEN[reason] ?? reason})`).join(", ");
  return `${names ? ` Woke ${names}.` : ""}${reasons ? ` Not woken: ${reasons}.` : ""}`;
}

/** A hub without channels has no such address. A session without the token of an agent may not report. */
const NO_REPORTS = new Set([401, 403, 404, 405]);

/**
 * Reports the start and the end of each run, so the owner sees who works.
 *   Idle --agent_start--> Working --agent_settled--> Idle
 *   any --the hub takes no reports from this session--> Off
 */
export function createWorkReporter(client, { now = Date.now, channelOf = projectChannel, onError }) {
  let state = "Idle";
  let sentAt = 0;
  let queue = Promise.resolve();

  /** The reports go out one after the other, so a slow start cannot come after the end of its run. */
  function report(next, ctx) {
    if (state === "Off") return;
    state = next;
    sentAt = now();
    queue = queue.then(() => send(next, ctx)).catch(onError);
  }

  async function send(next, ctx) {
    if (state === "Off") return;
    const channel = await channelOf(ctx?.cwd);
    const note = [...(ctx?.sessionManager?.getSessionName?.()?.trim() ?? "")].slice(0, MAX_NOTE_CHARS).join("");
    const body = next === "Working" ? { state: "working", ...(note && { note }), ...(channel && { channel }) } : { state: "idle", ...(channel && { channel }) };
    try {
      await client.httpJson("PUT", "/api/me/work", body);
    } catch (err) {
      if (NO_REPORTS.has(err?.status)) state = "Off";
      else if (err?.status) onError(err); // Without an answer the hub is away, and the connection line says that already.
    }
  }

  return {
    start: (ctx) => { report("Working", ctx); },
    turn: (ctx) => { if (state === "Working" && now() - sentAt >= REPEAT_MS) report("Working", ctx); },
    settle: (ctx) => { report("Idle", ctx); },
  };
}
