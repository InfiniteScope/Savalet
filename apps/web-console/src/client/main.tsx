import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { applyTheme, resolveInitialTheme } from "./lib/theme.ts";
import "./styles.css";

// 在首帧前应用主题，避免日间/夜间切换闪烁。
applyTheme(resolveInitialTheme(), false);

// 对话列表自行定位到最新消息，避免刷新后浏览器再恢复旧的滚动位置。
window.history.scrollRestoration = "manual";

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
