/**
 * The `publish` tool: a page, files or a form, with one link. Comments, reviews and answers come back to the session
 * by themselves. A form is a question to the owner: this module takes its thread and puts it in the inbox, so the agent
 * makes no claim.
 */
import { placeThread, projectChannel } from "./channels.mjs";
import { formFields } from "./forms.mjs";
import { parseReference, sessionLine } from "./names.mjs";
import { createPlaces, NameError, threadTitle } from "./places.mjs";
import { flatText } from "./render_text.mjs";
import { titleOf } from "./mailbox.mjs";

const HTML = /^\s*(?:<!--[\s\S]*?-->\s*)*<(?:!doctype html|html|head|body|style|script|main|div|section|article|svg)\b/i;
const DIFF = /^\s*(?:diff --git |Index: |--- \S[^\n]*\n\+\+\+ )/;
const DIFF_FILE = /\.(?:diff|patch)$/i;

export const textKind = (text) => (HTML.test(text) ? "html" : DIFF.test(text) ? "diff" : "markdown");

const refused = (err) => {
  if (err?.status !== 409 && err?.status !== 403) throw err;
  return false;
};

/**
 * @param {any} client
 * @param {{ directory?: any, subscribeReply?: (watch: { target: Record<string, unknown>, since?: number | null, once?: boolean }) => unknown,
 *   listening?: () => boolean, channelOf?: (cwd: string) => Promise<string | null> }} [options]
 */
export function createPublisher(client, options = {}) {
  const directory = options.directory ?? null;
  const listening = options.listening ?? (() => true);
  const watched = new Set();

  /** The owner can answer before the agent watches, so a watch starts at the publication. */
  function watch(target, since) {
    const key = target.thread_id ?? target.artifact_id;
    if (!listening() || !options.subscribeReply || watched.has(key)) return;
    options.subscribeReply({ target, since: Number.isSafeInteger(since) ? since : null, once: false });
    watched.add(key);
  }

  const command = (threadId, action) => client.sendCommand(threadId, { action }).then(() => true, refused);

  /** Whose the thread is, before a question: "Mine" (this session can ask), "Inbox" (the owner has it already) or "Taken". */
  async function takeForAsk(threadId) {
    if ((await command(threadId, "claim")) || (await command(threadId, "renew"))) return "Mine";
    const phase = (await client.getThread(threadId))?.record?.state?.phase;
    return phase === "inbox" ? "Inbox" : "Taken";
  }

  async function upload(input, title, cwd, link) {
    if (input.paths) {
      const kind = input.paths.length === 1 && DIFF_FILE.test(input.paths[0]) ? "diff" : undefined;
      return client.publishPaths({
        paths: input.paths, cwd, kind, title,
        fields: {
          private: true,
          ...(link.artifactId ? { artifact_id: link.artifactId } : {}),
          ...(link.threadId ? { thread_id: link.threadId } : {}),
          ...(link.createThread ? { create_thread: true, ...(link.initialPhase ? { initial_phase: link.initialPhase } : {}) } : {}),
        },
      });
    }
    const content = input.fields
      ? { kind: "form", payload: { ...(input.text ? { description: input.text } : {}), fields: input.fields } }
      : { kind: textKind(input.text), body: input.text };
    return { result: await client.publishArtifact({ title, ...content, ...link }), warnings: [] };
  }

  async function currentPage(update) {
    const reference = parseReference(update);
    if (!reference || reference.kind === "Thread") throw new NameError('"update" must be the ID or the link of a page');
    return (await client.getArtifact(reference.id)).artifact;
  }

  /** Where the page goes. `to`: a channel, a thread, a session, or "none" for only a link. */
  async function destination(to) {
    if (!to) return { kind: "Project" };
    if (/^none$/i.test(to.trim())) return { kind: "Nowhere" };
    const place = await createPlaces(client).resolve(to);
    if (place.kind === "Yourself") return { kind: "Nowhere" };
    if (place.kind !== "Page") return place;
    const id = place.page.artifact.thread_id;
    return id ? { kind: "Thread", id, thread: { id, title: place.page.artifact.title } } : { kind: "Nowhere" };
  }

  return {
    /**
     * @param {{ title?: string, text?: string, paths?: string[], fields?: unknown, to?: string, update?: string }} given
     * @param {{ cwd?: string }} [ctx]
     */
    async publish(given, ctx = {}) {
      const input = { ...given, ...(given.fields === undefined ? {} : { fields: formFields(given.fields) }) };
      const page = input.update ? await currentPage(input.update) : null;
      if (page?.kind === "form" && !input.fields) throw new Error('This page is a form. Give all its "fields" again.');
      // A file without a title takes the title in the file.
      const title = input.title ?? (page ? flatText(page.title) : input.fields ? titleOf(input.fields[0].label) : input.text && titleOf(input.text));
      const asks = Boolean(input.fields);
      const place = page ? { kind: "Same" } : await destination(input.to);
      const notes = [];

      let gate = "None";
      const link = page ? { artifactId: page.id } : {};
      if (place.kind === "Thread") {
        gate = asks ? await takeForAsk(place.id) : "None";
        if (gate === "Taken") notes.push(`Another agent works on "${threadTitle(place.thread)}", so the form has its own thread.`);
        else link.threadId = place.id;
      }
      // Each form has a thread: the owner's inbox has no other place for a question.
      if (!page && !link.threadId && (asks || place.kind === "Project" || place.kind === "Channel")) {
        link.createThread = true;
        if (!asks) link.initialPhase = "inbox";
      }

      const { result, warnings } = await upload(input, title, ctx.cwd, link);
      directory?.seedArtifact?.(result);
      const { id, thread_id: threadId } = result.artifact;
      const name = flatText(result.artifact.title) || title;
      const thread = threadId ?? page?.thread_id ?? null;
      const url = `${client.baseUrl}/a/${encodeURIComponent(id)}`;
      watch(asks && thread ? { kind: "human_thread", thread_id: thread } : { kind: "artifact", artifact_id: id }, result.event_seq);

      let where = link.threadId ? ` on "${threadTitle(place.thread)}"` : "";
      if (link.createThread) {
        const channel = place.kind === "Channel" ? place.name : ctx.cwd ? await (options.channelOf ?? projectChannel)(ctx.cwd) : null;
        where = await placeThread(client, thread, channel === "general" ? null : channel);
      }
      if (asks && thread) {
        if (gate !== "Mine" && gate !== "Inbox") gate = await takeForAsk(thread);
        const asked = gate === "Inbox" || (gate === "Mine" && (await command(thread, "ask_human")));
        if (!asked) notes.push("The inbox does not mark this form as a question. The owner can still answer it.");
      }
      if (place.kind === "Session") {
        await client.send({ to: place.session.address, text: `${name}: ${url}` });
        where = ` and sent the link to ${sessionLine(place.session)}`;
      }

      if (!listening()) notes.push("This run cannot receive answers. Read them later with postbox_read.");
      else if (asks) notes.push("The answers come to you as a message, also when you are idle.");
      const verb = page ? "Updated" : asks ? "Asked the owner:" : "Published";
      const lines = [`${verb} "${name}"${where}: ${url}`, ...notes, ...warnings.map((warning) => `warning: ${warning}`)];
      return { text: lines.join("\n"), details: { ...result, asks, publish_warnings: warnings } };
    },
  };
}
