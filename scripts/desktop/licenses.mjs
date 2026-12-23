// Resolve normal dependencies for the actual native target. Build-only crates
// and proc macros do not belong in the distributed Rust runtime inventory.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { artifactDirectory } from "../artifacts.mjs";

const text = file => readFileSync(file, "utf8").trim();

function licenseFiles(pkg, dir) {
  const files = readdirSync(dir, { withFileTypes: true }).filter(entry =>
    entry.isFile() && /^(LICEN[CS]E|COPYING|NOTICE|COPYRIGHT|UNLICENSE|PATENTS)/i.test(entry.name))
    .map(entry => join(dir, entry.name)).sort();
  if (files.length) return files;
  // Several monorepos publish crates without the repository-level license.
  if (pkg.license?.includes("Apache-2.0") && pkg.name === "libappindicator-sys") return ["LICENSE"];
  const fallback = /^(objc2($|-)|block2$|dispatch2$)/.test(pkg.name) ? "objc2" :
    pkg.name === "webview2-com-sys" ? "webview2-com" : pkg.name;
  const file = join("scripts/desktop/notices", fallback + ".txt");
  if (!existsSync(file)) throw Error("Missing license for " + pkg.name + " " + pkg.version);
  return [file];
}

export function rustLicenses(out) {
  const target = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (\S+)/m)[1];
  const packages = new Map();
  for (const manifest of ["Cargo.toml", "apps/desktop/src-tauri/Cargo.toml"]) {
    const args = ["--locked", "--manifest-path", manifest];
    if (manifest.startsWith("apps/")) args.push("--features", "packaged");
    const run = (...command) => execFileSync("cargo", [...command, ...args], {
      encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    });
    const { packages: metadata } = JSON.parse(run("metadata", "--format-version", "1", "--filter-platform", target));
    const names = new Set(run("tree", "--target", target, "--edges", "normal,no-proc-macro",
      "--prefix", "none", "--format", "{p}").split(/\r?\n/).map(line => line.replace(/ \(\*\)$/, "")));
    for (const pkg of metadata) {
      const id = pkg.name + " v" + pkg.version;
      if (pkg.source && names.has(id)) packages.set(id, pkg);
    }
  }
  if (!packages.size) throw Error("Missing Cargo dependency inventory");
  const licenses = new Map();
  const lines = ["Rust runtime dependencies for " + target, ""];
  for (const [id, pkg] of [...packages].sort(([a], [b]) => a.localeCompare(b, "en"))) {
    lines.push(id + "   " + pkg.license + "   https://crates.io/crates/" + pkg.name + "/" + pkg.version);
    const dir = dirname(pkg.manifest_path);
    if (pkg.license === "MPL-2.0") {
      const dest = join(out, pkg.name + "-" + pkg.version);
      cpSync(dir, dest, { recursive: true, filter: file => !file.endsWith(".cargo-ok") });
    }
    for (const file of licenseFiles(pkg, dir)) {
      const body = text(file);
      if (!licenses.has(body)) licenses.set(body, new Set());
      licenses.get(body).add(id);
    }
  }
  for (const [body, crates] of licenses) lines.push("", "----", [...crates].join(", "), "", body);
  writeFileSync(join(out, "Rust.txt"), lines.join("\n") + "\n");
}

export function fontSource(out) {
  // The version shipped by PDF.js uses the older GPLv2 + font exception.
  const name = "fonts-liberation_1.07.4.orig.tar.gz";
  const file = join(artifactDirectory("build", "licenses"), name);
  const sha = "ad98b7498dc2992f7f0868f79b65ce4a720a3acdb63ab3f1f1cb6881117a5406";
  const valid = data => createHash("sha256").update(data).digest("hex") === sha;
  let source = existsSync(file) && readFileSync(file);
  if (!source || !valid(source)) {
    source = execFileSync(process.platform === "win32" ? "curl.exe" : "curl",
      ["-fsSL", "--retry", "2", "--max-time", "90",
        "https://archive.debian.org/debian/pool/main/f/fonts-liberation/" + name], { maxBuffer: 4 * 1024 * 1024 });
    if (!valid(source)) throw Error("Liberation source checksum mismatch");
    writeFileSync(file, source);
  }
  writeFileSync(join(out, name), source);
}
