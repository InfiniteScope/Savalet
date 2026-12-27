import { proposal } from "./approval.ts";
import { corrupt, Failure, invalid, list, message, scopeId, sessionId, translator } from "./guard.ts";
import { answerText, declinedCheckpoint, externalReceipt, localReceipt, resumeBlocker } from "./messages.ts";
import { excerpt, line, quoted } from "./screen.ts";
import { resumeScope, savedScope } from "./scope.ts";
import type { Task } from "./scope.ts";
import type { Line } from "./screen.ts";
import type { Connection, Health, Workbench } from "./transport.ts";
import { tasks, turn } from "./turn.ts";
import type { Progress, Scope, Turn } from "./turn.ts";
import type { Options } from "./command.ts";

// Localize protocol fields only. Prompt, reply, tool, and diagnostic text
// keep their original spelling, including unknown values from newer servers.
const states = new Map<string, [string, string]>([
  ["ready", ["工作台已就绪", "Ready"]],
  ["degraded", ["工作台服务受限", "Service degraded"]],
  ["running", ["执行中", "Running"]],
  ["approval", ["待确认", "Awaiting approval"]],
  ["paused", ["已暂停", "Paused"]],
  ["verifying", ["验证中", "Verifying"]],
  ["completed", ["已完成", "Completed"]],
  ["rolling_back", ["回滚中", "Rolling back"]],
  ["rolled_back", ["已回滚", "Rolled back"]],
  ["conflict", ["有冲突", "Conflict"]],
  ["none", ["未验证", "Not verified"]],
  ["bytes", ["文件已回读", "Files checked"]],
  ["passed", ["验证通过", "Verification passed"]],
  ["success", ["成功", "Succeeded"]],
  ["denied", ["已拒绝", "Denied"]],
  ["cancelled", ["已取消", "Cancelled"]],
  ["failed", ["失败", "Failed"]],
  ["pending_approval", ["待确认", "Awaiting approval"]],
  ["approval_required", ["需要确认", "Approval required"]],
  ["incomplete", ["未完成", "Incomplete"]],
  ["unknown", ["状态未知", "Unknown status"]],
]);

export class Session {
  readonly workbench: Workbench;
  readonly t: (zh: string, en: string) => string;
  private readonly lang?: string;
  readonly repaint: () => void;
  transcript: Line[] = [];
  scope: Scope;
  id?: string;
  pending: ReturnType<typeof proposal>[] = [];
  preview = "";
  progress = "";

  private needsScope: boolean;
  private pendingTask?: string;

  constructor(workbench: Workbench, options: Options, repaint: () => void) {
    this.workbench = workbench;
    this.repaint = repaint;
    this.scope = { workspace_id: options.workspace_id, partition_id: options.partition_id };
    this.id = options.session_id;
    this.needsScope = Boolean(this.id);
    this.lang = options.lang;
    this.t = translator(options.lang);
    this.help();
  }
  get range() {
    if (this.scope.workspace_id) return this.t("工作区 ", "Workspace ") + this.scope.workspace_id;
    if (this.scope.partition_id) return this.t("分区 ", "Partition ") + this.scope.partition_id;
    return this.t("默认范围", "Default scope");
  }

  private label(value: string) {
    const known = states.get(value);
    return known ? this.t(...known) : value;
  }

  append(...lines: Line[]) {
    this.transcript.push(...lines);
    if (this.transcript.length > 160) this.transcript.splice(0, this.transcript.length - 160);
  }

  private help(keys = false) {
    const t = this.t;
    const command = (syntax: string, detail: string, short: string) =>
      line("body", syntax + detail, syntax.trimEnd() + "  " + short);
    this.append(
      line("strong", t("输入任务开始只读工作。会话保存在本机工作台。", "Enter a read-only task. The workbench saves this session."),
        t("输入任务 · 默认只读", "Enter a read-only task")),
      command("/workspace [ID|-]   ", t("查看或切换工作区", "List or switch workspace"), t("工作区", "Workspaces")),
      command("/partition [ID|-]   ", t("查看或切换分区", "List or switch partition"), t("分区", "Partitions")),
      command("/session [ID]       ", t("最近会话或切换会话", "Recent sessions or switch"), t("最近会话", "Recent sessions")),
      command("/new   /status      ", t("新会话 · 工作台与任务", "New session · server and tasks"), t("新会话 · 状态", "New · status")),
      command("/edit <" + t("任务", "task") + ">        ", t("本轮逐项审批", "Review actions this turn"), t("本轮逐项审批", "Review actions")),
      command("/delegate <" + t("任务", "task") + ">    ", t("预览并授权一次外部调用", "Review a one-time external request"), t("核对外发", "External send")),
      command("/resume [ID]        ", t("按原任务续做，逐项审批", "Resume with per-action review"), t("续做 · 逐项审批", "Review actions")),
      line("faint", "/help   /exit       " + t("快捷键 · 退出", "Shortcuts · exit"), "/help  /exit  PgUp/PgDn"),
    );
    if (keys) this.append(
      line("strong", t("快捷键", "Shortcuts")),
      line("body", t("Enter 发送  Ctrl+N 换行", "Enter send  Ctrl+N newline")),
      line("body", t("↑ 空白时取回上一条  Ctrl+U 清空", "↑ recall if empty  Ctrl+U clear")),
      line("body", t("PgUp/PgDn 翻页  Ctrl+D 退出", "PgUp/PgDn history  Ctrl+D quit")),
      line("body", t("Esc 清空、取消请求或拒绝本项", "Esc clear, cancel or decline")),
    );
  }

  private switchTo(scope: Scope, id?: string) {
    this.transcript = [];
    this.id = id;
    this.needsScope = false;
    this.scope = scope;
    this.append(line("success", this.t("当前会话", "Session") + "  " + (id ?? this.t("新建", "New")) + "  ·  " + this.range));
  }

  private async select(conn: Connection, cmd: string, value: string) {
    const t = this.t;
    if (cmd === "/session" && value) {
      const id = sessionId(value);
      const { scope, history, entries } = await savedScope(conn, id, this.id ? {} : this.scope, "open");
      this.switchTo(scope, id);
      if (!history) this.append(line("warning", t("会话正文不可用。已恢复工作断点。", "History unavailable. Restored checkpoints.")));
      const messages = list(history?.messages).slice(-6).filter(row => row.role === "user" || row.role === "assistant");
      if (history) this.append(line("faint", !messages.length ? t("暂无消息", "No messages") :
        t("最近 " + messages.length + " 条消息", "Recent messages · " + messages.length)));
      for (const row of messages) {
        const text = excerpt(conn.display.text(row.text), 4000);
        this.append(quoted(row.role === "user" ? "> " + text :
          answerText(text, Array.isArray(row.warnings) ? row.warnings : [], this.lang)));
      }
      this.showTasks(entries);
      return;
    }
    const workspace = cmd === "/workspace";
    const key = workspace ? "workspaces" : cmd === "/session" ? "sessions" : "partitions";
    const body = await conn.get("/api/admin/" + (key === "partitions" ? "knowledge" : key));
    if (!Array.isArray(body[key])) throw corrupt();
    const rows = list(body[key]);
    if (value) {
      const id = scopeId(value);
      if (!rows.some(item => item.id === id)) throw invalid(t("此范围不可用，选择未变化。", "Scope unavailable. Selection unchanged."));
      this.switchTo(workspace ? { workspace_id: id } : { partition_id: id });
    } else {
      const shown = rows.slice(0, key === "sessions" ? 20 : 100);
      const count = shown.length < rows.length ? shown.length + " / " + rows.length : rows.length;
      // The transcript follows its tail. Place the most recent session
      // next to the prompt, including when the list spans several pages.
      const recent = key === "sessions" && shown.length > 1;
      if (recent) shown.reverse();
      this.append(line("strong", cmd + " ID  ·  " + (count || t("暂无可选项", "No entries")) +
        (recent ? t("  ·  最新在下", "  ·  Newest last") : "")));
      for (const item of shown) {
        const id = conn.display.text(item.id ?? item.session_id);
        const name = excerpt(conn.display.text(item.name ?? item.title).replace(/\s+/g, " ").trim(), 60);
        this.append(quoted(name ? id + "  " + name : id));
      }
    }
  }

  private async status(conn: Connection, health: Health, restored?: Task[]) {
    const t = this.t;
    this.append(line(health.service === "ready" ? "success" : "warning", this.label(health.service) + "  ·  " +
      (health.model_configured ? t("模型已配置", "Model configured") : t("请在工作台配置模型", "Configure a model in the workbench"))));
    if (!this.id) return;
    this.showTasks(restored ?? await tasks(conn, this.id));
  }

  private showTasks(entries: Task[]) {
    const t = this.t;
    if (!entries.length) this.append(line("faint", t("本会话没有可见断点。", "No checkpoints for this session.")));
    for (const task of entries) {
      const item = task.summary;
      const verification = item.verification === "failed" ? t("验证失败", "Verification failed") : this.label(item.verification);
      const status = this.label(item.stage) + "  ·  " + verification + "  ·  " +
        item.file_count + t(" 个文件", item.file_count === 1 ? " file" : " files");
      if (resumeScope(task, this.scope)) {
        this.append(line("strong", status + t("  ·  续做", "  ·  Resume")));
        if (item.stage === "approval") this.append(line("warning", t(
          "请先核对原提案。须指定任务 ID 续做，原提案将失效，新操作需重新确认。",
          "Check the original proposal first. Resume by ID to invalidate it. Each action needs new approval.")));
        this.append(line("accent", "/resume " + item.id));
      } else {
        this.append(line("body", item.id + "  " + status));
        const hint = resumeBlocker(task, t);
        if (hint) this.append(line("warning", hint));
      }
    }
  }

  private async refreshTask(conn: Connection, id: string) {
    if (!this.id) return;
    try {
      const fresh = (await tasks(conn, this.id)).find(entry => entry.summary.id === id);
      if (!fresh) throw corrupt();
      this.showTasks([fresh]);
    } catch {
      this.append(line("warning", this.t("任务状态未核实。请用 /status 重查。", "Could not verify the task. Check again with /status.")));
    }
  }

  private async resume(conn: Connection, value: string): Promise<Turn> {
    const t = this.t;
    if (!this.id) throw invalid(t("请先用 /session ID 打开原会话。", "Open the original session with /session ID."));
    const entries = await tasks(conn, this.id);
    const candidates = entries.filter(entry => entry.summary.can_resume);
    if (!value && (candidates.length !== 1 || candidates[0]?.summary.stage === "approval" || entries.length >= 20)) {
      const hint = entries.length === 1 && resumeBlocker(entries[0]!, t);
      if (hint) throw invalid(hint);
      this.showTasks(entries);
      if (!candidates.some(task => resumeScope(task, this.scope))) throw invalid(t(
        "当前范围没有可在终端续做的断点。", "No checkpoints in this scope can be resumed in the TUI."));
      throw invalid(t("请用 /status 核对断点，再对标有「续做」的任务输入 /resume ID。",
        "Check /status, then use /resume ID for a task marked Resume."));
    }
    const task = value ? entries.find(entry => entry.summary.id === value) : candidates[0];
    if (!task) throw invalid(t("未找到此断点。请用 /status 核对任务 ID。", "Checkpoint not found. Check the task ID with /status."));
    if (!task.summary.can_resume) throw invalid(resumeBlocker(task, t) ?? t(
      "此断点不可在终端续做。请回到工作台核对。", "This checkpoint cannot be resumed in the TUI. Check the workbench."));
    const raw = task.raw;
    if (typeof raw.goal !== "string" || typeof raw.strict_grounding !== "boolean") throw corrupt();
    const scope = resumeScope(task, this.scope);
    if (!scope) {
      throw invalid(t("请使用原工作区和会话重新进入。", "Reopen with the original workspace and session."));
    }
    return {
      ...scope, session_id: this.id, prompt: message(raw.goal), propose: true,
      checkpoint: { id: task.summary.id, strict: raw.strict_grounding,
        revision: typeof raw.resume_revision === "string" ? raw.resume_revision : undefined },
    };
  }

  private event(e: Progress) {
    if (e.type === "start") {
      this.id = e.session_id;
      this.progress = this.t("等待答复", "Waiting for reply");
      this.append(line("faint", this.t("会话", "Session") + "  " + this.id));
    } else if (e.type === "route") {
      const t = this.t;
      switch (e.route.toUpperCase()) {
        case "AGENT_LOOP": this.progress = t("执行任务", "Working"); break;
        case "LOCAL_RAG": this.progress = t("查询本地资料", "Searching local sources"); break;
        case "WEB_SEARCH": this.progress = t("联网检索", "Searching the web"); break;
        case "DIRECT_QUERY": this.progress = t("处理问题", "Processing request"); break;
        case "CORPUS_PROFILE": this.progress = t("整理资料概况", "Reviewing sources"); break;
        default: this.progress = e.route;
      }
    } else if (e.type === "tool_start") {
      this.progress = e.step + "  " + e.tool;
      this.append(line("accent", "  " + this.progress));
    } else if (e.type === "tool_end") {
      this.append(line(e.status === "success" ? "faint" : "warning",
        "  " + e.step + "  " + this.label(e.status) + "  ·  " + e.duration_ms + " ms"));
      this.progress = this.t("等待答复", "Waiting for reply");
    } else {
      this.progress = this.t("生成预览", "Drafting reply");
      this.preview = excerpt(this.preview + e.text, 4800, true);
    }
    this.repaint();
  }

  private async run(conn: Connection, input: Turn) {
    this.append(quoted("> " + conn.display.text(input.prompt)));
    const { result, proposals } = await turn(conn, input, event => this.event(event));
    this.preview = "";
    if (input.checkpoint && input.workspace_id) this.scope = { workspace_id: input.workspace_id };
    const text = answerText(result.text, result.warnings, this.lang, proposals.length > 0);
    this.append(quoted(text), line(result.status === "completed" ? "success" : "warning",
      [this.label(result.status), result.tool_count + this.t(" 次工具调用", result.tool_count === 1 ? " tool" : " tools"), result.usage.latency_ms + " ms",
        ...result.warnings, result.task?.id].filter(Boolean).join("  ·  ")));
    if (proposals.length) {
      this.pendingTask = result.task?.id;
      this.pending = proposals.map(item => proposal(item, conn.display, this.scope.workspace_id,
        input.delegate ? result.session_id : undefined));
      this.review();
    }
  }

  private review() {
    const item = this.pending[0];
    if (!item) return;
    const t = this.t;
    this.append(
      line("warning", t("核对本次操作", "Review one action") + "  ·  " + item.tool),
      ...(item.verifier ? [line("warning", t("脚本将以当前用户权限运行。请核实整个项目。", "Runs with your OS privileges. Verify the project first."))] : []),
      ...(item.manifest ? [line("warning", t("仅预览 Cargo.toml。测试和构建脚本也可能运行。",
        "Only Cargo.toml is shown. Tests and build scripts may also run."))] : []),
      ...(item.external ? [line("warning", t("以下文本将发给外部 CLI 和模型，可能计费。返回内容不可信，将交由知侍模型处理。Esc 停止。",
        "External CLI and model may bill this request. Savalet will process the untrusted reply. Esc stops."))] : []),
      quoted(item.preview),
      line("warning", item.approve
        ? t("确认请键入 ", "To approve type ") + item.approve + "   ·   Esc " + t("拒绝", "reject")
        : item.verifier
          ? t("预览已截短、脱敏或无法核实，终端不能确认。按 Esc 拒绝。请核对本地原件，必要时在桌面端重新申请。",
            "Preview shortened, redacted or unverifiable. Press Esc to decline. Review the local file and request a new run in Savalet Desktop if needed.")
          : t("参数无法安全展示或操作不受支持。按 Esc 拒绝。", "Cannot safely review. Press Esc to decline.")),
    );
  }

  async submit(text: string, signal: AbortSignal) {
    const t = this.t;
    if (this.pending.length) {
      const item = this.pending[0]!;
      if (text !== "reject" && text !== item.approve) {
        this.append(line("warning", item.approve
          ? t("确认码不符，未执行。可按 Esc 拒绝。", "No action. Check the code or press Esc to decline.")
          : t("无法在终端确认。按 Esc 拒绝。", "Cannot approve here. Press Esc to decline.")));
        return;
      }
      await this.workbench.use(signal, async conn => {
        const receipt = await item.resolve(conn, text);
        this.pending.shift();
        if (item.approve) this.transcript = this.transcript.filter(row => !row.text.includes(item.approve!));
        if (item.external) this.append(line("warning", t("外部来源 · 不可信数据", "External · untrusted data")));
        const detail = item.external
          ? (this.lang === "en" ? externalReceipt(receipt.text) : receipt.text)
          : localReceipt(receipt.text, receipt.status, this.lang === "en");
        this.append(line(receipt.status === "success" ? "success" : "warning", this.label(receipt.status)), quoted(detail));
        if (text === "reject" && receipt.status === "cancelled" && !item.external && this.pendingTask && !this.pending.length) {
          this.append(line("warning", declinedCheckpoint(t)));
        }
        if (text === "reject" || (receipt.status !== "success" && !receipt.checkUnavailable)) this.pendingTask = undefined;
        if (this.pending.length) return this.review();
        const id = this.pendingTask;
        this.pendingTask = undefined;
        if (id) await this.refreshTask(conn, id);
      });
      return;
    }
    const [, cmd, value = ""] = /^(\/[^\s]+)(?:\s+([\s\S]*))?$/.exec(text) ?? [];
    if (text === "/help" || text === "/") return this.help(true);
    if (text === "/new") return this.switchTo(this.scope);
    if (text === "/workspace -" || text === "/partition -") return this.switchTo({});
    if (cmd && !["/status", "/session", "/partition", "/workspace", "/resume", "/edit", "/delegate"].includes(cmd) ||
        (cmd === "/status" && value)) throw invalid(t("未知命令。输入 /help 查看帮助。", "Unknown command. Use /help."));
    await this.workbench.use(signal, async (conn, health) => {
      if (cmd && ["/session", "/partition", "/workspace"].includes(cmd)) return this.select(conn, cmd, value);
      let restored: Task[] | undefined;
      if (this.needsScope && this.id) {
        const saved = await savedScope(conn, this.id, this.scope, "restore");
        this.scope = saved.scope;
        this.needsScope = false;
        restored = saved.entries;
      }
      if (cmd === "/status") return this.status(conn, health, restored);
      const input: Turn = cmd === "/resume" ? await this.resume(conn, value) : {
        ...this.scope, session_id: this.id, prompt: message(cmd ? value : text),
        propose: cmd === "/edit", delegate: cmd === "/delegate",
      };
      try {
        await this.run(conn, input);
      } catch (error) {
        if (input.checkpoint && error instanceof Failure && error.code === "WORK_CHECK_UNAVAILABLE") {
          await this.refreshTask(conn, input.checkpoint.id);
        }
        throw error;
      }
    });
  }
}
