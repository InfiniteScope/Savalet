import { lstatSync, realpathSync, watch, type FSWatcher } from "node:fs";
import { opendir } from "node:fs/promises";
import { join, relative, sep, parse } from "node:path";
import type { HistorySource } from "@savalet/contracts/agent-clients";
import { historyLayout, matchesHistoryPath } from "./agent-history-registry.mjs";

// Standalone workbenches do not have a Rust supervisor. Watch only reviewed
// roots. Never walk up to ~ when a client has not created its records yet.
export function watchHistory(home: string, source: HistorySource, bases: readonly string[],
  change: (path?: string[]) => void, retry: (rescan: boolean) => void) {
  const spec = historyLayout(source);
  const watchers: FSWatcher[] = [];
  let stopped = false;
  const close = () => {
    stopped = true;
    for (const handle of watchers.splice(0)) handle.close();
  };
  const directory = (path: string) => {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink() && !relative(path, realpathSync(path));
  };
  const lost = (rescan = false) => {
    if (stopped) return;
    close();
    retry(rescan);
  };
  const native = process.platform === "win32" || process.platform === "darwin";
  const install = async (path: string, prefix: string[]) => {
    if (stopped || !directory(path)) return;
    if (watchers.length >= 512) throw Error("watch limit");
    const handle = watch(path, { persistent: false, recursive: native && !!spec.dirs.length }, (event, name) => {
      if (stopped) return;
      if (!name) return lost(true);
      const parts = [...prefix, ...name.split(sep)];
      if (spec.companion && parts.length === spec.dirs.length + 1 &&
          (name.endsWith(".json") || matchesHistoryPath(spec, parts))) change();
      else if (matchesHistoryPath(spec, parts)) change(parts);
      else if (event === "rename" && parts.length <= spec.dirs.length &&
          parts.every((segment, i) => spec.dirs[i]!.test(segment))) lost(true);
    });
    watchers.push(handle);
    handle.on("error", () => lost());
    // On Linux avoid a generic recursive walk through symlinks or unrelated subtrees.
    const filter = spec.dirs[prefix.length];
    if (native || !filter) return;
    const dir = await opendir(path);
    let seen = 0;
    for await (const item of dir) {
      if (stopped) break;
      if (++seen > 2048) throw Error("directory limit");
      if (item.isDirectory() && filter.test(item.name)) await install(join(path, item.name), [...prefix, item.name]);
    }
  };
  try {
    let found = false;
    for (const base of bases) {
      try {
        const root = realpathSync(home);
        let path = relative(root, base).split(sep)[0] === ".." || parse(root).root !== parse(base).root
          ? parse(base).root : root;
        for (const name of relative(path, base).split(sep)) {
          path = join(path, name);
          if (!directory(path)) throw Error("Invalid history location");
        }
        found = true;
        // Exhausted watch limits fall back to scheduled checks. Never spin on ENOSPC.
        void install(path, []).catch(() => lost());
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    if (!found) { close(); return; }
    return close;
  } catch { close(); return; }
}
