/**
 * One `message` tool in a session, also when another extension has one for its own agents (pi-extras has it for
 * subagents). That extension is the host: it keeps the tool, and gives this route the names that it does not know.
 * Two events on Pi's extension bus connect them. Both are synchronous, so the answer is there when `emit` returns:
 *
 *   "message:route"  { routes: [] }    A host asks who else takes messages. Each route adds itself.
 *   "message:host"   { host: null }    A route asks if the session has a host. The host writes its name.
 *
 * A route has `name`, `to` (text for the parameter "to"), and `send({ to, text }, { extra })`, which resolves to
 * `{ text, details }` or rejects with a text for the agent. `extra` are names of the host, for the list of near names.
 */
export const ROUTE_EVENT = "message:route";
export const HOST_EVENT = "message:host";
const FALLBACK_NAME = "postbox_message";

export const ROUTE_TARGETS = 'another session ("mira", "dev-33", "mira@mac"), a "#channel" to start a topic there, or a thread (ID, link or title). A list such as ["#infra", "mira"] posts there and wakes the sessions';

/**
 * @param {any} pi
 * @param {(name?: string) => any} makeTool
 * @param {{ send: (input: { to: string | string[], text: string }, context?: { extra?: string[] }) => Promise<{ text: string, details: unknown }> }} mailbox
 */
export function shareMessageTool(pi, makeTool, mailbox) {
  const route = { name: "postbox", to: ROUTE_TARGETS, send: mailbox.send };
  let registered = false;
  const listen = () => pi.events?.on?.(ROUTE_EVENT, (request) => {
    if (Array.isArray(request?.routes)) request.routes.push(route);
  }) ?? null;
  let stop = listen();
  return {
    /** At the start of a session: every extension has loaded then, so a host can answer. */
    register(ctx) {
      stop ??= listen();
      if (registered) return;
      const asked = { host: null };
      pi.events?.emit?.(HOST_EVENT, asked);
      if (asked.host) return;
      registered = true;
      const taken = pi.getAllTools?.().some((tool) => tool.name === "message") === true;
      if (taken) ctx?.ui?.notify?.(`Another extension has a tool with the name message. The one of Postbox is ${FALLBACK_NAME}.`, "info");
      pi.registerTool(makeTool(taken ? FALLBACK_NAME : undefined));
    },
    stop() {
      stop?.();
      stop = null;
    },
  };
}
