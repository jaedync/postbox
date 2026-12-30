/**
 * The `publish` tool: a page, files or a form, with one link. Comments, reviews and answers come back to the session
 * by themselves. A form is a question to the owner. One thread holds one open question, and the hub opens it only for
 * the agent that has the thread. So this module claims the thread, or gives the form a thread of its own.
 */
import { placeThread, projectChannel } from "./channels.mjs";
import { formFields } from "./forms.mjs";
import { parseReference, sessionLine } from "./names.mjs";
import { createPlaces, NameError, threadTitle } from "./places.mjs";
import { flatText } from "./render_text.mjs";
import { sendToSession, titleOf } from "./mailbox.mjs";

const HTML = /^\s*(?:<!--[\s\S]*?-->\s*)*<(?:!doctype html|html|head|body|style|script|main|div|section|article|svg)\b/i;
const DIFF = /^\s*(?:diff --git |Index: |--- \S[^\n]*\n\+\+\+ )/;
const DIFF_FILE = /\.(?:diff|patch)$/i;

export const textKind = (text) => (HTML.test(text) ? "html" : DIFF.test(text) ? "diff" : "markdown");

const why = (err) => (err instanceof Error ? err.message : String(err));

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
    if (!listening() || !options.subscribeReply || watched.has(target.artifact_id)) return;
    options.subscribeReply({ target, since: Number.isSafeInteger(since) ? since : null, once: false });
    watched.add(target.artifact_id);
  }

  /** Does this session have the thread now? The hub refuses it for a thread in the inbox and for the work of another agent. */
  const claim = (threadId) => client.claimThread(threadId).then(() => true, (err) => {
    if (err?.status !== 409 && err?.status !== 403) throw err;
    return false;
  });

  /** Opens the question of a form. A new version of a form keeps a question that is still open. Is it the question of this form? */
  async function ask(threadId, formId, claimed) {
    const opened = claimed || (await claim(threadId));
    if (opened) await client.sendCommand(threadId, { action: "ask_human" });
    const { record, delivery } = await client.getThread(threadId);
    return (opened || record?.approval?.pending === true) && (delivery?.artifact_id ?? formId) === formId;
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

      const link = page ? { artifactId: page.id } : {};
      let claimed = false;
      if (place.kind === "Thread") {
        claimed = asks && (await claim(place.id));
        if (!asks || claimed) link.threadId = place.id;
        else notes.push(`"${threadTitle(place.thread)}" takes no question now, so the form has its own thread.`);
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
      // The owner can answer a form in words on its thread.
      watch(asks && thread ? { kind: "human_thread", thread_id: thread, artifact_id: id } : { kind: "artifact", artifact_id: id }, result.event_seq);

      // The page is on the hub now. A step that fails from here is a note: an error would make the agent publish again.
      const step = async (failed, run) => {
        try {
          return await run();
        } catch (err) {
          notes.push(`${failed}: ${why(err)}`);
          return null;
        }
      };
      let where = link.threadId ? ` on "${threadTitle(place.thread)}"` : "";
      if (link.createThread) {
        const channel = place.kind === "Channel" ? place.name : ctx.cwd ? await (options.channelOf ?? projectChannel)(ctx.cwd) : null;
        where = await placeThread(client, thread, channel === "general" ? null : channel);
      }
      const asked = asks && (await step("The question is not open", async () => {
        if (thread && (await ask(thread, id, claimed))) return true;
        throw new Error("the thread of this form takes no question now. Publish the form again without \"update\"");
      }));
      const sent = place.kind === "Session" && (await step("The link did not go out", () => sendToSession(client, place.session, `${name}: ${url}`, listening())));
      if (sent?.note) notes.push(`${place.session.address}: ${sent.note}`);
      else if (sent) where = ` and sent the link to ${sessionLine(place.session)}`;

      if (!listening()) notes.push("This run cannot receive answers. Read them later with postbox_read.");
      else if (asks) notes.push("The answers come to you as a message, also when you are idle.");
      if (asked && input.fields.some(({ type }) => type === "confirm")) notes.push('Only an answer with "gate: approved" is an approval.');
      const verb = asked ? "Asked the owner:" : page ? "Updated" : "Published";
      const lines = [`${verb} "${name}"${where}: ${url}`, ...notes, ...warnings.map((warning) => `warning: ${warning}`)];
      return { text: lines.join("\n"), details: { ...result, asks, publish_warnings: warnings } };
    },
  };
}
