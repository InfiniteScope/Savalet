/**
 * 统一设置模态工作台（外观与语言、上下文与模型、诊断日志、安全与跨端接入）。
 *
 * 全界面仅由左下角「设置」或异常告警胶囊唤起，保持主界面冷静克制；
 * 严格零内联样式，完全兼容严格 CSP。
 */

import { useEffect } from "react";
import type { FontScale, ThemeMode, UiLanguage } from "../lib/theme.ts";
import type {
  AuthMode,
  AuthSessionState,
  HealthPayload,
  ModelRegistrySnapshot,
} from "../lib/types.ts";
import { LogsPanel } from "./LogsPanel.tsx";
import { ModelConfigPanel } from "./ModelConfigPanel.tsx";
import { CloseIcon } from "./icons.tsx";

export type SettingsTab = "appearance" | "models" | "context" | "logs" | "security";

export interface SettingsModalProps {
  open: boolean;
  activeTab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  themeMode: ThemeMode;
  onThemeModeChange: (mode: ThemeMode) => void;
  fontScale: FontScale;
  onFontScaleChange: (scale: FontScale) => void;
  language: UiLanguage;
  onLanguageChange: (lang: UiLanguage) => void;
  autoCompactTokens: number;
  compactPresets: number[];
  onCompactThresholdChange: (tokens: number) => void;
  health: HealthPayload | null;
  modelRegistry: ModelRegistrySnapshot | null;
  onModelRegistryUpdated: (snapshot: ModelRegistrySnapshot) => void;
  onNotify?: (message: string) => void;
  authMode: AuthMode;
  authSession: AuthSessionState | null;
  canManage: boolean;
  onOpenLogin: () => void;
  onLogout: () => void;
}

const TAB_TITLES: Record<SettingsTab, string> = {
  appearance: "外观与语言",
  models: "模型配置",
  context: "上下文与压缩",
  logs: "诊断日志",
  security: "安全与跨端接入",
};

function formatPresetK(tokens: number): string {
  return `${Math.round(tokens / 1000)}k`;
}

export function SettingsModal({
  open,
  activeTab,
  onTabChange,
  onClose,
  themeMode,
  onThemeModeChange,
  fontScale,
  onFontScaleChange,
  language,
  onLanguageChange,
  autoCompactTokens,
  compactPresets,
  onCompactThresholdChange,
  health,
  modelRegistry,
  onModelRegistryUpdated,
  onNotify,
  authMode,
  authSession,
  canManage,
  onOpenLogin,
  onLogout,
}: SettingsModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const presets =
    compactPresets.length > 0 ? compactPresets : [32000, 48000, 64000, 96000, 128000];
  const fastModel = health?.llm?.fast_model ?? "deepseek-flash";
  const mainModel = health?.llm?.main_model ?? "deepseek-v4-pro";
  const mcpEndpoint =
    typeof window !== "undefined" ? `${window.location.origin}/mcp` : "http://127.0.0.1:8787/mcp";

  return (
    <div
      className="v2-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-heading"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="v2-modal-card">
        <div className="v2-modal-nav" role="tablist" aria-label="设置分类">
          <div className="v2-modal-nav-title">设置</div>
          {(["appearance", "models", "context", "logs", "security"] as SettingsTab[]).map((tab) => {
            if (!canManage && (tab === "models" || tab === "logs" || tab === "context")) return null;
            return (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={activeTab === tab}
                className={activeTab === tab ? "v2-modal-tab active" : "v2-modal-tab"}
                onClick={() => onTabChange(tab)}
              >
                {TAB_TITLES[tab]}
              </button>
            );
          })}
        </div>

        <div className="v2-modal-content">
          <div className="v2-modal-header">
            <h3 id="settings-modal-heading">{TAB_TITLES[activeTab]}</h3>
            <button
              type="button"
              className="v2-icon-btn"
              onClick={onClose}
              title="关闭设置"
              aria-label="关闭设置"
            >
              <CloseIcon width={16} height={16} />
            </button>
          </div>

          <div className="v2-modal-body">
            {activeTab === "appearance" ? (
              <div className="v2-settings-pane">
                <div className="v2-setting-row">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">界面外观</span>
                    <span className="v2-setting-desc">
                      支持跟随系统深浅色，或手动固定为浅色（云雾青黛）/ 深色（曜石青黛）
                    </span>
                  </div>
                  <div className="v2-seg-pills">
                    {(
                      [
                        ["system", "跟随系统"],
                        ["light", "浅色"],
                        ["dark", "深色"],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        className={themeMode === val ? "v2-seg-pill active" : "v2-seg-pill"}
                        onClick={() => onThemeModeChange(val)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="v2-setting-row">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">对话正文字号</span>
                    <span className="v2-setting-desc">
                      针对高分屏与 2K 显示器优化，全界面保持清晰可读字号下限
                    </span>
                  </div>
                  <div className="v2-seg-pills">
                    {(
                      [
                        ["sm", "紧凑"],
                        ["md", "标准"],
                        ["lg", "舒展"],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        className={fontScale === val ? "v2-seg-pill active" : "v2-seg-pill"}
                        onClick={() => onFontScaleChange(val)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="v2-setting-row">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">界面语言</span>
                    <span className="v2-setting-desc">切换主界面核心导航与提示语语言</span>
                  </div>
                  <div className="v2-seg-pills">
                    <button
                      type="button"
                      className={language === "zh" ? "v2-seg-pill active" : "v2-seg-pill"}
                      onClick={() => onLanguageChange("zh")}
                    >
                      简体中文
                    </button>
                    <button
                      type="button"
                      className={language === "en" ? "v2-seg-pill active" : "v2-seg-pill"}
                      onClick={() => onLanguageChange("en")}
                    >
                      English
                    </button>
                  </div>
                </div>
              </div>
            ) : null}

            {activeTab === "models" ? (
              <ModelConfigPanel
                registry={modelRegistry}
                onRegistryUpdated={onModelRegistryUpdated}
                {...(onNotify ? { onNotify } : {})}
              />
            ) : null}

            {activeTab === "context" ? (
              <div className="v2-settings-pane">
                <div className="v2-setting-row">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">自动上下文压缩阈值</span>
                    <span className="v2-setting-desc">
                      达到上限自动触发三层非破坏性检查点压缩（默认 64k，本地完整原文始终保留）
                    </span>
                  </div>
                  <div className="v2-seg-pills">
                    {presets.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        className={autoCompactTokens === preset ? "v2-seg-pill active" : "v2-seg-pill"}
                        onClick={() => onCompactThresholdChange(preset)}
                      >
                        {formatPresetK(preset)}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="v2-setting-row">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">当前双档模型路由</span>
                    <span className="v2-setting-desc">
                      Fast 档负责快速检索与摘要，Main 档负责多文档深度综合；可在输入框左下角单轮切换
                    </span>
                  </div>
                  <span className="v2-pill-tag mono">
                    {fastModel} / {mainModel}
                  </span>
                </div>

                <div className="v2-setting-row">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">本地数据面与索引状态</span>
                    <span className="v2-setting-desc">
                      {health?.ipc?.ok
                        ? `savaletd v${health.ipc.version ?? "0.1"} · 已就绪工作区 ${health.ipc.workspaces_ready ?? health.workspaces_count ?? 0} 个 · 待索引队列 ${health.ipc.index_queue_depth ?? 0}`
                        : "savaletd 数据面当前未连接或正在启动，请切换至「诊断日志」排查。"}
                    </span>
                  </div>
                  <span className={health?.ipc?.ok ? "v2-pill-tag confirmed" : "v2-pill-tag danger"}>
                    {health?.ipc?.ok ? "运行正常" : "连接异常"}
                  </span>
                </div>
              </div>
            ) : null}

            {activeTab === "logs" ? (
              <div className="v2-settings-pane">
                <LogsPanel canManage={canManage} />
              </div>
            ) : null}

            {activeTab === "security" ? (
              <div className="v2-settings-pane">
                <div className="v2-setting-row">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">当前运行与鉴权模式</span>
                    <span className="v2-setting-desc">
                      {authMode === "local"
                        ? "本地部署模式：仅 127.0.0.1 回环请求自动换取 HttpOnly 主人会话。"
                        : authSession?.authenticated
                          ? "服务器部署模式：已通过 HttpOnly 会话验证为主人。"
                          : "服务器部署模式：当前为严格只读的公开访客视图。"}
                    </span>
                  </div>
                  <div className="v2-btn-row">
                    {authSession?.can_login_with_token && !authSession.authenticated ? (
                      <button type="button" className="v2-btn-pill primary" onClick={onOpenLogin}>
                        主人登录
                      </button>
                    ) : null}
                    {authSession?.can_logout ? (
                      <button type="button" className="v2-btn-pill" onClick={onLogout}>
                        退出登录
                      </button>
                    ) : null}
                    {authMode === "local" ? (
                      <span className="v2-pill-tag confirmed">Local Loopback</span>
                    ) : null}
                  </div>
                </div>

                <div className="v2-setting-row">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">内核级安全红线</span>
                    <span className="v2-setting-desc">
                      禁止挂载整个家目录、禁止文件删除与任意 Shell 命令；受控笔记写入强制逐次人工确认。
                    </span>
                  </div>
                  <span className="v2-pill-tag">已锁定</span>
                </div>

                <div className="v2-setting-row">
                  <div className="v2-setting-info">
                    <span className="v2-setting-label">跨端 MCP Streamable HTTP 端点</span>
                    <span className="v2-setting-desc">
                      供 OpenCode、Codex CLI、Antigravity、Claude Code 只读检索与草稿画像回流
                    </span>
                  </div>
                  <span className="v2-muted-mono">{mcpEndpoint}</span>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
