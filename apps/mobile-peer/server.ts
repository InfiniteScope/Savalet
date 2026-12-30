import { once } from "node:events";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { artifactDirectory } from "../../scripts/artifacts.mjs";
import { mobileHandler } from "../server/src/mobile/http.ts";
import { openLibrary, PeerError } from "../server/src/mobile/library.ts";
import { checkHost, ephemeralIdentity, ownerApproval } from "./secure.ts";

const { values } = parseArgs({ options: {
  port: { type: "string", default: "8789" },
  memory: { type: "boolean" },
  origin: { type: "string" },
  secure: { type: "boolean" },
  host: { type: "string", default: "127.0.0.1" },
  workspace: { type: "string" },
} });
if (values.workspace !== undefined && (!values.secure || !values.workspace.trim()))
  throw new Error("Local excerpts require --secure --memory --workspace <workspace_id>");
if (values.secure && (values.origin || !values.memory)) throw new Error("Native mode requires --memory and no --origin");
if (!values.secure && values.host !== "127.0.0.1") throw new Error("The web demo is loopback only");
const host = checkHost(values.host);
const identity = values.secure ? ephemeralIdentity(host) : undefined;
const owner = ownerApproval(console.log);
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
const limits = { requestTimeout: 15_000, headersTimeout: 10_000, connectionsCheckingInterval: 2_000 };
const server = identity
  ? createTlsServer({ ...limits, cert: identity.cert, key: identity.key, minVersion: "TLSv1.2", handshakeTimeout: 8000 },
    mobileHandler(library, () => origin, owner.approve))
  : createServer(limits, mobileHandler(library, () => origin));
server.maxConnections = 32;
server.listen(Number(values.port), host);
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw new Error("Missing loopback address");
const local = new URL((identity ? "https://" : "http://") + host + ":" + address.port).origin;
origin = external?.origin ?? local;
const code = () => {
  owner.cancel();
  const single = library.issueCode();
  console.log(identity ? "Savalet invitation (5 min): " + [origin, identity.pin, single].join("|") : "Pair code: " + single);
};
console.log("Savalet Mobile Alpha " + origin);
code();
console.log(identity
  ? "仅发给自己的手机。请求到达后 45 秒内在这里确认。共享整个临时库，授权至退出或最多 7 天。\nSend only to your phone. Approve within 45s. All test notes until exit or 7 days."
  : "One use, 5 minutes. Grants 7 days of read and append access to ALL demo notes.");
console.log((identity ? "Non-sensitive test data only." : "Synthetic data only.") +
  " Listening on " + local + " / " + (values.memory ? "memory" : "artifacts/tests/mobile-peer/alpha.sqlite"));
console.log("code | cancel | devices | revoke <deviceId> | add <text> | list | export <noteId> | import sample-<name>.md | quit");
const excerpts = values.workspace
  ? (await import("./excerpt.ts")).excerptApproval(values.workspace, library.add)
  : undefined;
if (excerpts) console.log("仅电脑本机操作 · find <query> | share <id> | discard · 只分享经预览的非敏感测试摘录，所有已配对设备均可读取。");

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", async line => {
  const [command, ...rest] = line.trim().split(" ");
  const value = rest.join(" ");
  try {
    switch (command) {
      case "find":
      case "share":
      case "discard":
        if (!excerpts) return console.error("Start native mode with --workspace <workspace_id> first.");
        console.log(await excerpts(command, value));
        break;
      case "code": code(); break;
      case "cancel": owner.cancel(); library.cancelCode(); console.log("Pairing code disabled"); break;
      case "allow":
      case "deny":
        console.log(owner.answer(command, value) ? "Decision received" : "Check request ID and permission");
        break;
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
  // A launcher may keep its end of the pipe open after sending quit.
  process.stdin.unref?.();
  void excerpts?.("discard", "");
  owner.cancel();
  server.close(() => library.close());
  server.closeAllConnections();
});
