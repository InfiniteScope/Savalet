// Native distribution only. No tag, upload, version edit, or updater metadata.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync, constants, copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const tools = join(root, "scripts/desktop");
const desktop = join(root, "apps/desktop");
const config = JSON.parse(readFileSync(join(desktop, "src-tauri/tauri.conf.json"), "utf8"));

export function distribution(platform, arch) {
  if (!["linux", "darwin"].includes(platform) || !["arm64", "x64"].includes(arch)) {
    throw Error("Use a native macOS or Linux machine (arm64/x64). On Windows use pnpm package:windows.");
  }
  const mac = platform === "darwin";
  const format = mac ? "dmg" : "deb";
  const filename = ["Savalet", config.version, mac ? "macOS" : "Linux", arch].join("-") + "." + format;
  return { mac, format, filename };
}

export function bundleOptions(mac, runtime, icons) {
  return {
    ...(mac ? { mainBinaryName: "Savalet" } : {}),
    bundle: {
      category: "Productivity",
      shortDescription: "Personal knowledge library and agent workspace",
      resources: { [runtime + "/"]: "runtime/" },
      icon: ["32x32.png", "128x128.png", "128x128@2x.png", ...(mac ? ["icon.icns"] : [])]
        .map(icon => join(icons, icon)),
      ...(mac ? { macOS: { minimumSystemVersion: "13.5" } } : {
        linux: { deb: { depends: ["libgtk-3-0", "libwebkit2gtk-4.1-0",
          "libayatana-appindicator3-1 | libappindicator3-1", "xdg-utils"] } },
      }),
    },
  };
}

function signHelpers(runtime) {
  const identity = process.env.APPLE_SIGNING_IDENTITY;
  if (!identity) {
    console.warn("Local build only. Use a Developer ID and notarization for public distribution.");
    return;
  }
  for (const file of readdirSync(runtime, { recursive: true })) {
    if (!["node", "savaletd"].includes(file) && !file.endsWith(".node")) continue;
    execFileSync("/usr/bin/codesign", ["--force", "--sign", identity,
      identity === "-" ? "--timestamp=none" : "--timestamp", "--options", "runtime",
      ...(file === "node" ? ["--entitlements", join(tools, "node-entitlements.plist")] : []),
      join(runtime, file)], { stdio: "inherit" });
  }
}

// The Tauri DMG bundler discards the intermediate .app. Verify what is on
// the image, and always detach it before the caller removes its scratch path.
export function extractInstaller(artifact, root) {
  const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: "inherit" });
  if (process.platform === "darwin") {
    const mount = join(root, "mounted");
    const app = join(root, "Savalet.app");
    mkdirSync(mount, { recursive: true });
    run("hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount, artifact);
    try {
      run("ditto", join(mount, "Savalet.app"), app);
    } finally {
      run("hdiutil", "detach", mount);
    }
    run("codesign", "--verify", "--deep", "--strict", app);
    return join(app, "Contents/Resources/runtime");
  }
  run("dpkg-deb", "--extract", artifact, root);
  return join(root, "usr/lib", config.productName, "runtime");
}

async function build() {
  const { mac, format, filename } = distribution(process.platform, process.arch);
  const output = join(root, "release", filename);
  if (existsSync(output) || existsSync(output + ".sha256")) throw Error("Already exists: " + output);
  const target = join(root, "target/desktop-build");
  mkdirSync(target, { recursive: true });
  // Isolate staging. An earlier package must never be picked as the current output.
  const scratch = mkdtempSync(join(target, "assemble-"));
  const runtime = join(scratch, "runtime");
  const icons = join(scratch, "icons");
  const overlay = join(scratch, "bundle.json");
  const cli = join(tools, "node_modules/@tauri-apps/cli/tauri.js");
  const bundle = join(target, "release/bundle");
  const run = (program, args, cwd = root) => execFileSync(program, args, {
    stdio: "inherit", cwd, env: { ...process.env, CARGO_TARGET_DIR: target },
  });
  try {
    if (!existsSync(cli)) run("npm", ["ci", "--prefix", tools, "--ignore-scripts", "--no-audit", "--no-fund"]);
    run("pnpm", ["build:web"]);
    run("cargo", ["build", "--locked", "--release", "-p", "savaletd"]);
    run(process.execPath, [join(tools, "stage.mjs"), runtime, config.identifier, join(target, "release/savaletd")]);
    run(process.execPath, [cli, "icon", join(root, "assets/brand/savalet-icon-light.svg"), "--output", icons], desktop);
    if (mac) signHelpers(runtime);
    writeFileSync(overlay, JSON.stringify(bundleOptions(mac, runtime, icons)));
    run(process.execPath, [cli, "build", "--ci", "--features", "packaged", "--bundles", format,
      "--config", overlay, "--", "--locked"], desktop);
    const matches = readdirSync(join(bundle, format)).filter(file =>
      file.endsWith("." + format) && file.includes("_" + config.version + "_"));
    if (matches.length !== 1) throw Error("Expected a single " + format + " for " + config.version);
    const artifact = join(bundle, format, matches[0]);
    if (mac) run("hdiutil", ["verify", artifact]);
    const installed = extractInstaller(artifact, join(scratch, "unpacked"));
    for (const exe of ["node", "savaletd", "bin/savalet"]) accessSync(join(installed, exe), constants.X_OK);
    for (const file of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md", "licenses/Rust.txt",
      "licenses/Node.txt", "licenses/Bergamot.md", "licenses/fonts-liberation_1.07.4.orig.tar.gz"]) {
      accessSync(join(installed, file), constants.R_OK);
    }
    run(join(installed, "node"), ["-e", "require('@napi-rs/canvas').createCanvas(1,1)"], installed);
    const hash = createHash("sha256");
    for await (const part of createReadStream(artifact)) hash.update(part);
    mkdirSync(join(root, "release"), { recursive: true });
    copyFileSync(artifact, output, constants.COPYFILE_EXCL);
    writeFileSync(output + ".sha256", hash.digest("hex") + "  " + filename + "\n", { flag: "wx" });
    console.log("Created " + output);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await build();
