// Injected into staged entry points only. Neither the current project nor its
// working directory should determine the data root when an external agent starts MCP.
import { join } from "node:path";
import { desktopDataParent } from "../../packages/contracts/src/desktop-paths.ts";

if (!process.env.SAVALET_HOME?.trim() && !process.env.SAVALET_CONFIG?.trim()) {
  process.env.SAVALET_HOME = join(desktopDataParent(), SAVALET_DESKTOP_IDENTIFIER);
}
