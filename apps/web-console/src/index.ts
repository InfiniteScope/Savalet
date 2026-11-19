/**
 * 轻量 Web 控制台与聊天页。
 *
 * 只导出静态资源与精确白名单查询函数；真正的身份、限流与权限判定
 * 全部由 `@savalet/app-server` 与 `policy-core` 在服务端完成。
 */
export const APP_WEB_CONSOLE_NAME = "@savalet/app-web-console";

export {
  WEB_CONSOLE_ASSETS,
  getWebConsoleAsset,
  listWebConsoleAssets,
  type WebConsoleAsset,
} from "./assets.ts";
