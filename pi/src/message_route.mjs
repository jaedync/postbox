/**
 * One `message` tool in a session, also when another extension owns one (pi-extras has `message` for its subagents).
 * Two events on Pi's bus connect them. Both are synchronous, so the answer is there when `emit` returns:
 *
 *   "message:route"  { routes: [], listening }   A host asks who else takes messages. Each route adds
 *                                      { name, to, send({ to, text }, { extra }), find(name) }: `to` tells its targets in
 *                                      words, `send` resolves to { text, details } or rejects with a text for the agent,
 *                                      and `find` resolves to the exact addresses that a plain name has here.
 *                                      `listening: false`: the run, such as a subagent, receives no messages.
 *   "message:host"   { host: null }    Postbox asks if a host is there. A host that takes routes writes its name in `host`.
 *
 * Without a host, Postbox has the tool itself. A `message` tool of an extension that knows neither event stays as it is.
 */
export const ROUTE_EVENT = "message:route";
export const HOST_EVENT = "message:host";
const FALLBACK_NAME = "postbox_message";

/** The places that `to` takes, in words. The hub lets only a session that has an address message another one. */
export const messageTargets = (listening) => `${listening ? 'another session by its name ("mira", "dev-33") or address, ' : ""}a "#channel" to start a topic there, or a thread (ID or link). A list such as ["#infra", "mira"] posts there and wakes the sessions`;

/**
 * Pi ends the listener when it unloads the extension.
 * @param {any} pi
 * @param {(name?: string) => any} makeTool
 * @param {{ send: Function, find: Function }} mailbox
 * @returns {{ add: (ctx: any) => void, name: () => string }} `add` gives the session its tool, one time. Call it before a
 *   run and not at the start of the session: an extension that loads after this one adds its own `message` there, and Pi
 *   keeps the first one. `name` is the tool that takes the names of Postbox here, for the texts that tell how to answer.
 */
export function shareMessageTool(pi, makeTool, mailbox) {
  pi.events?.on?.(ROUTE_EVENT, (request) => {
    if (Array.isArray(request?.routes)) request.routes.push({ name: "postbox", to: messageTargets(request.listening !== false), send: mailbox.send, find: mailbox.find });
  });
  let chosen = null;
  const choose = () => {
    const asked = { host: null };
    pi.events?.emit?.(HOST_EVENT, asked);
    const taken = !asked.host && (pi.getAllTools?.() ?? []).some((tool) => tool?.name === "message");
    return { host: asked.host, name: taken ? FALLBACK_NAME : "message" };
  };
  return {
    name: () => (chosen ?? choose()).name,
    add(ctx) {
      if (chosen) return;
      chosen = choose();
      if (chosen.host) return;
      const other = chosen.name === FALLBACK_NAME;
      if (other) ctx?.ui?.notify?.(`Another extension has a tool with the name message. The one of Postbox is ${FALLBACK_NAME}.`, "info");
      pi.registerTool(makeTool(other ? FALLBACK_NAME : undefined));
    },
  };
}
