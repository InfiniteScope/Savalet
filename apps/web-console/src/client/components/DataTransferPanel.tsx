import { useEffect, useState } from "react";
import {
  ApiError, pickWorkspaceFolder, storageTransfer, type TransferList, type TransferLocation,
  type TransferPreview, type TransferSection,
} from "../lib/api.ts";

const labels = {
  sessions: "历史对话", profile: "画像与反馈", knowledge: "知识库与分组", annotations: "知识批注",
  models: "模型与密钥", settings: "应用设置", discovery: "发现与收藏",
} satisfies Record<TransferSection, string>;
const sections = Object.keys(labels) as TransferSection[];
const modes = { migrate: "迁移旧数据", backup: "创建备份", restore: "恢复备份" };
type Mode = keyof typeof modes;

function describe(counts: TransferPreview["counts"], selected: TransferSection[]) {
  const fields = {
    sessions: counts.sessions + " 个对话 · " + counts.messages + " 条消息",
    profile: counts.profiles + " 条画像", knowledge: counts.partitions + " 个分区",
    annotations: counts.annotations + " 条批注", models: counts.models + " 个对话模型",
    settings: "应用设置", discovery: counts.articles + " 条发现",
  };
  return selected.map(k => fields[k]).join("　");
}

function describeLocation(item: TransferLocation) {
  if (item.kind === "previous") return item.path;
  const kind = item.kind === "manual" ? "手动备份" : "操作前备份";
  return kind + " · " + new Date(item.created ?? "").toLocaleString() + " · " + item.path;
}

export function DataTransferPanel({ onCopy }: { onCopy: (text: string) => Promise<boolean> }) {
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
    setError(e instanceof ApiError && e.detail ? e.detail : e instanceof Error ? e.message : "操作失败，请重试。");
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
  }, []);

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await task(); } catch (e) { failed(e); } finally { setBusy(false); }
  }

  async function inspect(path?: string) {
    if (!path) {
      const picked = await pickWorkspaceFolder();
      if (picked.cancelled) return;
      if (!picked.path) throw new Error(picked.message || "请直接输入文件夹路径。");
      path = picked.path;
    }
    const location = await storageTransfer({ action: "inspect", path });
    if (list) choose(location.kind === "previous" ? "migrate" : "restore", list, location);
  }

  function impact(preview: TransferPreview) {
    const replace = selected.filter(k => k !== "knowledge" && (restore || k !== "sessions"));
    return [
      !restore && selected.includes("sessions") && ("对话合并，跳过 " + preview.duplicates + " 个重复对话。"),
      selected.includes("knowledge") && "保留已有目录，合并分组和目录引用。",
      replace.length > 0 && ("将替换当前的" + replace.map(k => labels[k]).join("、") + "。"),
      restore && selected.includes("sessions") && !preview.counts.sessions && "此备份没有对话，恢复后当前对话会清空。",
      "重启时先备份，再应用更改。",
    ].filter(Boolean).join("");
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
        if (ok) setCopied(path); else setError("无法复制，请选中路径后复制。");
      })}>{copied === path ? "已复制" : "复制路径"}</button>
    </div>;
  }

  return (
    <section className="v2-st-section v2-transfer" data-setting="transfer" tabIndex={-1} aria-busy={busy}>
      <div className="v2-st-section-head">
        <h4>数据迁移与备份</h4>
        <button type="button" className="v2-btn-pill compact" disabled={busy} onClick={() => void run(async () => {
          const info = await storageTransfer({ action: "list" });
          setList(info);
          choose(mode, info);
        })}>重新扫描</button>
      </div>
      {error && <p className="v2-fb-error" role="alert">{error}</p>}
      {!list && busy && <p className="v2-setting-desc">正在查找本机数据…</p>}
      {list && (list.pending ? (
        <div className="v2-transfer-box" role="status">
          <strong>已准备好，请完全退出并重启 Savalet</strong>
          <p className="v2-setting-desc">重启时会先备份当前选中的数据，再应用更改。旧目录保持不变。</p>
          <button type="button" className="v2-btn-pill" disabled={busy} onClick={() => void run(async () => {
            await storageTransfer({ action: "cancel" });
            setList({ ...list, pending: false });
          })}>取消待生效的操作</button>
        </div>
      ) : <>
        {list.result && <details className="v2-transfer-result" open={!list.result.ok}>
          <summary>{list.result.message}　{new Date(list.result.time).toLocaleString()}</summary>
          {list.result.safety && <><p>操作前备份</p>{showPath(list.result.safety)}</>}
        </details>}
        <div className="v2-seg-pills">
          {(Object.keys(modes) as Mode[]).map(id =>
            <button key={id} type="button" className={mode === id ? "v2-seg-pill active" : "v2-seg-pill"}
              disabled={busy} aria-pressed={mode === id} onClick={() => choose(id, list)}>{modes[id]}</button>)}
        </div>
        {backup ? <>
          <p className="v2-setting-desc">备份保存在下方目录。可将生成的整个备份文件夹复制到其他设备。</p>
          {showPath(list.directory)}
        </> : <>
          {source ? <select className="select-input" title={source.path} aria-label="数据来源" value={source.path} disabled={busy}
            onChange={e => choose(mode, list, choices.find(c => c.path === e.target.value))}>
            {choices.map(c => <option key={c.path} value={c.path}>{describeLocation(c)}</option>)}
          </select> : <p className="v2-setting-desc">{restore ? "未找到备份，可选择其他位置的备份文件夹。" :
            "未找到其他版本的数据。可选择旧版项目文件夹或 .savalet/data。"}</p>}
          <div className="v2-transfer-line">
            <input className="v2-mc-input" aria-label="其他数据路径" disabled={busy} value={input}
              placeholder={restore ? "备份文件夹路径" : "旧版数据目录或项目路径"}
              onChange={e => { setInput(e.target.value); setPreview(undefined); }}
              onKeyDown={e => { if (e.key === "Enter" && input.trim()) { e.preventDefault(); void run(() => inspect(input.trim())); } }} />
            <button type="button" className="v2-btn-pill" disabled={busy}
              onClick={() => void run(() => inspect(input.trim()))}>{input.trim() ? "识别目录" : "选择文件夹"}</button>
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
          <p className="v2-setting-desc">只处理勾选项。备份不加密，请妥善保管。{selected.includes("models") &&
            <strong>模型配置可能含明文 API 密钥，请仅使用可信来源。</strong>}</p>
          {selected.includes("settings") && <p className="v2-setting-desc">包含对话指令、快捷键和检索设置。权限和文档解析服务沿用本机配置。</p>}
          {selected.includes("knowledge") && <p className="v2-setting-desc">仅合并分组和目录引用。原始资料和索引不随备份复制，新增目录只读，需重新索引。</p>}
          {preview && <div className="v2-transfer-box" role="status">
            <strong>{describe(preview.counts, selected)}</strong>
            {preview.directories.length > 0 && <details>
              <summary>新增只读目录 {preview.directories.filter(d => d.state === "readonly").length} 个，跳过 {preview.directories.filter(d => d.state === "skip").length} 个</summary>
              {preview.directories.map((d, i) => <div key={i}>{d.reason ?? (d.state === "existing" ? "已存在" : "只读")} · {d.path}</div>)}
            </details>}
            <p>{impact(preview)}</p>
          </div>}
          {saved && <div className="v2-transfer-box" role="status"><strong>备份已创建</strong>{showPath(saved)}</div>}
          <div className="v2-transfer-actions">
            <button type="button" className="v2-btn-pill primary" disabled={busy || !selected.length || !!input.trim()}
              onClick={() => void run(proceed)}>{busy ? "处理中…" : backup ? "立即备份" : preview ?
                (restore ? "确认恢复" : "确认迁移") : (restore ? "预览恢复" : "预览迁移")}</button>
          </div>
        </>}
      </>)}
    </section>
  );
}
