import { toolStep } from "./library.js";
import { t } from "./i18n.js";

export function updateMode(peer, active, locked, attached) {
  const toggle = document.getElementById("agent-toggle");
  toggle.hidden = !peer?.capabilities?.stream;
  toggle.disabled = locked;
  toggle.setAttribute("aria-pressed", String(active));
  toggle.textContent = active ? t("agentOn") : peer?.capabilities?.agent ? "Agent" : t("agentOff");
  const key = active ? (attached ? "agentRead" : "agentUse") : (attached ? "chatWithSource" : "chatTo");
  document.getElementById("chat-target").textContent = t(key, peer?.chatTarget);
}

export function toolEvent(turn, raw) {
  if (raw.length > 256) return;
  let step;
  try { step = toolStep(JSON.parse(raw)); } catch { return; }
  if (!step) return;
  const trace = turn.tools ??= [];
  const index = step.index - 1;
  if (index > trace.length || trace[index] && (trace[index].name !== step.name || trace[index].state !== "running")) return;
  trace[index] = step;
  // A provider may generate an introduction, then decide to call a tool.
  // Never concatenate its provisional text into the following answer.
  turn.reset = true;
}

export function toolTrace(container, trace, before = null) {
  if (!trace?.length) return;
  let panel = container.querySelector(".tool-trace");
  const last = toolStep(trace.at(-1));
  if (!last) return;
  const signature = last.index + ":" + last.state;
  if (panel?.dataset.version === signature) return;
  if (!panel) {
    panel = document.createElement("details");
    panel.className = "tool-trace";
    panel.append(document.createElement("summary"), document.createElement("ol"));
    container.insertBefore(panel, before);
  }
  panel.dataset.version = signature;
  const list = panel.lastElementChild;
  let failed = 0;
  for (let i = 0; i < trace.length; i++) {
    const step = toolStep(trace[i]);
    if (!step) continue;
    if (step.state === "failed" || step.state === "denied") failed++;
    let row = list.children[i];
    if (!row) {
      row = document.createElement("li");
      row.append(document.createElement("span"), document.createElement("small"));
      list.append(row);
    }
    row.dataset.state = step.state;
    row.firstChild.textContent = step.index + ". " + t("tool_" + step.name);
    row.lastChild.textContent = t("tool_" + step.state);
  }
  panel.firstElementChild.textContent = last.state === "running"
    ? t("tool_" + last.name) + "…"
    : t("toolCount", trace.length) + (failed ? " · " + t("toolAlert", failed) : "");
}
