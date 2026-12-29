import { execFileSync } from "node:child_process";
import { randomInt, X509Certificate } from "node:crypto";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Approval } from "./http.ts";
import { PeerError, type Access } from "./library.ts";

// A native sync listener is explicitly enabled on one local adapter only.
// Never expose the browser app, owner daemon or a wildcard listener here.
export function checkHost(host: string) {
  if (!isIPv4(host) || !/^(?:127\.0\.0\.1$|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host)
    || !Object.values(networkInterfaces()).some(list => list?.some(n => n.address === host)))
    throw new Error("Use 127.0.0.1 or the private IPv4 address of one local network adapter.");
  return host;
}

function openssl() {
  if (process.platform === "win32") {
    // Git for Windows often ships OpenSSL outside PATH.
    for (const dir of (process.env.PATH ?? "").split(";")) {
      if (!/[/\\]Git[/\\](cmd|bin)\\?$/i.test(dir)) continue;
      const exe = join(dir, "..", "usr", "bin", "openssl.exe");
      if (existsSync(exe)) return exe;
    }
  }
  return "openssl";
}

// Keep the key in memory. Each new process needs a fresh out-of-band invite.
// No trust-on-first-use and no disabling verification of system HTTPS requests.
export function ephemeralIdentity(host: string) {
  checkHost(host);
  let output: string;
  try {
    output = execFileSync(openssl(), ["req", "-new", "-x509", "-nodes", "-newkey", "ec",
      "-pkeyopt", "ec_paramgen_curve:P-256", "-days", "7", "-keyout", "-", "-out", "-",
      "-subj", "/CN=Savalet", "-addext", "subjectAltName=IP:" + host, "-addext", "basicConstraints=critical,CA:FALSE"],
      { encoding: "utf8", timeout: 15000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    throw new Error("OpenSSL 1.1.1+ required. Install OpenSSL or Git for Windows and retry.");
  }
  const key = output.match(/-----BEGIN (?:EC )?PRIVATE KEY-----[\s\S]+?-----END (?:EC )?PRIVATE KEY-----/)?.[0];
  const cert = output.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)?.[0];
  if (!cert || !key) throw new Error("Failed to create temporary certificate.");
  const pin = new X509Certificate(cert).fingerprint256.replaceAll(":", "").toLowerCase();
  return { key, cert, pin };
}

export function ownerApproval(log: (message: string) => void, timeout = 45_000) {
  let pending: { id: string; finish: (access?: Access) => void } | undefined;
  const approve: Approval = (name, response) => new Promise<Access>((resolve, reject) => {
    if (pending) return reject(new PeerError(409, "pair_busy"));
    const id = String(randomInt(100000, 1000000));
    const timer = setTimeout(() => finish(), timeout);
    const closed = () => finish();
    function finish(access?: Access) {
      if (pending?.finish !== finish) return;
      clearTimeout(timer);
      response.off("close", closed);
      pending = undefined;
      if (access) resolve(access);
      else reject(new PeerError(403, "denied"));
    }
    pending = { id, finish };
    response.once("close", closed);
    log("设备申请配对 Device request " + JSON.stringify(name) + " · " + id +
      "\n只读 Read only: allow " + id + "   允许追加 Read and append: allow " + id + " append   拒绝 Deny: deny " + id);
  });
  return {
    approve,
    cancel: () => pending?.finish(),
    answer(command: string, args: string) {
      if (!pending || (command !== "allow" && command !== "deny")) return false;
      if (args === pending.id) pending.finish(command === "allow" ? "read" : undefined);
      else if (command === "allow" && args === pending.id + " append") pending.finish("append");
      else return false;
      return true;
    },
  };
}
