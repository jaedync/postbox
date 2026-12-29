// The channel of a session, and the report of its work. The hub shows both on its channel page.
import { execFile } from "node:child_process";
import { basename, dirname } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
// The rule of the hub for a channel name.
const CHANNEL_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const GIT_TIMEOUT_MS = 3_000;
// The hub calls an agent silent after 20 minutes without a sign, so a long run reports again.
const REPEAT_MS = 60_000;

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
 * @returns {Promise<string>} words for the end of the tool result
 */
export async function placeThread(client, threadId, channel) {
  if (!channel || !threadId) return "";
  try {
    await client.httpJson("PUT", `/api/threads/${encodeURIComponent(threadId)}/channel`, { channel });
    return ` in #${channel}`;
  } catch (err) {
    const why = err?.status === 404 ? `The hub has no channel #${channel}` : `The hub did not take the channel (${err?.status ?? err?.code ?? "no answer"})`;
    return `. ${why}, so the thread is in general`;
  }
}

/**
 * Reports the start and the end of each run, so the owner sees who works.
 *   Idle --agent_start--> Working --agent_settled--> Idle
 *   any --the hub has no such address--> Off
 */
export function createWorkReporter(client, { now = Date.now, channelOf = projectChannel, onError }) {
  let state = "Idle";
  let sentAt = 0;

  async function report(next, ctx) {
    if (state === "Off") return;
    state = next;
    sentAt = now();
    const channel = await channelOf(ctx?.cwd);
    const note = ctx?.sessionManager?.getSessionName?.()?.trim().slice(0, 160);
    const body = next === "Working" ? { state: "working", ...(note && { note }), ...(channel && { channel }) } : { state: "idle", ...(channel && { channel }) };
    try {
      await client.httpJson("PUT", "/api/me/work", body);
    } catch (err) {
      if (err?.status === 404 || err?.status === 405) state = "Off";
      else if (err?.status) onError(err); // Without an answer the hub is away, and the connection line says that already.
    }
  }

  return {
    start: (ctx) => { void report("Working", ctx); },
    turn: (ctx) => { if (state === "Working" && now() - sentAt >= REPEAT_MS) void report("Working", ctx); },
    settle: (ctx) => { void report("Idle", ctx); },
  };
}
