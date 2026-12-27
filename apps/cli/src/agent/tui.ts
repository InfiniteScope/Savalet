import { emitKeypressEvents } from "node:readline";
import type { Key } from "node:readline";
import type { Options } from "./command.ts";
import { cancelled, failure, printable, timedOut, userMessage } from "./guard.ts";
import { adjacent, line, quoted, Screen } from "./screen.ts";
import { Session } from "./session.ts";
import type { Workbench } from "./transport.ts";

export async function tui(workbench: Workbench, options: Options, signal: AbortSignal,
  { stdin: input, stdout: output }: Pick<NodeJS.Process, "stdin" | "stdout"> = process) {
  const screen = new Screen();
  const session = new Session(workbench, options, schedule);
  const t = session.t;
  const color = !("NO_COLOR" in process.env) && process.env.TERM !== "dumb";
  let draft = "", caret = 0, scroll = 0, paste = false, closed = false;
  let paint: NodeJS.Timeout | undefined;
  let active: AbortController | undefined;
  let start = 0;
  let lastSubmission = "";
  let resolve: (value: number) => void;
  const done = new Promise<number>(finish => { resolve = finish; });

  function render() {
    if (closed) return;
    const item = session.pending[0];
    const command = draft.trimStart().split(/\s/, 1)[0];
    const time = "  " + Math.floor((Date.now() - start) / 1000) + "s";
    const status = active ? "◌  " + (session.progress || t("连接工作台", "Connecting")) + time :
      item ? t("待确认", "Review") + "  ·  " + item.tool :
      (command === "/delegate" ? t("预览外发", "External review") :
        command === "/edit" || command === "/resume" ? t("逐项审批", "Review each action") : t("只读", "Read only"))
      + "  ·  " + workbench.display.text(session.range);
    const compact = output.columns < 55;
    const pages = t("PgUp/PgDn 翻页", "PgUp/PgDn history");
    const hint = active ? [t("Esc 取消", "Esc cancel"), pages] :
      item ? [t("Esc 拒绝", "Esc reject"), t("PgUp/PgDn 核对", "PgUp/PgDn review")] :
      [
        ...(scroll ? [pages] : []),
        t("Enter 发送", "Enter send"), t("Ctrl+N 换行", "Ctrl+N newline"), "/help",
        ...(draft ? [t("Esc 清空", "Esc clear")] : lastSubmission ? [t("↑ 上次", "↑ recall")] : []),
        ...(!scroll ? [pages] : []), t("Ctrl+D 退出", "Ctrl+D quit"),
      ];
    const frame = {
      title: (compact ? "◆ Savalet · " : "◆  Savalet   /   Work   ·   ") +
        (workbench.authenticated ? t("本机主人", "Local owner") : t("身份未核实", "Unverified")),
      scope: session.id ?? t("新会话", "New session"), status, hint, scroll,
      transcript: session.preview ? [...session.transcript, quoted(session.preview)] : session.transcript,
      draft, caret, busy: Boolean(active), approval: Boolean(item),
    };
    output.write(screen.draw(frame, output.columns || 80, output.rows || 24, color));
    scroll = frame.scroll;
  }

  function schedule() {
    if (!closed && !paint) paint = setTimeout(() => { paint = undefined; render(); }, 25);
  }
  function replace(text = "") { draft = text; caret = draft.length; }
  function insert(text: string) {
    if (draft.length + text.length > 64000) return;
    draft = draft.slice(0, caret) + text + draft.slice(caret);
    caret += text.length;
  }

  async function submit(text: string) {
    if (active || closed || !text) return;
    if (text === "/exit" || text === "/quit") return exit();
    const review = session.pending.length > 0;
    if (!review && text !== "/status") lastSubmission = text;
    replace();
    scroll = 0;
    start = Date.now();
    active = new AbortController();
    const request = active;
    const timeout = setTimeout(() => request.abort(timedOut()), options.timeout);
    const tick = setInterval(schedule, 1000);
    schedule();
    try {
      await session.submit(text, request.signal);
      if (/^\/(?:new|session|workspace|partition)(?:\s|$)/.test(text)) lastSubmission = "";
    } catch (error) {
      const issue = failure(error, request.signal);
      session.append(line("warning", "[" + issue.code + "] " + workbench.display.text(userMessage(issue, options.lang))));
      if (review && issue.code === "APPROVAL_EXPIRED") {
        session.pending = [];
        session.append(line("warning", t("申请已过期，请重新发起。", "Review expired. Start another request.")));
      } else if (review) {
        session.append(line("warning", t("结果未核实。按 Esc 查询并取消尚未执行的提案。", "Unverified. Esc checks the receipt and declines if pending.")));
      } else if (text === lastSubmission && (!text.startsWith("/") || /^\/(?:edit|delegate)\s/.test(text))) {
        replace(text);
        session.append(line("faint", t("已保留草稿。Ctrl+U 清空。", "Draft restored. Ctrl+U clears it.")));
      }
    } finally {
      clearTimeout(timeout);
      clearInterval(tick);
      active = undefined;
      session.progress = session.preview = "";
      schedule();
    }
  }

  function exit(code = 0) {
    if (closed) return;
    closed = true;
    active?.abort(cancelled());
    resolve(code);
  }
  function stop() { exit(failure(undefined, signal).exit); }
  function finish() { exit(); }
  function keypress(value: string | undefined, key: Key) {
    if (closed) return;
    const name = key.name;
    const ctrl = key.ctrl;
    if (name === "paste-start") { paste = true; return; }
    if (name === "paste-end") { paste = false; return; }
    if (paste) {
      if (!active && !session.pending.length && value) {
        insert(printable(value.replaceAll("\r", "\n")));
        schedule();
      }
      return;
    }
    if (name === "pageup" || name === "pagedown") {
      scroll = Math.max(0, scroll + (name === "pageup" ? 1 : -1) * Math.max(1, screen.page - 1));
    } else if (ctrl && name === "d") {
      exit();
    } else if (name === "escape" || (ctrl && name === "c")) {
      if (active) active.abort(cancelled());
      else if (session.pending.length) void submit("reject");
      else if (draft) replace();
      else if (ctrl) exit();
      else scroll = 0;
    } else if (active) return;
    else if (value === "\n" || (ctrl && name === "n") || (key.meta && name === "return")) {
      if (!session.pending.length) insert("\n");
    } else if (name === "return" || name === "enter") {
      void submit(draft.trim());
    } else if (name === "backspace") {
      const pos = adjacent(draft, caret, false);
      draft = draft.slice(0, pos) + draft.slice(caret);
      caret = pos;
    } else if (name === "delete") {
      draft = draft.slice(0, caret) + draft.slice(adjacent(draft, caret, true));
    } else if (name === "left" || name === "right") {
      caret = adjacent(draft, caret, name === "right");
    } else if (name === "home" || (ctrl && name === "a")) caret = 0;
    else if (name === "end" || (ctrl && name === "e")) caret = draft.length;
    else if (name === "up" && !session.pending.length && !draft) replace(lastSubmission);
    else if (ctrl && name === "u") replace();
    else if (!ctrl && !key.meta && value && !value.startsWith("\x1b")) insert(printable(value));
    schedule();
  }

  const raw = Boolean(input.isRaw);
  signal.throwIfAborted();
  try {
    emitKeypressEvents(input);
    input.setRawMode(true);
    input.on("keypress", keypress).once("end", finish).resume();
    output.on("resize", schedule);
    signal.addEventListener("abort", stop, { once: true });
    output.write("\x1b[?1049h\x1b[?2004h");
    render();
    void submit("/status");
    return await done;
  } finally {
    clearTimeout(paint);
    signal.removeEventListener("abort", stop);
    output.off("resize", schedule);
    input.off("keypress", keypress).off("end", finish).pause();
    try { input.setRawMode(raw); } finally {
      output.write("\x1b[0m\x1b[?25h\x1b[?2004l\x1b[?1049l");
    }
  }
}
