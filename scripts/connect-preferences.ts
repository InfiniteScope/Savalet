import { fileURLToPath } from "node:url";
import { configurePreferenceClients, type PreferenceClient } from "../apps/server/src/agent-installer.ts";

const args = process.argv.slice(2);
const mode = args.includes("--apply") ? "apply" : args.includes("--remove") ? "remove" : "preview";
const clients = args.filter(arg => arg !== "--apply" && arg !== "--remove" && arg !== "--feedback");
if (!clients.length || (args.includes("--apply") && args.includes("--remove")) ||
    clients.some(c => !["opencode", "dsh-headless", "dsh-desktop"].includes(c))) {
  console.error("pnpm connect:preferences [--apply | --remove] [--feedback] opencode dsh-headless dsh-desktop");
  process.exitCode = 2;
} else {
  const options = { repo_root: fileURLToPath(new URL("../", import.meta.url)) };
  for (const item of configurePreferenceClients(options, clients as PreferenceClient[], mode, args.includes("--feedback"))) {
    console.log(mode, item.agent_name, item.action, item.target_path, item.backup_path ?? "");
    if (item.error) {
      console.error(item.error);
      process.exitCode = 1;
    }
  }
}
