// Benchmark only. The harness supplies a fresh certificate/key on stdin.
import { once } from "node:events";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { artifactDirectory } from "../../../scripts/artifacts.mjs";
import { mobileHandler } from "../../server/src/mobile/http.ts";
import { openLibrary } from "../../server/src/mobile/library.ts";

if (dirname(tmpdir()) !== artifactDirectory("tests")) throw new Error("Run through scripts/run-check.mjs");
const input = createInterface({ input: process.stdin });
const [line] = await once(input, "line");
const { cert, key } = JSON.parse(line);
const library = openLibrary(join(tmpdir(), "transport.sqlite"));
let origin = "";
const server = createServer({ cert, key, minVersion: "TLSv1.3" }, mobileHandler(library, () => origin));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw new Error("Expected TCP");
origin = "https://127.0.0.1:" + address.port;
console.log(JSON.stringify({ port: address.port, code: library.issueCode() }));
input.on("close", () => {
  server.close(() => library.close());
  server.closeAllConnections();
});
