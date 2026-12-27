import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

declare const SAVALET_DESKTOP_IDENTIFIER: string;

const file = "workbench-instance.json";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export interface Instance { port: number; instance: string }

// Same single-instance data root as the desktop lock. Do not publish secrets,
// accept URLs from disk, or follow a pre-existing file when writing the hint.
export function publishDesktop(home: string, port: number, instance: string) {
  if (!uuid.test(instance)) return;
  const target = join(home, file);
  const temp = target + "." + randomUUID();
  writeFileSync(temp, JSON.stringify({ port, instance }), { flag: "wx", mode: 0o600 });
  renameSync(temp, target);
}

export function readDesktop(home: string): Instance {
  const target = join(home, file);
  const stat = lstatSync(target);
  if (stat.isFile() && stat.size <= 256 &&
      (!process.getuid || (stat.uid === process.getuid() && !(stat.mode & 0o077)))) {
    const { port, instance } = JSON.parse(readFileSync(target, "utf8"));
    if (Number.isInteger(port) && port > 0 && port <= 65535 && typeof instance === "string" && uuid.test(instance)) {
      return { port, instance };
    }
  }
  throw new Error("Invalid desktop instance");
}

// Never discover using process.cwd(), project settings, SAVALET_HOME or .env.
// Only packaged entry points have a compile-time desktop identifier.
export async function installedDesktop(): Promise<Instance | undefined> {
  if (typeof SAVALET_DESKTOP_IDENTIFIER === "undefined") return;
  const { desktopDataParent } = await import("@savalet/contracts/desktop-paths");
  return readDesktop(join(desktopDataParent(), SAVALET_DESKTOP_IDENTIFIER));
}
