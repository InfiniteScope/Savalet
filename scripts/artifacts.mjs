import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

// Resolve from the checkout even when pnpm runs a script from a package directory.
export function artifactDirectory(...parts) {
  let dir = root;
  for (const part of ["artifacts", ...parts]) {
    if (!/^[a-z0-9-]+$/.test(part)) throw new Error("Invalid artifact directory");
    dir = join(dir, part);
    mkdirSync(dir, { recursive: true });
    if (!lstatSync(dir).isDirectory()) throw new Error("Expected a local artifact directory: " + dir);
  }
  return dir;
}

export function nativeTarget(name) {
  return artifactDirectory("build", "native", name);
}

export function withTemp(env, dir = artifactDirectory("tmp")) {
  return { ...env, TMPDIR: dir, TEMP: dir, TMP: dir };
}
