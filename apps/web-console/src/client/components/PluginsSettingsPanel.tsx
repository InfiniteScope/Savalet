import { useEffect, useRef, useState } from "react";
import { fetchAdminPlugins, patchAdminPlugin } from "../lib/api.ts";
import { pluginGuide } from "../lib/plugin-guide.ts";
import { LocalExtensions } from "./LocalExtensions.tsx";
import { VendorPlugins } from "./VendorPlugins.tsx";
import type { UiLanguage } from "../lib/theme.ts";
import type { AdminPluginView, AdminPluginsPayload } from "../lib/types.ts";
import {
  ArrowOutIcon, BookIcon, CheckIcon, ChevronDownIcon, CopyIcon, EditIcon, OutlineTreeIcon,
  WindowRestoreIcon, PuzzlePluginIcon, ShieldIcon, TerminalDocIcon, WrenchIcon,
} from "./icons.tsx";

export interface PluginsSettingsPanelProps {
  language: UiLanguage;
  local: boolean;
  onPluginsChanged?: (() => Promise<void> | void) | undefined;
  onPluginExample?: ((text: string) => void) | undefined;
  onOpenTerminal?: (() => void) | undefined;
}

const icons: Record<string, typeof BookIcon> = {
  "blog-public": BookIcon,
  "local-notes": EditIcon,
  "research-agent": OutlineTreeIcon,
  "desktop-companion": WindowRestoreIcon,
  "harness-dock": TerminalDocIcon,
  "desktop-verifier": WrenchIcon,
};

export type PluginPage = "official" | "vendor" | "extensions";

export function pluginPageFor(setting?: string): PluginPage {
  return setting === "vendor" || setting === "extensions" ? setting : "official";
}

export function PluginsSettingsPanel(props: PluginsSettingsPanelProps & {
  page: PluginPage;
  onPageChange: (page: PluginPage) => void;
}) {
  const en = props.language === "en";
  const page = props.local ? props.page : "official";
  const pages = [
    ["official", en ? "Built-in plugins" : "官方插件"],
    ["vendor", en ? "My plugins" : "我的插件"],
    ["extensions", en ? "Skills and MCP" : "技能与 MCP"],
  ] as const;
  return <div className="v2-plug-panel">
    {props.local && <div className="sv-plugin-pages" role="group" aria-label={en ? "Plugin groups" : "插件分类"}>
      {pages.map(([id, label]) => <button key={id} type="button" aria-pressed={page === id}
        onClick={() => { if (page !== id) props.onPageChange(id); }}>{label}</button>)}
    </div>}
    {page === "extensions" ? <LocalExtensions en={en} /> :
      page === "vendor" ? <VendorPlugins en={en} /> : <OfficialPlugins {...props} />}
  </div>;
}

function OfficialPlugins({
  language, onPluginsChanged, onPluginExample, onOpenTerminal,
}: PluginsSettingsPanelProps) {
  const en = language === "en";
  const [data, setData] = useState<AdminPluginsPayload | null>(null);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState("");
  const [confirmStop, setConfirmStop] = useState(false);
  const [removing, setRemoving] = useState("");
  const [copied, setCopied] = useState("");
  const cancelStop = useRef<HTMLButtonElement>(null);
  const stopSwitch = useRef<HTMLButtonElement | null>(null);
  const openRow = useRef<HTMLElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchAdminPlugins(controller.signal)
      .then((value) => { if (!controller.signal.aborted) setData(value); })
      .catch(() => { if (!controller.signal.aborted) setError("load"); });
    return () => controller.abort();
  }, [attempt]);

  useEffect(() => {
    if (confirmStop) cancelStop.current?.focus({ preventScroll: true });
    openRow.current?.scrollIntoView({ block: "nearest" });
  }, [expanded, confirmStop]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(""), 2200);
    return () => window.clearTimeout(timer);
  }, [copied]);

  function cancel() {
    setConfirmStop(false);
    setRemoving("");
    window.requestAnimationFrame(() => stopSwitch.current?.focus({ preventScroll: true }));
  }

  async function toggle(plugin: AdminPluginView, installed?: boolean) {
    if (pending || !(installed === true ? plugin.reinstallable : plugin.toggleable)) return;
    setRemoving("");
    setPending(plugin.id);
    setError("");
    setConfirmStop(false);
    try {
      const result = await patchAdminPlugin(plugin.id, installed === undefined ? { enabled: !plugin.enabled } : { installed });
      if (installed !== undefined) setExpanded(installed ? plugin.id : "");
      setData((current) => current && { ...current, plugins: result.plugins });
      await onPluginsChanged?.();
    } catch {
      setError(plugin.id);
      const refreshed = await fetchAdminPlugins().catch(() => null);
      if (refreshed) setData(refreshed);
    } finally {
      setPending("");
    }
  }

  async function copy(text: string, id: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(id);
    } catch {
      setCopied("failed-" + id);
    }
  }

  if (!data) return error ? (
    <div className="v2-plug-feedback" role="alert">
      {en ? "Could not load plugins." : "未能加载插件。"}
      <button type="button" className="v2-ghost-pill" onClick={() => { setError(""); setAttempt(n => n + 1); }}>
        {en ? "Retry" : "重试"}
      </button>
    </div>
  ) : <p className="v2-empty-hint" role="status">{en ? "Loading plugins…" : "正在读取插件…"}</p>;

  return (
    <div className="v2-plug-panel" data-setting="official" data-settings-draft={pending ? "saving" : undefined} onKeyDown={event => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing || (!confirmStop && !removing)) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }}>
      {(["knowledge", "desktop", "restore"] as const).map(group => {
        const desktop = group === "desktop";
        const items = data.plugins.filter(p => group === "restore" ? p.reinstallable :
          !p.reinstallable && (p.availability === "desktop_only") === desktop);
        if (!items.length) return null;
        const available = items.filter(p => p.toggleable);
        const count = available.filter(p => p.enabled).length;
        return (
          <section key={group} className="v2-plug-group">
            <div className="v2-plug-group-head">
              <h3>{group === "restore" ? en ? "Available to reinstall" : "可重新安装" : desktop ? en ? "Desktop tools" : "桌面工具" : en ? "Knowledge and writing" : "知识与写作"}</h3>
              {available.length > 0 && <span aria-live="polite">
                {en ? `${count} of ${available.length} enabled` : `已启用 ${count} / ${available.length}`}
              </span>}
            </div>
            <div className="v2-plug-list">
              {items.map(plugin => {
                const { id, enabled } = plugin;
                const { unavailable, title, description, boundary, example } = pluginGuide(plugin, data.deployment_mode, language);
                const Icon = icons[id] ?? PuzzlePluginIcon;
                const isDock = id === "harness-dock";
                const isCompanion = id === "desktop-companion";
                const open = expanded === id;
                const ready = enabled && !unavailable && !plugin.error && !pending;
                const status = pending === id ? en ? "Saving…" : "保存中" : plugin.reinstallable ? "" : unavailable;
                return (
                  <article key={id} className="v2-plug-row" data-setting={id} aria-busy={pending === id} ref={open ? openRow : null}>
                    <div className="v2-plug-head">
                      <button type="button" className="v2-plug-toggle" aria-expanded={open}
                        aria-controls={`guide-${id}`} aria-label={title} aria-describedby={`description-${id}`}
                        onClick={() => { setConfirmStop(false); setRemoving(""); setExpanded(open ? "" : id); }}>
                        <span className="v2-plug-icon"><Icon width={20} height={20}/></span>
                        <span className="v2-plug-label">
                          <strong>{title}<ChevronDownIcon width={14} height={14}/></strong>
                          <span id={`description-${id}`}>{description}</span>
                        </span>
                      </button>
                      {status && <span className="v2-plug-state" role="status">{status}</span>}
                      {plugin.reinstallable && <button type="button" className="v2-ghost-pill" disabled={!!pending} onClick={() => void toggle(plugin, true)}>
                        {en ? "Reinstall" : "重新安装"}
                      </button>}
                      {!unavailable && (
                        <button type="button" role="switch" aria-checked={enabled} aria-label={title}
                          className={enabled ? "v2-switch on" : "v2-switch"}
                          disabled={!plugin.toggleable || !!pending || confirmStop || !!removing}
                          onClick={event => {
                            if ((isDock || isCompanion) && enabled) {
                              stopSwitch.current = event.currentTarget;
                              setExpanded(id); setConfirmStop(true);
                            }
                            else void toggle(plugin);
                          }}>
                          <span className="v2-switch-thumb" />
                        </button>
                      )}
                    </div>
                    {(error === id || plugin.error) && (
                      <p className="v2-plug-feedback" role="alert">{plugin.error ||
                        (en ? "Could not save this change. Check the current state and retry." : "未能保存改动，请核对开关状态后重试。")}</p>
                    )}
                    <div className="v2-plug-body" id={`guide-${id}`} hidden={!open}>
                      {removing === id ? (
                        <div className="v2-plug-confirm" role="alert">
                          <strong>{en ? "Uninstall and clear plugin settings? Your files are kept." : "卸载并清除插件设置？已保存的文件和对话会保留。"}
                            {isCompanion && enabled && (en ? " Unsaved drafts in the floating window will be lost." : "悬浮窗中未保存的草稿会丢失。")}
                            {isDock && enabled && (en ? " All terminals will close." : "所有终端会话和运行中的任务将结束。")}</strong>
                          <div className="v2-plug-actions">
                            <button type="button" className="v2-ghost-pill" onClick={() => setRemoving("")}>{en ? "Cancel" : "取消"}</button>
                            <button type="button" className="v2-ghost-pill v2-plug-stop" onClick={() => void toggle(plugin, false)}>{en ? "Confirm uninstall" : "确认卸载"}</button>
                          </div>
                        </div>
                      ) : open && confirmStop ? (
                        <div className="v2-plug-confirm" role="group" aria-labelledby="plug-stop-warning">
                          <strong id="plug-stop-warning">{isCompanion ? (en
                            ? "Close the floating window? Unsaved drafts will be lost. You can hide it in General instead."
                            : "停用将关闭悬浮窗，未保存的草稿会丢失。也可以在常规设置中暂时隐藏。") : en
                            ? "Turning off the terminal ends all sessions and interrupts running tasks."
                            : "停用会关闭全部终端会话，中断正在运行的任务。"}</strong>
                          <div className="v2-plug-actions">
                            <button type="button" className="v2-ghost-pill" ref={cancelStop} onClick={cancel}>{en ? "Cancel" : "取消"}</button>
                            <button type="button" className="v2-ghost-pill v2-plug-stop" onClick={() => void toggle(plugin)}>
                              {isCompanion ? en ? "Turn off" : "确认停用" : en ? "End sessions and turn off" : "结束会话并停用"}
                            </button>
                          </div>
                        </div>
                      ) : open && (
                        <>
                          <p className="v2-plug-boundary"><ShieldIcon/>{boundary}</p>
                          {example && (
                            <div className="v2-plug-example">
                              <p>{example}</p>
                              <div className="v2-plug-actions">
                                {ready && onPluginExample && (
                                  <button type="button" className="v2-ghost-pill" onClick={() => onPluginExample(example)}>
                                    <ArrowOutIcon/>{en ? "Draft in Work" : "填入 Work"}
                                  </button>
                                )}
                                <button type="button" className="v2-ghost-pill" onClick={() => void copy(example, id)}>
                                  {copied === id ? <CheckIcon/> : <CopyIcon/>}
                                  {copied === id ? en ? "Copied" : "已复制" : en ? "Copy example" : "复制示例"}
                                </button>
                                {copied === "failed-" + id && <span role="alert">{en ? "Select and copy the text above." : "请选中上方文字复制。"}</span>}
                              </div>
                            </div>
                          )}
                          {isDock && ready && onOpenTerminal && (
                            <button type="button" className="v2-ghost-pill" onClick={onOpenTerminal}>
                              <TerminalDocIcon/>{en ? "Open terminal" : "打开终端"}
                            </button>
                          )}
                          <div className="v2-plug-meta">
                            <code>{id}{plugin.version ? " · v" + plugin.version : ""}</code>
                            {plugin.toggleable && <button type="button" className="v2-ghost-pill" disabled={!!pending}
                              onClick={() => setRemoving(id)}>{en ? "Uninstall" : "卸载"}</button>}
                            {enabled && (plugin.tools.length > 0 || plugin.hooks.length > 0) && (
                              <details>
                                <summary>{en ? "Active tools and hooks" : "工具与钩子"}</summary>
                                {plugin.tools.map(name => <code key={name}>{name}</code>)}
                                {plugin.hooks.map(hook => (
                                  <code key={`${hook.event}/${hook.matcher}/${hook.priority}`}>{hook.event} · {hook.matcher}</code>
                                ))}
                              </details>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}
