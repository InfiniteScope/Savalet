import { parseArgs } from "node:util";
import { optionValue, terminal, type Output } from "../output.ts";
import { cancelled, enableHelp, failure, invalid, message, scopeId, sessionId, timedOut, translator, userMessage } from "./guard.ts";
import type { Progress } from "./turn.ts";

function help(lang?: string) {
  const t = translator(lang);
  return [
    t("Savalet · 本机 Work", "Savalet · Local Work"),
    "  savalet status [--session ID] [--format text|json|jsonl]",
    "  savalet tui [--session ID] [-w ID | -p ID] [--lang zh|en]",
    "  savalet run [" + t("任务", "TASK") + "|-] [--format text|json|jsonl] [--session ID] [-w ID | -p ID]",
    "",
    "  --server http://127.0.0.1:8787    " + t("仅回环。安装版自动发现桌面端。", "Loopback only. Installed clients discover the desktop app."),
    "  --timeout 600                    " + t("每次请求的秒数（1–86400）", "Seconds per request (1–86400)"),
    "  --session, -s ID                 " + t("续用会话，请保持原范围", "Reuse a session in its original scope"),
    "  --workspace, -w / --partition, -p  " + t("选择工作区或分区 ID", "Choose a workspace or partition ID"),
    "  --lang zh|en                     " + t("切换帮助、界面与错误提示语言", "Language for help, controls and errors"),
    "",
    t("先打开桌面版或运行 pnpm start，再用 status 检查连接。指定会话时还会查询任务断点。",
      "Start Savalet Desktop or run pnpm start, then use status to check connectivity. Add --session for checkpoints."),
    t("tui 需要交互终端。输入 /help 查看操作，/edit 只在当轮申请逐项审批，Esc 取消或拒绝。",
      "tui requires a terminal. Use /help for commands and /edit to review actions for one turn. Esc cancels or declines."),
    t("/delegate 先预览再授权一次外发，可能计费。", "/delegate previews a one-time external request for review. Charges may apply."),
    t("run 缺省读取 UTF-8 管道。固定只读，不接受批准指令。工作台保留主人会话。",
      "run reads UTF-8 stdin by default. It is read-only and cannot approve actions. The workbench saves the owner session."),
    enableHelp(lang),
    t("禁止把主人凭据交给其他 Agent。受限检索请使用按范围授权的 MCP。",
      "Keep owner credentials private. Use scoped MCP for limited retrieval."),
    "",
    "  savalet run - --format jsonl",
    '  savalet run "' + t("核对项目进展", "Review the project status") + '" --format json',
  ].join("\n");
}

function parse(argv: readonly string[]) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv.slice(1), allowPositionals: true, strict: true, tokens: true,
      options: {
        server: { type: "string" }, timeout: { type: "string" },
        session: { type: "string", short: "s" },
        workspace: { type: "string", short: "w" }, partition: { type: "string", short: "p" },
        format: { type: "string" }, help: { type: "boolean", short: "h" }, lang: { type: "string" },
      },
    });
  } catch {
    throw invalid(`参数无效。请运行 savalet ${argv[0]} --help 查看用法。`,
      `Invalid arguments. Run savalet ${argv[0]} --help --lang en.`);
  }
  const options = parsed.tokens.filter(t => t.kind === "option").map(t => t.name);
  if (new Set(options).size !== options.length) throw invalid("请勿重复指定同一个选项。", "Specify each option only once.");
  const { server, timeout = "600", session, workspace, partition, format, lang } = parsed.values;
  const command = argv[0];
  if (!/^[1-9]\d{0,4}$/.test(timeout) || Number(timeout) > 86400) throw invalid("--timeout 须为 1–86400 之间的整数秒。", "--timeout must be an integer from 1 to 86400 seconds.");
  if (workspace !== undefined && partition !== undefined) throw invalid("请选择一个工作区或一个分区。", "Choose either --workspace or --partition.");
  if ((command !== "run" && parsed.positionals.length) ||
      (command === "status" && (workspace !== undefined || partition !== undefined)) ||
      (command === "tui" && format !== undefined) ||
      (lang !== undefined && !["zh", "en"].includes(lang)) ||
      (format !== undefined && !["text", "json", "jsonl"].includes(format))) {
    throw invalid(`选项与命令不匹配。请运行 savalet ${command} --help 查看用法。`,
      `Unsupported option for ${command}. Run savalet ${command} --help --lang en.`);
  }
  return {
    command, server, lang, format: format ?? "text", help: parsed.values.help, timeout: Number(timeout) * 1000,
    prompt: parsed.positionals.length ? parsed.positionals.join(" ") : "-",
    session_id: session === undefined ? undefined : sessionId(session),
    workspace_id: workspace === undefined ? undefined : scopeId(workspace),
    partition_id: partition === undefined ? undefined : scopeId(partition),
  };
}
export type Options = ReturnType<typeof parse>;

async function stdin(signal: AbortSignal) {
  const input = process.stdin;
  if (input.isTTY) throw invalid("请输入任务，例如 savalet run \"核对变更\"，或运行 savalet tui。", 'Enter a task with savalet run "Review changes" or use savalet tui.');
  signal.throwIfAborted();
  const parts: Buffer[] = [];
  let bytes = 0;
  await new Promise<void>((resolve, reject) => {
    const finish = (err?: unknown) => {
      signal.removeEventListener("abort", stop);
      input.off("data", receive).off("error", finish).off("end", end).pause();
      if (err) reject(err);
      else resolve();
    };
    function receive(data: Buffer) {
      bytes += data.length;
      if (bytes > 256000) return finish(invalid("输入过长，请将任务限制在 64000 个字符以内。", "Limit the task to 64000 characters."));
      parts.push(data);
    }
    function stop() { finish(signal.reason); }
    function end() { finish(); }
    signal.addEventListener("abort", stop, { once: true });
    input.once("error", finish).once("end", end).on("data", receive);
  });
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)); }
  catch { throw invalid("管道内容必须使用 UTF-8 编码。", "Use UTF-8 for stdin."); }
}

export async function agentCommand(argv: readonly string[], io: Output = terminal): Promise<number> {
  const lang = optionValue(argv, "--lang");
  const t = translator(lang);
  const requested = optionValue(argv, "--format");
  let format = requested === "jsonl" || requested === "json" ? requested : "text";
  const controller = new AbortController();
  const interrupt = () => controller.abort(cancelled());
  const terminate = () => controller.abort(cancelled(143));
  let timer: NodeJS.Timeout | undefined;
  let session: string | undefined;
  const progress = (event: Progress) => {
    if (event.type === "start") session = event.session_id;
    if (format === "jsonl") io.out(JSON.stringify(event));
    if (format !== "text") return;
    if (event.type === "start") io.err(t("会话 ", "Session ") + event.session_id);
    if (event.type === "tool_start") io.err("  " + event.step + "  " + event.tool);
    if (event.type === "tool_end") io.err("  " + event.step + "  " + event.status + " · " + event.duration_ms + " ms");
  };
  process.on("SIGINT", interrupt).on("SIGTERM", terminate);
  try {
    const options = parse(argv);
    format = options.format;
    if (options.help) { io.out(help(lang)); return 0; }
    const interactive = options.command === "tui";
    if (interactive && (!process.stdin.isTTY || !process.stdout.isTTY || !process.stdin.setRawMode)) {
      throw invalid("tui 需连接交互终端。自动调用请使用 savalet run - --format jsonl。",
        "tui requires an interactive terminal. For automation, use savalet run - --format jsonl.");
    }
    const signal = controller.signal;
    if (!interactive) timer = setTimeout(() => controller.abort(timedOut()), options.timeout);
    const { endpoint, Workbench } = await import("./transport.ts");
    const workbench = new Workbench(await endpoint(options.server, interactive));
    if (interactive) {
      const { tui } = await import("./tui.ts");
      return await tui(workbench, options, signal);
    }
    if (options.command === "status") {
      const id = options.session_id;
      const { health, entries } = await workbench.use(signal, async (conn, health) => ({
        health, entries: id ? await (await import("./turn.ts")).tasks(conn, id) : undefined,
      }), !id);
      if (format !== "text") io.out(JSON.stringify({
        type: "status", ...health, session_id: id, tasks: entries?.map(item => item.summary),
      }));
      else {
        const { resumeBlocker } = await import("./messages.ts");
        io.out("Savalet · " + health.service + " · " + (health.model_configured ? t("模型已配置", "Model configured") : t("模型未配置", "No model configured")));
        if (entries && !entries.length) io.out(t("未找到可见的 Work 断点。", "No visible Work checkpoints."));
        for (const entry of entries ?? []) {
          const task = entry.summary;
          const hint = !task.can_resume ? resumeBlocker(entry, t) :
            task.stage === "approval" ? t("须在 TUI 指定任务 ID 续做", "Resume in the TUI by task ID") :
            t("可在 TUI 续做", "Resume in the TUI");
          io.out([task.id, task.stage, task.verification, hint].join("  "));
        }
      }
      return health.service === "ready" ? 0 : 1;
    }
    const prompt = message(options.prompt === "-" ? await stdin(signal) : options.prompt);
    const { turn } = await import("./turn.ts");
    const { result } = await workbench.use(signal, async conn => {
      const { session_id, partition_id, workspace_id } = options;
      const scope = session_id
        ? (await (await import("./scope.ts")).savedScope(conn, session_id, { workspace_id, partition_id })).scope
        : { partition_id, workspace_id };
      return turn(conn, { ...scope, session_id, prompt }, progress);
    });
    if (lang === "en" && result.warnings.length) {
      const { answerText } = await import("./messages.ts");
      result.text = answerText(result.text, result.warnings, lang);
    }
    if (format !== "text") io.out(JSON.stringify(result));
    else {
      io.out(result.text);
      if (result.warnings.length) io.err(result.warnings.join(" · "));
      if (result.status === "approval_required") io.err(t("未执行需审批的操作。请在 savalet tui 中核对任务。",
        "No pending actions were approved. Review the task in savalet tui."));
      if (result.status === "incomplete") io.err(t("本轮未完成，请核对模型与工具状态后用 --session 继续。",
        "Incomplete turn. Check the model and tools before continuing with --session."));
    }
    return result.status === "completed" ? 0 : result.status === "approval_required" ? 5 : 4;
  } catch (error) {
    const issue = failure(error, controller.signal);
    const detail = userMessage(issue, lang);
    if (format === "text") io.err("[" + issue.code + "] " + detail);
    else io.out(JSON.stringify({ type: "error", code: issue.code, message: detail, session_id: session }));
    return issue.exit;
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", interrupt).off("SIGTERM", terminate);
  }
}
