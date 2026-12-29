import { once } from "node:events";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { artifactDirectory } from "../../scripts/artifacts.mjs";
import { mobileHandler } from "./http.ts";
import { openLibrary, PeerError } from "./library.ts";

const { values } = parseArgs({ options: {
  port: { type: "string", default: "8789" },
  memory: { type: "boolean" },
  origin: { type: "string" },
} });
if (!/^\d{1,5}$/.test(values.port) || Number(values.port) > 65535) throw new Error("Expected --port 0..65535");
const external = values.origin === undefined ? undefined : new URL(values.origin);
if (external && (external.protocol !== "https:" || external.origin !== values.origin)) {
  throw new Error("Expected --origin https://host with no credentials, path or trailing slash");
}

function demoDirectory() {
  return artifactDirectory("tests", "mobile-peer");
}
function regularFile(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error("Expected one local file.");
  return entry;
}
function databasePath() {
  const path = join(demoDirectory(), "alpha.sqlite");
  for (const suffix of ["", "-journal", "-wal", "-shm"]) regularFile(path + suffix);
  return path;
}
function importNote(name: string) {
  if (!/^sample-[A-Za-z0-9_-]{1,60}\.md$/.test(name)) throw new Error("Invalid sample name");
  const path = join(demoDirectory(), name);
  const entry = regularFile(path);
  if (!entry || entry.size > 32 * 1024) throw new Error("Expected a small Markdown sample");
  const handle = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(handle);
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== entry.ino || opened.dev !== entry.dev
        || opened.size !== entry.size) throw new Error("Sample changed while opening");
    return library.add(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(handle)));
  } finally {
    closeSync(handle);
  }
}
function exportNote(id: string) {
  const text = library.read(id);
  if (!text) throw new Error("Unknown note");
  const name = "sample-" + crypto.randomUUID() + ".md";
  writeFileSync(join(demoDirectory(), name), text, { flag: "wx", mode: 0o600 });
  return name;
}

const library = openLibrary(values.memory ? ":memory:" : databasePath());
let origin = "";
const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, connectionsCheckingInterval: 2_000 },
  mobileHandler(library, () => origin));
server.maxConnections = 32;
server.listen(Number(values.port), "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw new Error("Missing loopback address");
const local = "http://127.0.0.1:" + address.port;
origin = external?.origin ?? local;
const code = () => console.log("Pair code: " + library.issueCode());
console.log("Savalet Mobile Alpha " + origin);
code();
console.log("One use, 5 minutes. Grants 7 days of read and append access to ALL demo notes.");
console.log("Synthetic data only. Listening on " + local + " / " + (values.memory ? "memory" : "artifacts/tests/mobile-peer/alpha.sqlite"));
console.log("code | cancel | devices | revoke <deviceId> | add <text> | list | export <noteId> | import sample-<name>.md | quit");

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", line => {
  const [command, ...rest] = line.trim().split(" ");
  const value = rest.join(" ");
  try {
    switch (command) {
      case "code": code(); break;
      case "cancel": library.cancelCode(); console.log("Pairing code disabled"); break;
      case "devices": console.log(JSON.stringify(library.devices())); break;
      case "revoke": console.log(library.revokeDevice(value) ? "Revoked" : "Device not found"); break;
      case "add": console.log("Added " + library.add(value)); break;
      case "list": console.log(JSON.stringify(library.list())); break;
      case "export": console.log("Exported " + exportNote(value)); break;
      case "import": console.log("Added " + importNote(value)); break;
      case "quit": input.close(); break;
      default: console.log("Unknown command");
    }
  } catch (error) {
    console.error(error instanceof PeerError ? error.message : "Failed. Check the command, file or local storage and try again.");
  }
});
input.on("close", () => {
  server.close(() => library.close());
  server.closeAllConnections();
});
