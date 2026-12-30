import assert from "node:assert/strict";
import { registerHooks } from "node:module";

export const base = new URL("../../plugins/antigravity/mcp/", import.meta.url);

// Keep observation in this module instance. The installed plugins export only
// the public phase. Timer substitution is local to one handler, never to HTTP.
export async function observe({ clock = false } = {}) {
  const entry = new URL(clock ? "server.mjs?clock" : "server.mjs?live", base);
  const hook = registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (url !== entry.href) return result;
      let source = Buffer.from(result.source).toString();
      function insert(anchor, addition) {
        assert.equal(source.split(anchor).length, 2, "Review observation point: " + anchor);
        source = source.replace(anchor, anchor + addition);
      }
      insert("handleMessage.shutdown = shutdown;",
        "handleMessage.inspect = () => ({ session, inflightConn, lastConn, reconnectTimer });");
      if (clock) {
        insert("function createMcpRequestHandler(options = {}) {",
          "const { setTimeout, clearTimeout, setInterval, clearInterval } = options.clock;");
        insert("session.registration = next;", "options.trace.transition(next.phase);");
        const wait = "const conn = await ensureConn(lastConn === null);\n      if (preparing())";
        assert.equal(source.split(wait).length, 2);
        source = source.replace(wait, "options.trace.background();" + wait);
      }
      return { ...result, source };
    },
  });
  try { return await import(entry); } finally { hook.deregister(); }
}

export const init = { jsonrpc: "2.0", method: "initialize", id: 1 };
export const identity = {
  peer: "reader", harness: "fixture", displayName: "Reader", model: "fixture",
  env: {}, parentCmdlines: [],
};
