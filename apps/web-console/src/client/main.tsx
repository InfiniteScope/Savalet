import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { applyTheme, resolveInitialTheme } from "./lib/theme.ts";
import "./styles.css";

// 在首帧前应用主题，避免日间/夜间切换闪烁。
applyTheme(resolveInitialTheme(), false);

// 对话列表自行定位到最新消息，避免刷新后浏览器再恢复旧的滚动位置。
window.history.scrollRestoration = "manual";

const container = document.getElementById("root");
if (container) {
  const floating = (window as Window & { __SAVALET_COMPANION__?: boolean }).__SAVALET_COMPANION__ === true;
  if (floating) document.documentElement.classList.add("is-companion");
  const root = createRoot(container);
  async function start() {
    if (floating) {
      const { Companion } = await import("./components/Companion.tsx");
      root.render(<StrictMode><Companion /></StrictMode>);
      return;
    }
    const { App } = await import("./App.tsx");
    root.render(<StrictMode><App /></StrictMode>);
  }
  void start().catch(() => {
    const retry = () => window.location.reload();
    root.render(<button type="button" className="v2-btn-pill" onClick={retry}>重新加载 Savalet</button>);
  });
}
