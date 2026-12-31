// A client whose hub is a few maps, with the refusals of the real hub that the three tools must handle:
// a claim only from waiting_agent, ask_human only by the owner of the lease, and 404 for unknown IDs.
import { PostboxHttpError } from "../../src/client.mjs";

const refuse = (status, body) => { throw new PostboxHttpError(status, body); };
export const uuid = (n) => `01a28000-0000-7000-8000-${String(n).padStart(12, "0")}`;

export const PEERS = [
  { address: "pi-dev-0001@op", name: "pi-dev-0001", machine: "op", handle: "dev-1", label: "me", status: "online", cwd: "/home/u/dev/postbox" },
  { address: "pi-infra-0002@op", name: "pi-infra-0002", machine: "op", handle: "dev-2", label: "mira", status: "online", cwd: "/home/u/dev/infra" },
  { address: "pi-dev-0003@op", name: "pi-dev-0003", machine: "op", handle: "dev-3", label: "dev", status: "online", cwd: "/home/u/dev" },
  { address: "pi-dev-0004@op", name: "pi-dev-0004", machine: "op", handle: "dev-4", label: "dev", status: "stale", cwd: "/home/u/dev" },
  { address: "pi-site-0005@someones-macbook-pro.local", name: "pi-site-0005", machine: "someones-macbook-pro.local", handle: "dev-5", label: "mira", status: "online", cwd: "/Users/u/site" },
  { address: "pi-old-0006@op", name: "pi-old-0006", machine: "op", handle: "dev-6", label: "otto", status: "offline", cwd: "/home/u/dev/old" },
];

export function memoryClient({ peers = PEERS, channels = ["infra", "postbox"], me = PEERS[0] } = {}) {
  let ids = 0;
  const calls = [];
  const threads = new Map();
  const artifacts = new Map();
  const placements = {};
  const asks = new Map();
  const log = (name, ...args) => calls.push([name, ...args]);
  const threadOf = (id) => threads.get(id) ?? refuse(404, "thread not found");
  const addThread = (fields) => {
    const thread = { id: uuid(++ids), slug: "s", title: "T", record: { state: { phase: "waiting_agent" }, approval: { pending: false } }, message_count: 0, updated_at: ids, messages: [], ...fields };
    threads.set(thread.id, thread);
    return thread;
  };
  return {
    calls, threads, artifacts, placements, asks, addThread,
    baseUrl: "https://hub.example",
    principal: me.address,
    peer: me.address,
    handle: me.handle,
    close() {},
    names: () => calls.map(([name]) => name),
    async whoami() { return { handle: me.handle, principal_id: me.address }; },
    async listPeers() { log("listPeers"); return peers; },
    async send(args) { log("send", args); return { message_id: "m1" }; },
    async reply(args) {
      log("reply", args);
      if (!asks.has(args.askId)) refuse(404, "ask not found");
      asks.delete(args.askId);
      return { message_id: "r1" };
    },
    async listThreads({ phase } = {}) { log("listThreads"); return [...threads.values()].filter((t) => !phase || t.record.state.phase === phase); },
    async getThread(id) { log("getThread", id); return threadOf(id); },
    async listMessages(id) { return threadOf(id).messages; },
    async listThreadArtifacts(id) { return [...artifacts.values()].map((a) => a.artifact).filter((a) => a.thread_id === id); },
    async createThread({ slug, title }) { log("createThread", { slug, title }); return addThread({ slug, title }); },
    async startThreadIn(channel, { slug, title, inbox }) {
      log("startThreadIn", channel, { slug, title, inbox });
      if (!channels.includes(channel)) refuse(404, "channel not found");
      const thread = addThread({ slug, title, ...(inbox && { record: { state: { phase: "inbox" }, approval: { pending: false } } }) });
      placements[thread.id] = channel;
      return thread;
    },
    async postMessage(id, body) {
      log("postMessage", id, body);
      const thread = threadOf(id);
      const message = { id: `p${++ids}`, thread_id: id, kind: body.kind, body: body.body, via: "agent", author_handle: me.handle };
      thread.messages.push(message);
      const known = (name) => peers.find((p) => [p.address, p.name, p.handle, p.label].includes(name));
      return { ...message, notified: (body.wake ?? []).map(known).filter(Boolean).map((p) => ({ notify_peer: p.address })),
        not_woken: (body.wake ?? []).filter((name) => !known(name)).map((name) => ({ name, reason: "unknown" })) };
    },
    async sendCommand(id, { action }) {
      log("sendCommand", id, action);
      const thread = threadOf(id);
      const { state, approval } = thread.record;
      const mine = state.phase === "working" && state.owner === me.address;
      if (action === "claim" && state.phase === "waiting_agent") Object.assign(thread, { owner_handle: me.handle, record: { state: { phase: "working", owner: me.address }, approval } });
      else if (action === "renew" && mine) return {};
      else if (action === "ask_human" && mine) thread.record = { state: { phase: "inbox" }, approval: { pending: true } };
      else refuse(409, "invalid transition");
      return { next: thread.record };
    },
    async claimThread(id) {
      return this.sendCommand(id, { action: "claim" }).catch(() => this.sendCommand(id, { action: "renew" }));
    },
    async publishArtifact(args) {
      log("publishArtifact", args);
      if (args.threadId) threadOf(args.threadId);
      const before = args.artifactId ? artifacts.get(args.artifactId) : null;
      const thread_id = args.threadId ?? before?.artifact.thread_id ?? (args.createThread ? addThread({ title: args.title, record: { state: { phase: args.initialPhase ?? "waiting_agent" }, approval: { pending: false } } }).id : null);
      const id = args.artifactId ?? uuid(++ids);
      const rev = (before?.revision.rev ?? 0) + 1;
      const saved = { artifact: { id, title: args.title, kind: args.kind, thread_id, current_rev: rev }, revision: { rev, title: args.title, body_text: args.body, payload: args.payload } };
      artifacts.set(id, saved);
      return { ...saved, event_seq: 40 };
    },
    async publishPaths(args) {
      log("publishPaths", args);
      const id = uuid(++ids);
      return { result: { artifact: { id, title: args.title ?? "report", kind: args.kind ?? "files", thread_id: args.fields.thread_id ?? null, current_rev: 1 }, revision: { rev: 1 }, event_seq: 41 }, warnings: ["style.css is missing"] };
    },
    async getArtifact(id) { log("getArtifact", id); return artifacts.get(id) ?? refuse(404, "artifact not found"); },
    async getArtifactAnswers() { return refuse(404, "no answers"); },
    async search(query) { log("search", query); return [...threads.values()].filter((t) => query.split(" OR ").some((q) => t.title.includes(q.replaceAll('"', "")))).map((t) => ({ thread_id: t.id, title: t.title, snippet: "s" })); },
    async httpJson(method, route, body) {
      log("httpJson", method, route.split("?")[0], body);
      if (route === "/api/channels") return { channels: channels.map((name) => ({ name, state: "active" })), placements };
      if (route.startsWith("/api/artifacts?")) return { hits: [], has_more: false };
      const place = /^\/api\/threads\/([^/]+)\/channel$/.exec(route);
      if (place && method === "PUT") {
        if (!channels.includes(body.channel)) refuse(404, "channel not found");
        placements[place[1]] = body.channel;
        return { channel: body.channel };
      }
      return refuse(404, "no route");
    },
  };
}
