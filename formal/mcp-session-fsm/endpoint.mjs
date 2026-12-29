// Isolate concurrent Quint conversions without modifying the shared fv runner.
import { once } from "node:events";
import { createServer } from "node:net";

if (process.argv[2] === "verify") {
  const server = createServer().listen(0, "localhost");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  process.argv.push("--server-endpoint=localhost:" + port);
}
