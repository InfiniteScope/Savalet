import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { readFileSync } from "node:fs";

const terminalLicense = ["xterm", "addon-fit"].map((name) =>
  readFileSync(new URL(`./node_modules/@xterm/${name}/LICENSE`, import.meta.url), "utf8")
).join("\n");

/**
 * 现代数字书斋 WebUI 构建配置。
 *
 * 产物直接交给 `@savalet/app-server` 的静态白名单托管，因此：
 * - 入口固定输出为 `app.js`，兼容既有服务端 `/app.js` 冒烟测试；
 * - 关闭 modulepreload polyfill，避免 Vite 注入内联脚本（严格 CSP 禁止）；
 * - React 单独拆到 `chunks/`，业务代码与第三方代码分离，便于安全自查；
 * - 开发期 `/api` 与 `/health` 代理到本机 `127.0.0.1:8787`。
 */
export default defineConfig({
  base: "/",
  optimizeDeps: { exclude: ["@xterm/xterm"] },
  plugins: [react(), tailwindcss(), {
    name: "xterm-csp",
    enforce: "pre",
    transform(code, id) {
      if (!id.endsWith("/@xterm/xterm/lib/xterm.mjs")) return;
      // xterm 6 的 DOM 渲染器和滚动条生成三份样式表。只替换该依赖的样式节点，
      // 不修改全局 document，也不放宽 style-src。升级依赖时核对适配点。
      const sites = /(?:this\._document|\w+\.mainDocument)\.createElement\("style"\)/g;
      if (code.match(sites)?.length !== 3) this.error("请核对新版 xterm 的 CSP 样式表适配");
      return 'import { terminalSheet } from "/src/client/lib/terminalSheet.ts";\n' +
        code.replace(sites, "terminalSheet()");
    },
  }, {
    name: "xterm-license",
    enforce: "post",
    generateBundle(_, bundle) {
      for (const entry of Object.values(bundle)) {
        if (entry.type === "chunk" && entry.name === "terminal") {
          entry.code = "/*!\n" + terminalLicense + "*/\n" + entry.code;
        }
      }
    },
  }],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:8787", changeOrigin: false },
      "/health": { target: "http://127.0.0.1:8787", changeOrigin: false },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    cssCodeSplit: false,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: "index.html",
      output: {
        entryFileNames: "app.js",
        chunkFileNames: "chunks/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
        manualChunks(id: string) {
          if (id.includes("/@xterm/")) return "terminal";
          if (id.includes("/node_modules/react/") || id.includes("/node_modules/react-dom/")) {
            return "vendor";
          }
          if (id.includes("/node_modules/scheduler/")) return "vendor";
          return undefined;
        },
      },
    },
  },
});
