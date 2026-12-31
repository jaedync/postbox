/**
 * The `postbox_read` tool: a thread, a page, a channel, a search, or without arguments what is on this Postbox now.
 */
import { formatArtifactRead, formatThreadPage, readArtifact, readThread } from "./attachments.mjs";
import { NameError, sessionLine } from "./names.mjs";
import { createPlaces, threadTitle } from "./places.mjs";
import { flatText } from "./render_text.mjs";

const PAGE = 20;
const MAX_SESSIONS = 40;
const MAX_WAITING = 10;
const PLAIN_TERM = /^(?:[\p{L}\p{N}_]+\*?|"[^"]*"|OR|AND|NOT)$/u;

/** The words of a person as a query that the hub takes: its search refuses "what's" and "three-tools". */
export function searchTerms(raw) {
  const terms = (raw.match(/"[^"]*"|\S+/g) ?? []).map((term) => (PLAIN_TERM.test(term) ? term : `"${term.replaceAll('"', "")}"`)).filter((term) => term !== '""');
  // An operator without a word at its two sides is a word.
  return terms.map((term, i) => (/^(?:OR|AND|NOT)$/.test(term) && (i === 0 || i === terms.length - 1) ? `"${term}"` : term));
}

const day = (seconds) => (Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ") : "");
const threadLine = (t) => `- "${threadTitle(t)}" (${[flatText(t.record?.state?.phase).replace("_", " "), Number.isSafeInteger(t.message_count) ? `${t.message_count} messages` : "", day(t.updated_at)].filter(Boolean).join(", ")}): ${t.id}`;

/**
 * @param {any} client
 * @param {{ directory?: any, attachmentsDir?: string, messageTool?: () => string }} [options]
 */
export function createReader(client, options = {}) {
  const directory = options.directory ?? null;

  async function overview(places) {
    let me = null;
    try {
      me = await client.whoami?.();
    } catch (err) {
      if (err?.status !== 404) throw err; // A hub from before handles.
    }
    const [sessions, { names }, waiting] = await Promise.all([places.sessions(), places.board(), client.listThreads({ phase: "waiting_agent" })]);
    const others = sessions.filter((s) => s.address !== places.identity.address);
    const live = others.filter((s) => s.status !== "offline");
    const newest = waiting.filter((t) => t?.record?.state?.phase === "waiting_agent").sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0));
    const more = (all, shown) => (all > shown ? [`- and ${all - shown} more`] : []);
    const lines = [
      `You are ${flatText(me?.handle) || places.identity.handle || places.identity.address} on ${client.baseUrl}.`,
      `Sessions (${live.length}):`, ...live.slice(0, MAX_SESSIONS).map((s) => `- ${sessionLine(s)}`), ...more(live.length, MAX_SESSIONS),
      `Channels: ${["general", ...names].map((name) => `#${name}`).join(" ")}`,
      `Threads that wait for an agent (${newest.length}):`, ...newest.slice(0, MAX_WAITING).map(threadLine), ...more(newest.length, MAX_WAITING),
    ];
    return { content: [{ type: "text", text: lines.join("\n") }], details: { kind: "overview", handle: flatText(me?.handle) || null, sessions: live.length, channels: names, waiting: newest.length } };
  }

  async function channel(places, name, offset) {
    const [{ placements }, threads] = await Promise.all([places.board(), places.threads()]);
    const here = threads.filter((t) => (placements[t.id] ?? "general") === name).sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0));
    const shown = here.slice(offset, offset + PAGE);
    const next = offset + shown.length < here.length ? offset + shown.length : null;
    const lines = [`#${name}: ${here.length} threads, newest first`, ...shown.map(threadLine),
      ...(next === null ? [] : [`Older threads: postbox_read({ what: "#${name}", offset: ${next} })`])];
    return { content: [{ type: "text", text: lines.join("\n") }], details: { kind: "channel", channel: name, total: here.length, threads: shown.map((t) => ({ id: t.id, title: threadTitle(t) })) } };
  }

  async function thread(id, offset) {
    const read = await readThread(client, id, { limit: PAGE, offset });
    directory?.seedThread?.(read.thread);
    const page = formatThreadPage(read, directory?.peers?.() ?? null);
    return {
      content: [{ type: "text", text: page.text }],
      details: {
        kind: "thread",
        offset: read.offset,
        next_offset: page.nextOffset,
        thread: {
          id: read.thread.id ?? id,
          title: typeof read.thread.title === "string" ? read.thread.title : "",
          phase: read.thread.record?.state?.phase ?? null,
          message_count: read.total,
        },
        messages: page.messages.map((m) => ({
          id: m.id ?? null,
          author: m.author ?? null,
          author_handle: m.author_handle ?? null,
          via: m.via ?? null,
          kind: m.kind ?? null,
          created_at: m.created_at ?? null,
          body: typeof m.body === "string" ? m.body.slice(0, 4000) : "",
        })),
        attachments: read.attachments,
      },
    };
  }

  async function page(id, rev) {
    const read = await readArtifact(client, id, { rev, dir: options.attachmentsDir });
    directory?.setSaved?.(read.summary.id, read.savedPath);
    return {
      content: [
        { type: "text", text: formatArtifactRead(read) },
        ...read.images.map((img) => ({ type: "image", data: img.data, mimeType: img.mimeType })),
      ],
      details: {
        kind: "artifact",
        attachment: read.summary,
        savedPath: read.savedPath,
        images: read.images.map(({ title, path, mimeType }) => ({ title, path, mimeType })),
        skipped: read.skipped,
        ...(read.answersError ? { answersError: read.answersError } : {}),
      },
    };
  }

  async function search(raw) {
    const terms = searchTerms(raw);
    if (!terms.length) throw new Error('"search" needs a word');
    const pages = async (query) => (await client.httpJson("GET", `/api/artifacts?${new URLSearchParams({ q: query, limit: "10" })}`))?.hits ?? [];
    const find = async (query) => Promise.all([client.search(query, { limit: PAGE }), pages(query)]);
    let some = false;
    let [threads, found] = await find(terms.join(" "));
    if (!threads.length && !found.length && terms.length > 1) {
      some = true;
      [threads, found] = await find(terms.filter((term) => !/^(?:OR|AND|NOT)$/.test(term)).join(" OR "));
    }
    const count = threads.length + found.length;
    const line = (title, kind, id, snippet) => `- "${flatText(title).slice(0, 120)}" (${kind} ${id}): ${flatText(snippet).slice(0, 200)}`;
    const lines = count === 0 ? [`Nothing has the words ${terms.join(" ")}.`] : [
      some ? "Nothing has all the words. These have some of them:" : `${count} found. Read one with postbox_read({ what: ID }).`,
      ...threads.map((hit) => line(hit.title, "thread", hit.thread_id, hit.snippet)),
      ...found.map((hit) => line(hit.title, "page", hit.artifact_id, hit.snippet)),
    ];
    return { content: [{ type: "text", text: lines.join("\n") }], details: { kind: "search", hits: [...threads, ...found] } };
  }

  return {
    /** @param {{ what?: string, search?: string, offset: number }} input */
    async read(input) {
      if (input.search) return search(input.search);
      const places = createPlaces(client);
      if (!input.what) return overview(places);
      const place = await places.look(input.what);
      switch (place.kind) {
        case "Thread": return thread(place.id, input.offset);
        case "Page": return page(place.id, place.rev);
        case "Channel": return channel(places, place.name, input.offset);
        case "Session": return { content: [{ type: "text", text: `${sessionLine(place.session)} is a session. Write to it with ${options.messageTool?.() ?? "message"}({ to: ${JSON.stringify(place.session.address)}, text }).` }], details: { kind: "session", session: place.session } };
        case "Yourself": return overview(places);
        default: throw new NameError(`"${flatText(input.what)}" is nothing to read.`);
      }
    },
  };
}
