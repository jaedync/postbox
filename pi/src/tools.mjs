/**
 * The tools that an agent sees: `message`, `postbox_read` and `publish`. The work is in mailbox.mjs, reader.mjs and
 * publisher.mjs. The tools of earlier versions answer with the tool to use now, and cost no prompt text.
 */
import { messageTargets } from "./message_route.mjs";
import { createPublisher } from "./publisher.mjs";
import { createReader } from "./reader.mjs";
import { toolRenderers } from "./tool_rows.mjs";

export class ToolValidationError extends Error {
  /**
   * @param {string} toolName
   * @param {string} message
   */
  constructor(toolName, message) {
    super(`${toolName}: ${message}`);
    this.name = "ToolValidationError";
    this.toolName = toolName;
    this.code = "validation_error";
  }
}

const isText = (value) => typeof value === "string" && value.trim() !== "";
const texts = (value) => (Array.isArray(value) ? value.length > 0 && value.every(isText) : isText(value));

/** An optional text field: models send "" and null for a field that they do not use. */
function optionalText(toolName, params, field) {
  const value = params[field];
  if (value === undefined || value === null || value === "") return undefined;
  if (!isText(value)) throw new ToolValidationError(toolName, `"${field}" must be a text`);
  return value;
}

const VALIDATORS = {
  message(name, p) {
    if (!texts(p.to)) throw new ToolValidationError(name, '"to" must be a name, or a list of names');
    if (!isText(p.text)) throw new ToolValidationError(name, '"text" must have the message');
    return { to: p.to, text: p.text };
  },
  postbox_read(name, p) {
    // The arguments of earlier versions: notes and older messages still name them.
    const old = optionalText(name, p, "thread_id") ?? optionalText(name, p, "artifact_id");
    const what = optionalText(name, p, "what") ?? (old && Number.isSafeInteger(p.rev) ? `${old}?rev=${p.rev}` : old);
    const search = optionalText(name, p, "search");
    if (what && search) throw new ToolValidationError(name, 'give "what" or "search", not both');
    const offset = p.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new ToolValidationError(name, '"offset" must be 0 or a positive integer');
    return { what, search, offset };
  },
  publish(name, p) {
    if (p.path !== undefined && p.path !== null && p.path !== "" && !texts(p.path)) throw new ToolValidationError(name, '"path" must be a file, a folder or a list of them');
    const paths = texts(p.path) ? [p.path].flat() : undefined;
    const text = optionalText(name, p, "text");
    const fields = p.fields === null || (Array.isArray(p.fields) && !p.fields.length) ? undefined : p.fields;
    if (fields !== undefined && !Array.isArray(fields)) throw new ToolValidationError(name, '"fields" must be a list of questions, such as [{ label: "Ship it?", options: ["Yes", "No"] }]');
    if (!paths && !text && fields === undefined) throw new ToolValidationError(name, 'give "text", "path" or "fields"');
    if (paths && text) throw new ToolValidationError(name, 'give "text" or "path", not both');
    if (paths && fields !== undefined) throw new ToolValidationError(name, 'a form takes its context from "text". Publish the file first, and put its link in that text');
    return { title: optionalText(name, p, "title"), text, paths, fields, to: optionalText(name, p, "to"), update: optionalText(name, p, "update") };
  },
};

/**
 * Validate the parameters of a tool. Throws `ToolValidationError` on invalid input.
 * @param {"message" | "postbox_read" | "publish"} toolName
 * @param {unknown} params
 */
export function validateToolParams(toolName, params) {
  if (!Object.hasOwn(VALIDATORS, toolName)) throw new ToolValidationError(toolName, "unknown Postbox tool");
  if (!params || typeof params !== "object" || Array.isArray(params)) throw new ToolValidationError(toolName, "parameters must be an object");
  return VALIDATORS[toolName](toolName, params);
}

/** What the tools of earlier versions became. Notes, checklists and other agents still name them. */
export const RETIRED_TOOLS = Object.freeze({
  postbox_ask: "message({ to, text }). The answer comes to you as a message, so go on or end your turn",
  postbox_reply: 'message({ to: "ask:<ask id>", text })',
  postbox_post: 'message({ to, text }): "to" is the ID of a thread, or a "#channel" for a new thread',
  postbox_handoff: 'message({ to: ["<thread ID>", name], text }), which wakes that agent on the thread',
  postbox_claim: 'message({ to: "take:<thread ID>", text }). A thread that was handed to you needs only a message',
  postbox_settle: "not necessary: say the result with message({ to: \"<thread ID>\", text }). A person closes the thread",
  postbox_snooze: "not for agents: a person snoozes a thread in the web app",
  postbox_subscribe: "not necessary: the answers on your threads and pages come to you as messages",
  postbox_subscribe_reply: "not necessary: answers come to you as messages, also when you are idle",
  postbox_react: 'message({ to: "<thread ID>", text })',
  postbox_mark_read: "not necessary",
  postbox_peers: "not necessary: message({ to, text }) takes a plain name, and a wrong name gives the names near it. postbox_read() lists the sessions",
  postbox_status: "postbox_read()",
  postbox_whoami: "postbox_read()",
  postbox_search: "postbox_read({ search })",
  postbox_publish: "publish({ title, text | path, fields, to, update })",
  postbox_ask_human: 'publish({ title, text, fields: [{ label, options }] }). The answers come to you as a message',
});

const MESSAGE_TOOL = {
  name: "message",
  label: "Message",
};

const messageTexts = (listening) => ({
  description: listening
    ? "Send a message to another agent session, a thread or a channel, by its name. " +
      "An answer comes back to you as a message, also when you are idle: go on with your work or end your turn, and do not wait or poll for it."
    : "Send a message to a thread or a channel, by its name. This run cannot receive an answer.",
  parameters: {
    type: "object",
    properties: {
      to: {
        anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
        description: `${messageTargets(listening).replace(/^./, (first) => first.toUpperCase())}.`,
      },
      text: { type: "string", description: "The message, in Markdown. Its reader has not seen your work." },
    },
    required: ["to", "text"],
  },
});

const READ_TOOL = {
  name: "postbox_read",
  label: "Read Postbox",
  description:
    "Read a thread, a page or a channel of Postbox, or search all of them. Without arguments it gives your name, the sessions, the channels and the threads that wait for an agent. " +
    "A page is saved to a local file, and its images come back as images.",
  parameters: {
    type: "object",
    properties: {
      what: { type: "string", description: 'A thread (ID, link or title), a page (ID or link) or a "#channel".' },
      search: { type: "string", description: "Words to find in threads, messages and pages." },
      offset: { type: "integer", minimum: 0, description: "For older entries, as the result says." },
    },
  },
};

const PUBLISH_TOOL = {
  name: "publish",
  label: "Publish",
  description:
    "Publish a page, files or a form, and get its link. For words to agents or a channel, use message. " +
    "With \"fields\" it asks the owner: use this for each question or approval. " +
    "Answers and comments come back to you as messages, also when you are idle: go on with other work or end your turn, and do not wait or poll.",
  parameters: {
    type: "object",
    properties: {
      title: { type: "string" },
      text: { type: "string", description: "The page: Markdown, HTML or a diff. For a form, the context of the questions." },
      path: {
        anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
        description: "Instead of text: a file, a folder or a list of files. A page takes the local files that it refers to with it.",
      },
      fields: {
        type: "array",
        description: "The questions of a form.",
        items: {
          type: "object",
          properties: {
            label: { type: "string", description: "The question." },
            type: { type: "string", enum: ["choice", "multi", "scale", "text", "confirm"], description: 'Default: choice with options, else text. For an approval use "confirm": a yes to any other type approves nothing.' },
            options: { type: "array", items: { type: "string" } },
            description: { type: "string" },
            min: { type: "integer" },
            max: { type: "integer" },
            required: { type: "boolean" },
          },
          required: ["label"],
        },
      },
      to: { type: "string", description: 'A "#channel", a thread (ID or link), or a session that gets the link. Default: the channel of this project. "none": only a link.' },
      update: { type: "string", description: "The page to replace (ID or link). Its link stays the same." },
    },
  },
};

function errorResult(err) {
  const code = typeof err?.code === "string" ? err.code : typeof err?.status === "number" ? `http_${err.status}` : "postbox_error";
  const message = err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: "text", text: message }], details: { ok: false, code, message } };
}

const textResult = ({ text, details }) => ({ content: [{ type: "text", text }], details });

function defineTool(def, directory, handler) {
  return {
    ...def,
    ...toolRenderers(def.name, { directory }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      try {
        return await handler(validateToolParams(def.name, params), ctx);
      } catch (err) {
        return errorResult(err);
      }
    },
  };
}

/**
 * The `message` tool on its own, for a session where no other extension has a tool with this name.
 * @param {ReturnType<typeof import("./mailbox.mjs").createMailbox>} mailbox
 * @param {{ directory?: any, name?: string, listening?: boolean }} [options]
 */
export function createMessageTool(mailbox, options = {}) {
  const tool = defineTool({ ...MESSAGE_TOOL, ...messageTexts(options.listening !== false) }, options.directory ?? null, async (input) => textResult(await mailbox.send(input)));
  return options.name ? { ...tool, name: options.name, description: `${tool.description} Use it also where a text of Postbox says message(…).` } : tool;
}

/** `deferred`: a script can call it, and no prompt lists it. */
const unlisted = (tool) => ({ ...tool, exposure: "deferred", defaultActive: false });

/**
 * The direct send of earlier versions, unchanged: `to` goes to the hub as it is, and names one session. Programs make it
 * their only way to send, and such a message must never become a post that others can read.
 */
const directSend = (client) => ({
  name: "postbox_send",
  label: "Send peer message",
  description: "Send a message to one session, by its address. The tool message also takes the other names of a session.",
  parameters: {
    type: "object",
    properties: { to: { type: "string" }, text: { type: "string" }, from: { type: "string" }, thread_id: { type: "string" } },
    required: ["to", "text"],
  },
  async execute(_id, params) {
    try {
      const { to, text } = params ?? {};
      if (!isText(to) || !isText(text)) throw new ToolValidationError("postbox_send", '"to" and "text" must be texts');
      const sent = await client.send({ to, text, from: optionalText("postbox_send", params, "from"), threadId: optionalText("postbox_send", params, "thread_id") });
      return textResult({ text: sent.note ?? `Sent message ${sent.message_id ?? ""} to ${to}.`, details: sent });
    } catch (err) {
      return errorResult(err);
    }
  },
});

/** The tools of earlier versions: `postbox_send`, and for each other one a pointer to the tool to use now. */
export function createRetiredTools(client, { messageTool = () => "message" } = {}) {
  const pointers = Object.entries(RETIRED_TOOLS).map(([name, now]) => {
    const text = now.startsWith("not ") ? `${name} is ${now}.` : `${name} is now ${now}.`;
    return {
      name,
      label: name,
      description: text,
      parameters: { type: "object", properties: {}, additionalProperties: true },
      execute: async () => errorResult(Object.assign(new Error(text.replaceAll("message({", `${messageTool()}({`)), { code: "retired_tool" })),
    };
  });
  return [directSend(client), ...pointers].map(unlisted);
}

/**
 * The Postbox tools of a session, without `message`, which can belong to another extension (message_route.mjs).
 * @param {any} client
 * @param {{ directory?: any, subscribeReply?: (watch: any) => unknown, listening?: () => boolean, messageTool?: () => string, channelOf?: (cwd: string) => Promise<string | null>,
 *   attachmentsDir?: string }} [options]
 */
export function createPostboxTools(client, options = {}) {
  const directory = options.directory ?? null;
  const reader = createReader(client, options);
  const publisher = createPublisher(client, options);
  return [
    defineTool(READ_TOOL, directory, (input) => reader.read(input)),
    defineTool(PUBLISH_TOOL, directory, async (input, ctx) => textResult(await publisher.publish(input, { cwd: typeof ctx?.cwd === "string" ? ctx.cwd : undefined }))),
  ];
}
