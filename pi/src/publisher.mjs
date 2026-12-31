/**
 * The `publish` tool: a page, files or a form, with one link. Comments, reviews and answers come back to the session
 * by themselves. A form is a question to the owner. One thread holds one open question, and the hub opens it only for
 * the agent that has the thread. So this module claims the thread, or gives the form a thread of its own.
 */
import { projectChannel, putInChannel } from "./channels.mjs";
import { formFields } from "./forms.mjs";
import { NameError, parseReference, sessionLine } from "./names.mjs";
import { createPlaces, threadTitle } from "./places.mjs";
import { flatText } from "./render_text.mjs";
import { certain, isLost, why } from "./retry.mjs";
import { sendToSession, startThread, titleOf, UNWATCHED, warningOf } from "./mailbox.mjs";
import { draftPaths } from "./publish_files.mjs";

const HTML = /^\s*(?:<!--[\s\S]*?-->\s*)*<(?:!doctype html|html|head|body|style|script|main|div|section|article|svg)\b/i;
const DIFF = /^\s*(?:diff --git |Index: |--- \S[^\n]*\n\+\+\+ )/;
const DIFF_FILE = /\.(?:diff|patch)$/i;

export const textKind = (text) => (HTML.test(text) ? "html" : DIFF.test(text) ? "diff" : "markdown");

/**
 * @param {any} client
 * @param {{ directory?: any, subscribeReply?: (watch: { target: Record<string, unknown>, since?: number | null, once?: boolean }) => unknown,
 *   listening?: () => boolean, messageTool?: () => string, channelOf?: (cwd: string) => Promise<string | null> }} [options]
 */
export function createPublisher(client, options = {}) {
  const directory = options.directory ?? null;
  const listening = options.listening ?? (() => true);
  const messageTool = options.messageTool ?? (() => "message");
  const refuse = (why) => { throw new NameError(`Nothing was published: ${why}.`); };

  /** Does this session have the thread now? The hub refuses it for a thread in the inbox and for the work of another agent. */
  const claim = (threadId) => client.claimThread(threadId).then(() => true, (err) => {
    if (err?.status !== 409 && err?.status !== 403) throw err;
    return false;
  });

  /** Opens the question of a form. A new version of a form keeps a question that is still open. The hub says at the end if it is the question of this form. */
  async function ask(threadId, formId, claimed) {
    let refused = new Error('the thread of this form takes no question now. Publish the form again without "update"');
    if (!threadId) throw refused;
    if (claimed || (await claim(threadId))) await client.sendCommand(threadId, { action: "ask_human" }).catch((err) => { refused = err; });
    const { record, delivery } = await client.getThread(threadId);
    if (record?.approval?.pending !== true || (delivery?.artifact_id ?? formId) !== formId) throw refused;
    return true;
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
    if (!reference || reference.of === "Thread") throw new NameError('"update" must be the ID or the link of a page');
    return (await client.getArtifact(reference.id)).artifact;
  }

  /** The revision that took the place of this one, or null. */
  async function newerThan(id, rev) {
    const { artifact } = await client.getArtifact(id);
    return artifact.current_rev > rev ? artifact.current_rev : null;
  }

  /**
   * Where the page goes. `to`: a channel, a thread, a session, or "none" for only a link. The owner sees what is in the
   * channel of the project. A place that does not fit is an error before the upload, and no other place gets the page.
   */
  async function destination(to, asks) {
    const place = to ? await createPlaces(client).resolve(to) : { kind: "Owner" };
    const name = `"${flatText(to)}"`;
    if (place.kind === "Answer" || place.take) refuse(`${name} is for ${messageTool()}. Publish the page first, and put its link in the message`);
    if (place.kind === "Yourself") refuse(`${name} is this session. Leave "to" out for the channel of this project, or use "none" for only a link`);
    if (place.kind === "Nowhere" && asks) refuse('a form needs a thread, where the owner sees its question. Leave "to" out, or give a "#channel"');
    if (place.kind !== "Page") return place;
    const id = place.page.artifact.thread_id;
    if (!id) refuse('that page has no thread. Leave "to" out, or give a "#channel"');
    return { kind: "Thread", id, thread: { id, title: place.page.artifact.title } };
  }

  return {
    /**
     * @param {{ title?: string, text?: string, paths?: string[], fields?: unknown, to?: string, update?: string }} given
     * @param {{ cwd?: string }} [ctx]
     */
    async publish(given, ctx = {}) {
      if (given.update && given.to) refuse('a new revision stays where its page is. Leave "to" out, or leave "update" out for a new page');
      const input = { ...given, ...(given.fields === undefined ? {} : { fields: formFields(given.fields) }) };
      const page = input.update ? await currentPage(input.update) : null;
      if (page?.kind === "form" && !input.fields) throw new Error('This page is a form. Give all its "fields" again.');
      // A file without a title takes the title in the file.
      const title = input.title ?? (page ? flatText(page.title) : input.fields ? titleOf(input.fields[0].label) : input.text && titleOf(input.text));
      const asks = Boolean(input.fields);
      const place = page ? { kind: "Same" } : await destination(input.to, asks);
      const notes = [];
      const problems = [];
      const placement = {};

      const link = page ? { artifactId: page.id } : {};
      let claimed = false;
      if (place.kind === "Thread") {
        claimed = asks && (await claim(place.id));
        if (asks && !claimed) refuse(`"${threadTitle(place.thread)}" takes no question now. Leave "to" out, and the form gets its own thread`);
        link.threadId = place.id;
      }
      let empty = "";
      const channel = place.kind === "Channel" && place.name !== "general" ? place.name : null;
      if (channel) {
        // Files that cannot go up are an error before the channel has a thread for them.
        const draft = input.paths ? await draftPaths(input.paths, { cwd: ctx.cwd }) : null;
        link.threadId = (await startThread(client, channel, title ?? draft.title, !asks)).id;
        empty = ` Its thread is there, and it is empty: publish again with to: "${link.threadId}".`;
      }
      // Each form has a thread: the owner's inbox has no other place for a question.
      if (!page && !link.threadId && (asks || place.kind === "Owner" || place.kind === "Channel")) {
        link.createThread = true;
        if (!asks) link.initialPhase = "inbox";
      }
      const project = link.createThread && place.kind === "Owner" && ctx.cwd ? await (options.channelOf ?? projectChannel)(ctx.cwd) : null;

      const { result, warnings } = await certain(`The page "${title ?? input.paths.join(", ")}"`, () => upload(input, title, ctx.cwd, link), {
        because: (err) => isLost(err) && `${why(err)}. Look for it with postbox_read({ search: ${JSON.stringify(title ?? "<its title>")} }) before you publish it again`,
        after: empty,
      });
      directory?.seedArtifact?.(result);
      const { id, thread_id: threadId, current_rev: currentRev } = result.artifact;
      const name = flatText(result.artifact.title) || title;
      const thread = threadId ?? page?.thread_id ?? null;
      const url = `${client.baseUrl}/a/${encodeURIComponent(id)}`;

      // The page is on the hub now. A step that fails from here is a note: an error would make the agent publish again.
      const step = async (run, note) => {
        try {
          return await run();
        } catch (err) {
          notes.push(note(why(err)));
          return null;
        }
      };
      // The owner can answer before the agent watches, so the watch starts at the publication. The owner can answer a form
      // in words on its thread. An answer to a later revision belongs to the session that published that one.
      const rev = result.revision?.rev ?? currentRev;
      const target = { kind: "artifact", artifact_id: id, artifact_rev: rev, ...(asks && thread && { thread_id: thread }) };
      const watched = listening() && (await step(() => {
        options.subscribeReply?.({ target, since: Number.isSafeInteger(result.event_seq) ? result.event_seq : null, once: false });
        return true;
      }, (reason) => `No answer comes to you by itself (${reason}). Read the answers later with postbox_read.`));
      if (listening() && !watched) problems.push(UNWATCHED);
      let where = channel ? ` in #${channel}` : link.threadId ? ` on "${threadTitle(place.thread)}"` : "";
      if (link.createThread) {
        const placed = await putInChannel(client, thread, project);
        if (placed.channel) where = ` in #${placed.channel}`;
        if (placed.channel_note) {
          placement.placement = placed.channel_note;
          notes.push(`${placed.channel_note}.`);
          // A project without a channel is no problem: its pages are in #general.
          if (!placed.channel_note.includes(" has no channel ")) problems.push("in #general");
        }
      }
      // Another call or session can publish a newer revision at the same time. Its question is the open one then.
      const newer = () => step(() => newerThan(id, rev), (reason) => `It is not certain that this revision is the newest one: ${reason}`);
      let replaced = asks || page ? await newer() : null;
      const open = asks && !replaced && (await step(() => ask(thread, id, claimed), (reason) => `The owner possibly sees no open question: ${reason}`)) === true;
      if (open) replaced = await newer();
      const asked = open && !replaced;
      if (replaced) problems.push(`replaced by revision ${replaced}`);
      else if (asks && !asked) problems.push("no open question");
      const sent = place.kind === "Session" && (await step(() => sendToSession(client, place.session, `${name}: ${url}`, { listening, messageTool }), (reason) => reason));
      if (sent?.note) notes.push(`${place.session.address}: ${sent.note}`);
      else if (sent) where = ` and sent the link to ${sessionLine(place.session)}`;

      if (place.kind === "Session" && !sent) problems.push(`the link to ${place.session.address} is not confirmed`);
      else if (sent && (sent.note || place.session.status === "offline")) problems.push(`the link waits for ${place.session.address}`);

      if (!listening()) notes.push("This run cannot receive answers. Read them later with postbox_read.");
      else if (replaced) notes.push(`Revision ${replaced} took the place of this one, revision ${rev}. The owner answers the newest revision, and that answer goes to the session that published it.`);
      else if (asks && watched) notes.push("The answers come to you as a message, also when you are idle.");
      if (asked && input.fields.some(({ type }) => type === "confirm")) notes.push('Only an answer with "gate: approved" is an approval.');
      const verb = asked ? "Asked the owner:" : page ? "Updated" : "Published";
      const lines = [`${verb} "${name}"${where}: ${url}`, ...notes, ...warnings.map((warning) => `warning: ${warning}`)];
      return { text: lines.join("\n"), details: { ...result, asks: asked, publish_warnings: warnings, ...placement, ...warningOf(problems) } };
    },
  };
}
