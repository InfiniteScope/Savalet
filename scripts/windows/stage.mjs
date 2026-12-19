// Stage an allowlist into a new directory. Never copy the repository or a user's data.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const destination = resolve(process.argv[2]);
const identity = process.argv[3];
if (!/^[a-z0-9.-]+$/.test(identity) || existsSync(destination)) throw Error("Expected an identifier and fresh stage path");
if (process.platform !== "win32" || process.arch !== "x64" || !process.version.startsWith("v24.")) {
  throw Error("Use Windows x64 with Node.js 24");
}
mkdirSync(destination, { recursive: true });
function copy(from, to = from) {
  cpSync(from, join(destination, to), { recursive: true, dereference: true, filter: path => !path.endsWith(".map") });
}
copy(process.execPath, "node.exe");
copy("target/windows-engine/release/savaletd.exe", "savaletd.exe");
copy("apps/web-console/dist", "dist");
copy("apps/server/src/pdf-worker.mjs", "scripts/pdf-worker.mjs");
copy("apps/server/src/translation-worker.mjs", "scripts/translation-worker.mjs");
copy("apps/server/src/translation-terms.mjs", "scripts/translation-terms.mjs");
copy("apps/server/src/vendor/bergamot-translator.cjs", "scripts/vendor/bergamot-translator.cjs");
copy("docs/translation-notices.md", "licenses/Bergamot.md");
copy("config/policy.default.yaml");
copy("skills/savalet-context/SKILL.md");
const nodeLicense = join("target", "windows-engine", "node-" + process.version + ".LICENSE");
if (!existsSync(nodeLicense)) {
  const data = execFileSync("curl.exe", ["--fail", "--silent", "--show-error", "--max-time", "60",
    "https://raw.githubusercontent.com/nodejs/node/" + process.version + "/LICENSE"]);
  if (!data.toString().includes("Node.js is licensed")) throw Error("Missing Node license");
  writeFileSync(nodeLicense, data);
}
copy(nodeLicense, "licenses/Node.txt");

const require = createRequire(import.meta.url);
const pdf = realpathSync("apps/server/node_modules/pdfjs-dist");
const canvas = dirname(require.resolve("@napi-rs/canvas", { paths: [pdf] }));
const native = dirname(require.resolve("@napi-rs/canvas-win32-x64-msvc", { paths: [canvas] }));
for (const file of ["package.json", "LICENSE", "cmaps", "standard_fonts", "iccs", "wasm",
  "legacy/build/pdf.mjs", "legacy/build/pdf.worker.mjs"]) {
  copy(join(pdf, file), join("node_modules/pdfjs-dist", file));
}
for (const dir of [canvas, native]) {
  for (const file of readdirSync(dir).filter(name => /(\.node|\.js|package\.json|LICENSE)$/.test(name))) {
    copy(join(dir, file), join("node_modules/@napi-rs", dir.split(/[\\/]/).at(-1), file));
  }
}

const result = await build({
  entryPoints: {
    "scripts/start-local": "scripts/start-local.mjs",
    "apps/mcp-server/src/main": "apps/mcp-server/src/main.ts",
    "apps/cli/src/main": "apps/cli/src/main.ts",
  },
  outdir: destination, outExtension: { ".js": ".mjs" }, platform: "node", target: "node24",
  format: "esm", bundle: true, minify: true, legalComments: "eof", metafile: true,
  banner: { js: [
    "import {createRequire as __create} from 'node:module';const require=__create(import.meta.url);",
    "process.env.SAVALET_HOME ??= require('node:path').join(process.env.LOCALAPPDATA, '" + identity + "');",
  ].join("\n") },
});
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
writeFileSync(join(destination, "bin/savalet.cmd"),
  '@echo off\r\n"%~dp0..\\node.exe" "%~dp0..\\apps\\cli\\src\\main.mjs" %*\r\n');
for (const file of readdirSync(destination, { recursive: true })) {
  if (/(^|[\\/])(\.env.*|\.savalet|savalet\.local\.yaml|.*\.sqlite.*|.*\.key|.*\.map)$/i.test(file)) {
    throw Error("Unexpected private or debug file in staged runtime");
  }
}
