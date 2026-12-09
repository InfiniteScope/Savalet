import { useEffect, useState } from "react";
import { fetchAdminPlugins, patchAdminPlugin } from "../lib/api.ts";
import type { AdminPluginView, AdminPluginsPayload } from "../lib/types.ts";
import { ShieldIcon } from "./icons.tsx";

export interface PluginsSettingsPanelProps {
  onPluginsChanged?: () => void;
}

export function PluginsSettingsPanel({ onPluginsChanged }: PluginsSettingsPanelProps = {}) {
  const [data, setData] = useState<AdminPluginsPayload | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    fetchAdminPlugins(controller.signal)
      .then(setData)
      .catch(() => {
        if (!controller.signal.aborted) setError("无法读取官方插件。");
      });
    return () => controller.abort();
  }, [attempt]);

  async function toggle(plugin: AdminPluginView) {
    setPendingId(plugin.id);
    setError("");
    try {
      const result = await patchAdminPlugin(plugin.id, { enabled: !plugin.enabled });
      setData((current) => current && { ...current, plugins: result.plugins });
      onPluginsChanged?.();
    } catch {
      setError(`无法${plugin.enabled ? "停用" : "启用"}「${plugin.title}」。`);
      const refreshed = await fetchAdminPlugins().catch(() => null);
      if (refreshed) setData(refreshed);
    } finally {
      setPendingId(null);
    }
  }

  function retry() {
    setError("");
    setAttempt((current) => current + 1);
  }

  return (
    <div className="v2-plug-panel">
      <div className="v2-plug-banner">
        <ShieldIcon />
        <span>仅官方内置插件 · 绝不开放第三方市场 · 核心安全边界不可关闭</span>
      </div>
      {error && (
        <div className="v2-plug-feedback" role="alert">
          <span>{error}</span>
          {!data && <button type="button" className="v2-ghost-pill" onClick={retry}>重试</button>}
        </div>
      )}
      {!data && !error && <p className="v2-empty-hint" role="status">正在读取插件…</p>}
      {data && (
        <>
          <section className="v2-plug-group">
            <h3>已安装官方插件</h3>
            {data.plugins.filter((plugin) => plugin.installed).map((plugin) => (
              <article className="v2-plug-card" key={plugin.id} aria-busy={pendingId === plugin.id}>
                <div className="v2-plug-card-head">
                  <div className="v2-plug-title">
                    <h4>{plugin.title}</h4>
                    <span className="v2-plug-version">v{plugin.version}</span>
                  </div>
                  <div className="v2-plug-controls">
                    <span className={plugin.enabled ? "v2-plug-pill enabled" : "v2-plug-pill"}>
                      {pendingId === plugin.id ? "更新中" : plugin.enabled ? "已启用" : "已停用"}
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-label={plugin.title}
                      aria-checked={plugin.enabled}
                      aria-describedby={plugin.toggleable ? undefined : `locked-${plugin.id}`}
                      className={plugin.enabled ? "v2-switch on" : "v2-switch"}
                      disabled={!plugin.toggleable || pendingId !== null}
                      onClick={() => void toggle(plugin)}
                    >
                      <span className="v2-switch-thumb" />
                    </button>
                  </div>
                </div>
                <p>{plugin.description}</p>
                <span className="v2-plug-pill boundary">{plugin.security_boundary}</span>
                {!plugin.toggleable && data.deployment_mode === "server" && (
                  <p id={`locked-${plugin.id}`} className="v2-plug-locked">服务器模式禁用本地或桌面端插件</p>
                )}
                {!plugin.toggleable && data.deployment_mode === "local" && plugin.availability === "desktop_only" && (
                  <p id={`locked-${plugin.id}`} className="v2-plug-locked">需在 Tauri 桌面端运行才可启用</p>
                )}
                {plugin.error && <p className="v2-plug-feedback">{plugin.error}</p>}
                <details className="v2-plug-details">
                  <summary>已注册工具与 Hook</summary>
                  {plugin.tools.length + plugin.hooks.length > 0 ? (
                    <ul>
                      {plugin.tools.map((tool) => <li key={tool}><code>{tool}</code></li>)}
                      {plugin.hooks.map((hook) => (
                        <li key={`${hook.event}/${hook.matcher}/${hook.priority}`}>
                          <code>{hook.event} · {hook.matcher}</code>
                        </li>
                      ))}
                    </ul>
                  ) : <p>暂无已注册工具或 Hook</p>}
                </details>
              </article>
            ))}
          </section>
          {data.plugins.some((plugin) => !plugin.installed) && (
            <section className="v2-plug-group">
              <h3>仅桌面端可用与后续规划</h3>
              {data.plugins.filter((plugin) => !plugin.installed).map((plugin) => (
                <article className="v2-plug-card planned" key={plugin.id}>
                  <div className="v2-plug-card-head">
                    <h4>{plugin.title}</h4>
                    <span className="v2-plug-pill">
                      {plugin.availability === "desktop_only" ? "仅 Tauri 桌面端可用" : "即将推出"}
                    </span>
                  </div>
                  <p>{plugin.description}</p>
                  <span className="v2-plug-pill boundary">{plugin.security_boundary}</span>
                </article>
              ))}
            </section>
          )}
        </>
      )}
    </div>
  );
}
