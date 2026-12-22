import { settingsMessage } from "../lib/settings-feedback.ts";
import { useEffect, useState } from "react";
import {
  ApiError, pickWorkspaceFolder, storageTransfer, type TransferList, type TransferLocation,
  type TransferPreview, type TransferSection,
} from "../lib/api.ts";

const sectionLabels = {
  zh: {
    sessions: "历史对话", profile: "画像与反馈", knowledge: "知识库与分组", annotations: "知识批注",
    models: "模型与密钥", settings: "应用设置", discovery: "发现与收藏",
  },
  en: {
    sessions: "Chat history", profile: "Profile and feedback", knowledge: "Library and groups", annotations: "Annotations",
    models: "Models and keys", settings: "App settings", discovery: "Discover and bookmarks",
  },
} satisfies Record<"zh" | "en", Record<TransferSection, string>>;
const sections = Object.keys(sectionLabels.zh) as TransferSection[];
const transferModes = {
  zh: { migrate: "迁移旧数据", backup: "创建备份", restore: "恢复备份" },
  en: { migrate: "Migrate data", backup: "Create backup", restore: "Restore backup" },
};
type Mode = keyof typeof transferModes.zh;

function describe(counts: TransferPreview["counts"], selected: TransferSection[], en: boolean) {
  const fields = en ? {
    sessions: `Chats · ${counts.sessions} (${counts.messages} messages)`,
    profile: `Profile entries · ${counts.profiles}`,
    knowledge: `Collections · ${counts.partitions}`,
    annotations: `Annotations · ${counts.annotations}`,
    models: `Chat models · ${counts.models}`,
    settings: "App settings",
    discovery: `Articles · ${counts.articles}`,
  } : {
    sessions: counts.sessions + " 个对话 · " + counts.messages + " 条消息",
    profile: counts.profiles + " 条画像", knowledge: counts.partitions + " 个分区",
    annotations: counts.annotations + " 条批注", models: counts.models + " 个对话模型",
    settings: "应用设置", discovery: counts.articles + " 条发现",
  };
  return selected.map(k => fields[k]).join("　");
}

function describeLocation(item: TransferLocation, en: boolean) {
  if (item.kind === "previous") return item.path;
  const kind = item.kind === "manual" ? en ? "Manual backup" : "手动备份" : en ? "Pre-transfer backup" : "操作前备份";
  return kind + " · " + new Date(item.created ?? "").toLocaleString(en ? "en-US" : "zh-CN") + " · " + item.path;
}

export function DataTransferPanel({ en, onCopy }: { en: boolean; onCopy: (text: string) => Promise<boolean> }) {
  const labels = en ? sectionLabels.en : sectionLabels.zh;
  const modes = en ? transferModes.en : transferModes.zh;
  const [list, setList] = useState<TransferList>();
  const [mode, setMode] = useState<Mode>("migrate");
  const [source, setSource] = useState<TransferLocation>();
  const [input, setInput] = useState("");
  const [selected, setSelected] = useState<TransferSection[]>([]);
  const [preview, setPreview] = useState<TransferPreview>();
  const [saved, setSaved] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const backup = mode === "backup";
  const restore = mode === "restore";
  const action = en
    ? busy ? "Working…" : backup ? "Back up now" : preview
      ? (restore ? "Confirm restore" : "Confirm migration") : (restore ? "Preview restore" : "Preview migration")
    : busy ? "处理中…" : backup ? "立即备份" : preview
      ? (restore ? "确认恢复" : "确认迁移") : (restore ? "预览恢复" : "预览迁移");
  const eligible = backup ? list?.available : source?.sections;
  const choices = list?.locations.filter(l => (l.kind === "previous") === !restore) ?? [];
  if (source && !choices.some(c => c.path === source.path)) choices.unshift(source);

  function choose(next: Mode, info: TransferList, location?: TransferLocation) {
    const picked = next === "backup" ? undefined : location ??
      (next === "restore" ? info.locations.find(l => l.kind === "manual") ?? info.locations.find(l => l.kind === "safety")
        : info.locations.find(l => l.kind === "previous"));
    const available = next === "backup" ? info.available : picked?.sections;
    setMode(next);
    setSource(picked);
    setSelected(available?.filter(s => s === "sessions" || s === "profile") ?? []);
    setPreview(undefined);
    setInput("");
    setSaved("");
    setError("");
    setCopied("");
  }

  function failed(e: unknown) {
    const fallback = en ? "Could not complete the transfer. Try again." : "操作失败，请重试。";
    setError(settingsMessage(e instanceof ApiError ? e.detail || fallback : e instanceof Error ? e.message : fallback, en));
    setPreview(undefined);
  }

  useEffect(() => {
    let active = true;
    storageTransfer({ action: "list" }).then(info => {
      if (!active) return;
      setList(info);
      choose("migrate", info);
    }).catch(e => { if (active) failed(e); }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [en]);

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await task(); } catch (e) { failed(e); } finally { setBusy(false); }
  }

  async function inspect(path?: string) {
    if (!path) {
      const picked = await pickWorkspaceFolder();
      if (picked.cancelled) return;
      if (!picked.path) throw new Error(en ? "Enter the folder path manually." : picked.message || "请直接输入文件夹路径。");
      path = picked.path;
    }
    const location = await storageTransfer({ action: "inspect", path });
    if (list) choose(location.kind === "previous" ? "migrate" : "restore", list, location);
  }

  function impact(preview: TransferPreview) {
    const replace = selected.filter(k => k !== "knowledge" && (restore || k !== "sessions"));
    return [
      !restore && selected.includes("sessions") && (en ? `Merge chats and skip duplicates (${preview.duplicates}).` : `对话合并，跳过 ${preview.duplicates} 个重复对话。`),
      selected.includes("knowledge") && (en ? "Keep existing folders and merge groups and folder references." : "保留已有目录，合并分组和目录引用。"),
      replace.length > 0 && (en ? `Replace the selected data (${replace.map(k => labels[k]).join(", ")}).` : `将替换当前的${replace.map(k => labels[k]).join("、")}。`),
      restore && selected.includes("sessions") && !preview.counts.sessions && (en ? "This backup contains no chats. Restoring it will clear all current chats." : "此备份没有对话，恢复后当前对话会清空。"),
      en ? "On restart, Savalet will back up your data before applying changes." : "重启时先备份，再应用更改。",
    ].filter(Boolean).join(en ? " " : "");
  }

  async function proceed() {
    if (!list) return;
    if (backup) {
      const result = await storageTransfer({ action: "backup", sections: selected });
      setSaved(result.path);
      setList(await storageTransfer({ action: "list" }));
    } else if (source && preview) {
      await storageTransfer({ action: "schedule", path: source.path, sections: selected, token: preview.token });
      setPreview(undefined);
      setList({ ...list, pending: true });
    } else if (source) {
      setPreview(await storageTransfer({ action: "preview", path: source.path, sections: selected }));
    }
  }

  function showPath(path: string) {
    return <div className="v2-transfer-line">
      <code>{path}</code>
      <button type="button" className="v2-btn-pill compact" onClick={() => void onCopy(path).then(ok => {
        if (ok) setCopied(path); else setError(en ? "Copy failed. Select and copy the path manually." : "无法复制，请选中路径后复制。");
      })}>{copied === path ? en ? "Copied" : "已复制" : en ? "Copy path" : "复制路径"}</button>
    </div>;
  }

  return (
    <section className="v2-st-section v2-transfer" data-setting="transfer" tabIndex={-1} aria-busy={busy}>
      <div className="v2-st-section-head">
        <h4>{en ? "Migration and backups" : "数据迁移与备份"}</h4>
        <button type="button" className="v2-btn-pill compact" disabled={busy} onClick={() => void run(async () => {
          const info = await storageTransfer({ action: "list" });
          setList(info);
          choose(mode, info);
        })}>{en ? "Scan again" : "重新扫描"}</button>
      </div>
      {error && <p className="v2-fb-error" role="alert">{error}</p>}
      {!list && busy && <p className="v2-setting-desc">{en ? "Looking for local data…" : "正在查找本机数据…"}</p>}
      {list && (list.pending ? (
        <div className="v2-transfer-box" role="status">
          <strong>{en ? "Ready. Quit Savalet completely and restart." : "已准备好，请完全退出并重启 Savalet"}</strong>
          <p className="v2-setting-desc">{en ? "Savalet will back up the selected data before applying changes on restart. The old folder stays unchanged." : "重启时会先备份当前选中的数据，再应用更改。旧目录保持不变。"}</p>
          <button type="button" className="v2-btn-pill" disabled={busy} onClick={() => void run(async () => {
            await storageTransfer({ action: "cancel" });
            setList({ ...list, pending: false });
          })}>{en ? "Cancel pending changes" : "取消待生效的操作"}</button>
        </div>
      ) : <>
        {list.result && <details className="v2-transfer-result" open={!list.result.ok}>
          <summary>{settingsMessage(list.result.message, en)}　{new Date(list.result.time).toLocaleString(en ? "en-US" : "zh-CN")}</summary>
          {list.result.safety && <><p>{en ? "Pre-transfer backup" : "操作前备份"}</p>{showPath(list.result.safety)}</>}
        </details>}
        <div className="v2-seg-pills">
          {(Object.keys(modes) as Mode[]).map(id =>
            <button key={id} type="button" className={mode === id ? "v2-seg-pill active" : "v2-seg-pill"}
              disabled={busy} aria-pressed={mode === id} onClick={() => choose(id, list)}>{modes[id]}</button>)}
        </div>
        {backup ? <>
          <p className="v2-setting-desc">{en ? "Backups are saved below. To move a backup to another device, copy the entire backup folder." : "备份保存在下方目录。可将生成的整个备份文件夹复制到其他设备。"}</p>
          {showPath(list.directory)}
        </> : <>
          {source ? <select className="select-input" title={source.path} aria-label={en ? "Data source" : "数据来源"} value={source.path} disabled={busy}
            onChange={e => choose(mode, list, choices.find(c => c.path === e.target.value))}>
            {choices.map(c => <option key={c.path} value={c.path}>{describeLocation(c, en)}</option>)}
          </select> : <p className="v2-setting-desc">{restore ? en ? "No backups found. Choose a backup folder from another location." : "未找到备份，可选择其他位置的备份文件夹。" :
            en ? "No earlier data found. Choose an older project folder or its .savalet/data folder." : "未找到其他版本的数据。可选择旧版项目文件夹或 .savalet/data。"}</p>}
          <div className="v2-transfer-line">
            <input className="v2-mc-input" aria-label={en ? "Other data location" : "其他数据路径"} disabled={busy} value={input}
              placeholder={restore ? en ? "Backup folder path" : "备份文件夹路径" : en ? "Previous data or project folder" : "旧版数据目录或项目路径"}
              onChange={e => { setInput(e.target.value); setPreview(undefined); }}
              onKeyDown={e => { if (e.key === "Enter" && input.trim()) { e.preventDefault(); void run(() => inspect(input.trim())); } }} />
            <button type="button" className="v2-btn-pill" disabled={busy}
              onClick={() => void run(() => inspect(input.trim()))}>{input.trim() ? en ? "Check folder" : "识别目录" : en ? "Choose folder" : "选择文件夹"}</button>
          </div>
        </>}
        {eligible && <>
          <div className="v2-transfer-items">
            {sections.map(k => <label key={k}>
              <input type="checkbox" checked={selected.includes(k)} disabled={busy || !eligible.includes(k)}
                onChange={() => {
                  setPreview(undefined);
                  setSaved("");
                  setSelected(selected.includes(k) ? selected.filter(s => s !== k) : [...selected, k]);
                }} />{labels[k]}
            </label>)}
          </div>
          <p className="v2-setting-desc">{en ? "Only selected items are included. Backups are unencrypted. Keep them secure. " : "只处理勾选项。备份不加密，请妥善保管。"}{selected.includes("models") &&
            <strong>{en ? "Model settings may contain plain-text API keys. Use trusted sources only." : "模型配置可能含明文 API 密钥，请仅使用可信来源。"}</strong>}</p>
          {selected.includes("settings") && <p className="v2-setting-desc">{en ? "Includes instructions, shortcuts and retrieval settings. Permissions and document parsers keep their local settings." : "包含对话指令、快捷键和检索设置。权限和文档解析服务沿用本机配置。"}</p>}
          {selected.includes("knowledge") && <p className="v2-setting-desc">{en ? "Only groups and folder references are merged. Source files and indexes are excluded. New folders are read-only and need reindexing." : "仅合并分组和目录引用。原始资料和索引不随备份复制，新增目录只读，需重新索引。"}</p>}
          {preview && <div className="v2-transfer-box" role="status">
            <strong>{describe(preview.counts, selected, en)}</strong>
            {preview.directories.length > 0 && <details>
              <summary>{en
                ? `New read-only folders · ${preview.directories.filter(d => d.state === "readonly").length} · Skipped · ${preview.directories.filter(d => d.state === "skip").length}`
                : `新增只读目录 ${preview.directories.filter(d => d.state === "readonly").length} 个，跳过 ${preview.directories.filter(d => d.state === "skip").length} 个`}</summary>
              {preview.directories.map((d, i) => <div key={i}>{d.reason ? settingsMessage(d.reason, en) : (d.state === "existing" ? en ? "Already exists" : "已存在" : en ? "Read only" : "只读")} · {d.path}</div>)}
            </details>}
            <p>{impact(preview)}</p>
          </div>}
          {saved && <div className="v2-transfer-box" role="status"><strong>{en ? "Backup created" : "备份已创建"}</strong>{showPath(saved)}</div>}
          <div className="v2-transfer-actions">
            <button type="button" className="v2-btn-pill primary" disabled={busy || !selected.length || !!input.trim()}
              onClick={() => void run(proceed)}>{action}</button>
          </div>
        </>}
      </>)}
    </section>
  );
}
