// The Postbox extension in the real Pi program, with a log of its address and of the messages that the model got.
import fs from "node:fs";
import postboxPiExtension from "../../src/pi_extension.mjs";

const say = (data) => fs.appendFileSync(process.env.POSTBOX_TEST_LOG, JSON.stringify(data) + "\n");

export default function probe(pi) {
  say({ pid: process.pid }); // `pi` can be a script that starts Pi.
  const { client } = postboxPiExtension(pi, {
    readTabLabel: async () => null, onError: (err) => say({ error: err.message }),
  });
  const seen = new Set();
  let inTurn = [];
  let told = null;
  let timer;
  pi.on("session_start", (_event, { sessionManager }) => {
    for (const entry of sessionManager.getEntries()) seen.add(entry.details?.id);
    timer = setInterval(() => {
      if (client.window !== null && client.peer !== told) say({ peer: (told = client.peer) });
    }, 20);
  });
  pi.on("session_shutdown", () => clearInterval(timer));
  pi.on("context_with_system", ({ messages }) => {
    // A notice has no events.
    inTurn = messages.filter((m) => m.customType === "postbox-reply" && m.details.events && !seen.has(m.details.id));
  });
  pi.on("turn_end", ({ outcome }) => {
    if (outcome !== "completed") return;
    for (const { details } of inTurn) {
      seen.add(details.id);
      for (const event of details.events) say({ text: event.text });
    }
    inTurn = [];
  });
}
