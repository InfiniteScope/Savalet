// Stage an allowlist into a new directory. Never copy the repository or a user's data.
import { fontSource, rustLicenses } from "./licenses.mjs";
import { artifactDirectory } from "../artifacts.mjs";
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

if (!process.argv[2]) throw Error("Expected fresh staging path");
const destination = resolve(process.argv[2]);
const identity = process.argv[3];
if (!identity || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(identity) || existsSync(destination)) {
  throw Error("Expected an identifier and fresh stage path");
}
const windows = process.platform === "win32";
const supported = { win32: ["x64"], darwin: ["arm64", "x64"], linux: ["arm64", "x64"] };
if (!supported[process.platform]?.includes(process.arch) || !process.version.startsWith("v24.")) {
  throw Error("Use Node.js 24 on Windows x64, macOS or Linux x64/arm64");
}
const engine = process.argv[4];
if (!engine || !existsSync(engine)) throw Error("Missing savaletd executable: " + engine);
const node = windows ? "node.exe" : "node";
const daemon = windows ? "savaletd.exe" : "savaletd";
mkdirSync(destination, { recursive: true });
function copy(from, to = from) {
  cpSync(from, join(destination, to), { recursive: true, dereference: true, filter: path => !path.endsWith(".map") });
}
copy(process.execPath, node);
copy(engine, daemon);
if (!windows) {
  chmodSync(join(destination, node), 0o755);
  chmodSync(join(destination, daemon), 0o755);
}
copy("apps/web-console/dist", "dist");
copy("apps/server/src/pdf-worker.mjs", "scripts/pdf-worker.mjs");
copy("apps/server/src/local-extract.mjs", "scripts/local-extract.mjs");
copy("apps/server/src/translation-worker.mjs", "scripts/translation-worker.mjs");
copy("apps/server/src/translation-terms.mjs", "scripts/translation-terms.mjs");
copy("apps/server/src/vendor/bergamot-translator.cjs", "scripts/vendor/bergamot-translator.cjs");
copy("docs/translation-notices.md", "licenses/Bergamot.md");
copy("config/policy.default.yaml");
copy("skills/savalet-context/SKILL.md");
const nodeLicense = join(artifactDirectory("build", "licenses"), "node-" + process.version + ".LICENSE");
if (!existsSync(nodeLicense)) {
  const data = execFileSync(windows ? "curl.exe" : "curl", ["--fail", "--silent", "--show-error", "--max-time", "60",
    "https://raw.githubusercontent.com/nodejs/node/" + process.version + "/LICENSE"]);
  if (!data.toString().includes("Node.js is licensed")) throw Error("Missing Node license");
  writeFileSync(nodeLicense, data);
}
copy(nodeLicense, "licenses/Node.txt");
for (const name of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"]) copy(name);
rustLicenses(join(destination, "licenses"));
fontSource(join(destination, "licenses"));

const require = createRequire(import.meta.url);
const pdf = realpathSync("apps/server/node_modules/pdfjs-dist");
const canvas = dirname(require.resolve("@napi-rs/canvas", { paths: [pdf] }));
const abi = windows ? "-msvc" : process.platform === "linux" ? "-gnu" : "";
const binding = "@napi-rs/canvas-" + process.platform + "-" + process.arch + abi;
const native = dirname(require.resolve(binding, { paths: [canvas] }));
for (const file of ["package.json", "LICENSE", "cmaps", "standard_fonts", "iccs", "wasm",
  "legacy/build/pdf.mjs", "legacy/build/pdf.worker.mjs"]) {
  copy(join(pdf, file), join("node_modules/pdfjs-dist", file));
}
for (const dir of [canvas, native]) {
  for (const file of readdirSync(dir).filter(name => /(\.node|\.js|package\.json|LICENSE|sbom\.cdx\.json)$/.test(name))) {
    copy(join(dir, file), join("node_modules/@napi-rs", dir.split(/[\\/]/).at(-1), file));
  }
}

const result = await build({
  entryPoints: {
    "scripts/start-local": "scripts/start-local.mjs",
    "scripts/agent-learning-worker": "apps/server/src/agent-learning-worker.mjs",
    "apps/mcp-server/src/main": "apps/mcp-server/src/main.ts",
    "apps/cli/src/main": "apps/cli/src/main.ts",
  },
  outdir: destination, outExtension: { ".js": ".mjs" }, platform: "node", target: "node24",
  format: "esm", bundle: true, minify: true, legalComments: "eof", metafile: true, write: false,
  // The UMD wrapper passes require as a parameter. Its relative impl/*
  // imports would otherwise be looked up next to the staged launcher.
  alias: { "jsonc-parser": realpathSync("apps/server/node_modules/jsonc-parser/lib/esm/main.js") },
  inject: ["scripts/desktop/runtime-home.mjs"],
  define: { SAVALET_DESKTOP_IDENTIFIER: JSON.stringify(identity) },
  banner: { js: "import {createRequire as __create} from 'node:module';const require=__create(import.meta.url);" },
});
// The build helper can be running at low integrity on Windows. Let the same
// process that created the fresh stage write the bundle, without changing ACLs.
for (const file of result.outputFiles) {
  mkdirSync(dirname(file.path), { recursive: true });
  writeFileSync(file.path, file.contents, { flag: "wx" });
}
const noticed = new Set();
function includeNotices(dir, dependencies = false) {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const name = pkg.name + "@" + pkg.version;
  if (noticed.has(name) || pkg.name.startsWith("@savalet/")) return;
  noticed.add(name);
  for (const file of readdirSync(dir).filter(f => /^(LICENSE|NOTICE|COPYING)(\..*)?$/i.test(f))) {
    copy(join(dir, file), join("licenses", name, file));
  }
  if (dependencies) {
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      const dependency = resolve(dir, pkg.name.startsWith("@") ? "../.." : "..", dep);
      if (existsSync(join(dependency, "package.json"))) includeNotices(realpathSync(dependency), true);
    }
  }
}
const web = JSON.parse(readFileSync("apps/web-console/package.json", "utf8"));
for (const name of Object.keys(web.dependencies)) {
  includeNotices(realpathSync(join("apps/web-console/node_modules", name)), true);
}
for (const input of Object.keys(result.metafile.inputs)) {
  const index = input.lastIndexOf("node_modules/");
  if (index < 0) continue;
  const name = input.slice(index + 13).match(/^(?:@[^/]+\/)?[^/]+/)[0];
  const dir = input.slice(0, index + 13) + name;
  if (existsSync(join(dir, "package.json"))) includeNotices(dir);
}
mkdirSync(join(destination, "bin"));
if (windows) writeFileSync(join(destination, "bin/savalet.cmd"),
  '@echo off\r\n"%~dp0..\\node.exe" "%~dp0..\\apps\\cli\\src\\main.mjs" %*\r\n');
else writeFileSync(join(destination, "bin/savalet"), [
  "#!/bin/sh",
  "set -eu",
  'root=$(CDPATH= cd -P "$(dirname "$0")/.." && pwd)',
  'exec "$root/node" "$root/apps/cli/src/main.mjs" "$@"',
  "",
].join("\n"), { mode: 0o755 });
for (const file of readdirSync(destination, { recursive: true })) {
  if (/(^|[\\/])(\.env.*|\.savalet|savalet\.local\.yaml|.*\.sqlite.*|.*\.key|.*\.map)$/i.test(file)) {
    throw Error("Unexpected private or debug file in staged runtime");
  }
}
