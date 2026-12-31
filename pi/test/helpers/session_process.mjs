// One window of a Pi session in its own process, so that a test can kill it with SIGKILL. This is a small
// stand-in for Pi; pi_probe.mjs does the same in the real program.
// Usage: node session_process.mjs <options as JSON>. It writes one JSON line for each event to options.log.
import fs from "node:fs";
import registerPostboxExtension, { PostboxClient } from "../../src/index.mjs";

const { file, log, client: options } = JSON.parse(process.argv[2]);
const say = (data) => fs.appendFileSync(log, JSON.stringify(data) + "\n");
// A cut last line of a killed process is no entry. Pi skips it too.
const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((line) => {
  try { return [JSON.parse(line)]; } catch (err) { if (err instanceof SyntaxError) return []; throw err; }
});
const [{ id: sessionId }, ...entries] = lines;
const byId = new Map(entries.map((e) => [e.id, e]));
let leaf = entries.at(-1)?.id ?? null;
const branch = () => {
  const path = [];
  for (let e = byId.get(leaf); e; e = byId.get(e.parentId)) path.unshift(e);
  return path;
};
const client = new PostboxClient({ ...options, env: {}, credentialsPath: null });
const hooks = {};
registerPostboxExtension({
  registerTool() {}, registerCommand() {},
  on: (name, hook) => { hooks[name] = hook; },
  appendEntry(customType, data) {
    const entry = { type: "custom", customType, data, id: crypto.randomUUID(), parentId: leaf };
    entries.push(entry);
    byId.set(entry.id, entry);
    leaf = entry.id;
    fs.appendFileSync(file, JSON.stringify(entry) + "\n");
  },
  sendMessage(message) {
    hooks.context_with_system({ messages: [{ role: "custom", ...message }] });
    hooks.turn_end({ outcome: "completed" });
    // A test can end this process as soon as the log has the text. The session file must know the message before that.
    for (const event of message.details.events ?? [{ text: message.content }]) say({ text: event.text });
  },
}, { client, readTabLabel: async () => null, onError: (err) => say({ error: err.message }) });
await hooks.session_start({}, {
  mode: "rpc",
  cwd: options.cwd,
  sessionManager: {
    getSessionId: () => sessionId, getSessionFile: () => file, getSessionName: () => "Test",
    getBranch: branch, getEntries: () => [...entries],
  },
});
const tellAddress = () => {
  if (client.window) say({ peer: client.peer });
};
tellAddress();
let told = client.peer;
setInterval(() => {
  if (client.peer !== told) { told = client.peer; tellAddress(); }
}, 20);
process.on("SIGTERM", async () => {
  await hooks.session_shutdown({ reason: "quit" });
  process.exit(0);
});
