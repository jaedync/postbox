// One Pi session in its own process, so that a test can kill it with SIGKILL.
// Usage: node session_process.mjs <options as JSON>. It prints one JSON line for each event.
import fs from "node:fs";
import registerPostboxExtension, { PostboxClient } from "../../src/index.mjs";

const { file, client: options } = JSON.parse(process.argv[2]);
const say = (data) => process.stdout.write(JSON.stringify(data) + "\n");
const [{ id: sessionId }, ...entries] = fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
const client = new PostboxClient({ ...options, env: {}, credentialsPath: null });
const hooks = {};
registerPostboxExtension({
  registerTool() {}, registerCommand() {},
  on: (name, hook) => { hooks[name] = hook; },
  appendEntry(customType, data) {
    const entry = { type: "custom", customType, data };
    entries.push(entry);
    fs.appendFileSync(file, JSON.stringify(entry) + "\n");
  },
  sendMessage(message) {
    hooks.context_with_system({ messages: [{ role: "custom", ...message }] });
    hooks.turn_end({ outcome: "completed" });
    for (const event of message.details.events) say({ text: event.text });
  },
}, { client, readTabLabel: async () => null, onError: (err) => say({ error: err.message }) });
await hooks.session_start({}, {
  mode: "rpc",
  cwd: options.cwd,
  sessionManager: {
    getSessionId: () => sessionId, getSessionFile: () => file, getSessionName: () => "Crash test",
    getBranch: () => entries, getEntries: () => entries,
  },
});
say({ peer: client.peer });
setInterval(() => {}, 60_000);
