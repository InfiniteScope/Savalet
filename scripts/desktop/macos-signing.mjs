import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const entitlements = fileURLToPath(new URL("node-entitlements.plist", import.meta.url));

function run(program, ...args) {
  if (args[0] === "notarytool") console.log("Submitting to Apple for notarization: " + args[2]);
  return execFileSync(program, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

export function signingOptions(mode, env = process.env, execute = run) {
  // Opt-in beta packages must never carry a personal development identity.
  if (mode === "adhoc-beta") return { identity: "-" };
  const keychain = () => execute("/usr/bin/security", "find-identity", "-v", "-p", "codesigning");
  if (mode === "local") {
    const identity = env.APPLE_DEVELOPMENT_IDENTITY?.trim().toUpperCase();
    if (!identity) return { identity: "-" };
    if (!/^[A-F0-9]{40}$/.test(identity) || !keychain().includes(identity + ' "Apple Development: ')) {
      throw Error("APPLE_DEVELOPMENT_IDENTITY must be the fingerprint of an Apple Development identity in Keychain.");
    }
    return { identity };
  }
  if (mode !== "release") throw Error("Unknown macOS signing mode");
  const identity = env.APPLE_SIGNING_IDENTITY?.trim();
  const team = identity?.match(/^Developer ID Application: .+ \(([A-Z0-9]{10})\)$/)?.[1];
  const profile = env.APPLE_NOTARY_PROFILE?.trim();
  if (!team || !profile) {
    throw Error("Distribution requires APPLE_SIGNING_IDENTITY (full Developer ID Application name) " +
      "and APPLE_NOTARY_PROFILE (notarytool Keychain profile). Use pnpm package:mac:local for local testing.");
  }
  if (!keychain().includes('"' + identity + '"')) throw Error("Developer ID Application identity not found in Keychain.");
  return { identity, team, profile };
}

function helpers(app) {
  const runtime = join(app, "Contents/Resources/runtime");
  const modules = readdirSync(runtime, { recursive: true }).filter(file => file.endsWith(".node"));
  if (!modules.length) throw Error("Missing native Node module in Savalet.app");
  return ["node", "savaletd", ...modules].map(file => join(runtime, file));
}

function verify(file, signing, extra = [], execute = run) {
  const requirements = signing.team ? [
    "anchor apple generic", "certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
    'certificate leaf[subject.OU] = "' + signing.team + '"',
  ] : signing.identity === "-" ? [] : ['certificate leaf = H"' + signing.identity + '"'];
  if (basename(file) === "node") requirements.push('entitlement["com.apple.security.cs.allow-jit"] exists');
  execute("/usr/bin/codesign", "--verify", "--strict", ...extra,
    ...(requirements.length ? ["-R=" + requirements.join(" and ")] : []), file);
}

// Code under Resources is sealed as data by the outer signature. Check each
// executable separately, including on the pristine copy taken from the DMG.
function verifyApp(app, signing, execute) {
  for (const file of helpers(app)) verify(file, signing, [], execute);
  verify(app, signing, ["--deep"], execute);
}

function notarize(archive, target, profile, execute) {
  const result = JSON.parse(execute("/usr/bin/xcrun", "notarytool", "submit", archive,
    "--keychain-profile", profile, "--wait", "--output-format", "json"));
  if (result.status !== "Accepted") {
    throw Error("Apple notarization failed (" + result.status + "). Check xcrun notarytool log " +
      result.id + " --keychain-profile " + profile);
  }
  execute("/usr/bin/xcrun", "stapler", "staple", target);
  execute("/usr/bin/xcrun", "stapler", "validate", target);
}

// Staple the app before imaging so its ticket survives a standalone copy,
// even if a tool mounts the DMG without going through Finder.
export function createDmg(app, scratch, filename, signing, execute = run) {
  const { identity, profile } = signing;
  const sign = ["--force", "--sign", identity, profile ? "--timestamp" : "--timestamp=none"];
  for (const file of [...helpers(app), app]) {
    // Ad hoc identities have no Team ID. On macOS 26 a hardened ad hoc
    // Node cannot dlopen even our own ad hoc canvas binding. Scope the
    // development exception to this process, never to certificate builds.
    const node = basename(file) === "node";
    const options = node && identity === "-" ? [] : ["--options", "runtime"];
    execute("/usr/bin/codesign", ...sign, ...options, ...(node ? ["--entitlements", entitlements] : []), file);
  }
  verifyApp(app, signing, execute);
  if (profile) {
    const archive = join(scratch, "Savalet.zip");
    execute("/usr/bin/ditto", "-c", "-k", "--keepParent", app, archive);
    notarize(archive, app, profile, execute);
  }
  const source = join(scratch, "image");
  const image = join(scratch, filename);
  mkdirSync(source);
  execute("/usr/bin/ditto", app, join(source, "Savalet.app"));
  execute("/bin/ln", "-s", "/Applications", join(source, "Applications"));
  execute("/usr/bin/hdiutil", "create", "-volname", "Savalet", "-srcfolder", source,
    "-fs", "HFS+", "-format", "UDZO", image);
  execute("/usr/bin/codesign", ...sign, image);
  if (profile) notarize(image, image, profile, execute);
  verify(image, signing, [], execute);
  execute("/usr/bin/hdiutil", "verify", image);
  return image;
}

export function assessDistribution(image, app, signing, execute = run) {
  verifyApp(app, signing, execute);
  if (!signing.profile) return;
  execute("/usr/bin/xcrun", "stapler", "validate", app);
  execute("/usr/sbin/spctl", "--assess", "--type", "open", "--context", "context:primary-signature", "-vv", image);
  execute("/usr/sbin/spctl", "--assess", "--type", "execute", "-vv", app);
}
