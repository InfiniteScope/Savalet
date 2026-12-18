// Check both minisign signatures against the committed public key before exporting the release.
// Clients independently verify downloads with the native Tauri updater.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { strict as assert } from "node:assert";

const [installer, pubkey, version] = process.argv.slice(2);
const decode = file => Buffer.from(readFileSync(file, "utf8").trim(), "base64").toString().trim().split(/\r?\n/);
const publicPacket = Buffer.from(decode(pubkey)[1], "base64");
const [, encoded, trusted, binding] = decode(installer + ".sig");
const packet = Buffer.from(encoded, "base64");
assert.equal(publicPacket.length, 42);
assert.equal(packet.length, 74);
assert.equal(packet.toString("ascii", 0, 2), "ED");
assert.deepEqual(publicPacket.subarray(2, 10), packet.subarray(2, 10), "Unexpected signing key");
assert.ok(trusted.startsWith("trusted comment: "));
const comment = trusted.slice("trusted comment: ".length);
assert.ok(comment.split("\t").includes("version:" + version), "Wrong signed version");
assert.ok(comment.split("\t").includes("file:" + basename(installer)), "Wrong signed file");
const key = createPublicKey({ format: "jwk", key: {
  kty: "OKP", crv: "Ed25519", x: publicPacket.subarray(10).toString("base64url"),
} });
const signature = packet.subarray(10);
const digest = createHash("blake2b512").update(readFileSync(installer)).digest();
assert.ok(verify(null, digest, key, signature), "Installer signature mismatch");
assert.ok(verify(null, Buffer.concat([signature, Buffer.from(comment)]), key, Buffer.from(binding, "base64")),
  "Signed version mismatch");
