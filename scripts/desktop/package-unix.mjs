// No tags, releases or updater edits. Only macOS distribution submits to Apple.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync, constants, copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { nativeTarget, withTemp } from "../artifacts.mjs";
import { assessDistribution, createDmg, signingOptions } from "./macos-signing.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const tools = join(root, "scripts/desktop");
const desktop = join(root, "apps/desktop");
const config = JSON.parse(readFileSync(join(desktop, "src-tauri/tauri.conf.json"), "utf8"));

export function distribution(platform, arch, mode = "release") {
  if (!["linux", "darwin"].includes(platform) || !["arm64", "x64"].includes(arch)) {
    throw Error("Use a native macOS or Linux machine (arm64/x64). On Windows use pnpm package:windows.");
  }
  const mac = platform === "darwin";
  if (!["release", "local", "adhoc-beta"].includes(mode)) throw Error("Unknown packaging mode");
  if (!mac && mode !== "release") throw Error("Local and ad hoc beta modes require macOS");
  const format = mac ? "dmg" : "deb";
  const name = ["Savalet", config.version, mac ? "macOS" : "Linux", arch].join("-");
  const filename = name + (mode === "local" ? "-local" : "") + "." + format;
  const directory = { release: "release", local: "target/desktop-test", "adhoc-beta": "target/macos-beta" }[mode];
  return { mac, format, filename, directory };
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

// Verify what is on the image and always detach before removing the scratch path.
export function extractInstaller(artifact, root, signing) {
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
    assessDistribution(artifact, app, signing);
    return join(app, "Contents/Resources/runtime");
  }
  run("dpkg-deb", "--extract", artifact, root);
  return join(root, "usr/lib", config.productName, "runtime");
}

async function build() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || !["--local", "--adhoc-beta"].includes(args[0]))) {
    throw Error("Expected either --local or --adhoc-beta, or no flags for a release");
  }
  const mode = args[0]?.slice(2) ?? "release";
  const local = mode === "local";
  const { mac, format, filename, directory } = distribution(process.platform, process.arch, mode);
  const signing = mac && signingOptions(mode);
  if (local) console.warn("Local macOS test build only. No Developer ID or Apple notarization.");
  if (mode === "adhoc-beta") console.warn("Ad hoc macOS beta. No Developer ID or Apple notarization. Disclose this in the release notes.");
  const output = join(root, directory, filename);
  if (!local && (existsSync(output) || existsSync(output + ".sha256"))) throw Error("Already exists: " + output);
  const target = nativeTarget("desktop");
  // Isolate staging. An earlier package must never be picked as the current output.
  const scratch = mkdtempSync(join(target, "assemble-"));
  const runtime = join(scratch, "runtime");
  const icons = join(scratch, "icons");
  const overlay = join(scratch, "bundle.json");
  const cli = join(tools, "node_modules/@tauri-apps/cli/tauri.js");
  const bundle = join(target, "release/bundle");
  const env = withTemp({ ...process.env, CARGO_TARGET_DIR: target });
  // Signing is handled after bundling. Don't pass Apple credentials into build tools or the app.
  for (const key of Object.keys(env)) if (key.startsWith("APPLE_")) delete env[key];
  const run = (program, args, cwd = root) => execFileSync(program, args, {
    stdio: "inherit", cwd, env,
  });
  try {
    if (!existsSync(cli)) run("npm", ["ci", "--prefix", tools, "--ignore-scripts", "--no-audit", "--no-fund"]);
    run("pnpm", ["build:web"]);
    run("cargo", ["build", "--locked", "--release", "-p", "savaletd"]);
    run(process.execPath, [join(tools, "stage.mjs"), runtime, config.identifier, join(target, "release/savaletd")]);
    run(process.execPath, [cli, "icon", join(root, "assets/brand/savalet-icon-light.svg"), "--output", icons], desktop);
    writeFileSync(overlay, JSON.stringify(bundleOptions(mac, runtime, icons)));
    const bundles = mac ? ["app", "--no-sign"] : [format];
    run(process.execPath, [cli, "build", "--ci", "--features", "packaged", "--bundles", ...bundles,
      "--config", overlay, "--", "--locked"], desktop);
    let artifact;
    if (mac) {
      artifact = createDmg(join(bundle, "macos/Savalet.app"), scratch, filename, signing);
    } else {
      const matches = readdirSync(join(bundle, format)).filter(file =>
        file.endsWith("." + format) && file.includes("_" + config.version + "_"));
      if (matches.length !== 1) throw Error("Expected a single " + format + " for " + config.version);
      artifact = join(bundle, format, matches[0]);
    }
    const installed = extractInstaller(artifact, join(scratch, "unpacked"), signing);
    for (const exe of ["node", "savaletd", "bin/savalet"]) accessSync(join(installed, exe), constants.X_OK);
    for (const file of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md", "licenses/Rust.txt",
      "licenses/Node.txt", "licenses/Bergamot.md", "licenses/fonts-liberation_1.07.4.orig.tar.gz"]) {
      accessSync(join(installed, file), constants.R_OK);
    }
    run(join(installed, "node"), ["-e", "require('@napi-rs/canvas').createCanvas(1,1)"], installed);
    const hash = createHash("sha256");
    for await (const part of createReadStream(artifact)) hash.update(part);
    mkdirSync(join(root, directory), { recursive: true });
    const checksum = hash.digest("hex") + "  " + filename + "\n";
    if (local) {
      // Replace only disposable test outputs, after the new image passes verification.
      writeFileSync(artifact + ".sha256", checksum, { flag: "wx" });
      renameSync(artifact, output);
      renameSync(artifact + ".sha256", output + ".sha256");
    } else {
      copyFileSync(artifact, output, constants.COPYFILE_EXCL);
      writeFileSync(output + ".sha256", checksum, { flag: "wx" });
    }
    console.log("Created " + output);
    if (local) console.log("Open the locally built app: " + join(bundle, "macos/Savalet.app"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await build();
