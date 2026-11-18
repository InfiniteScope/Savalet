import type { PluginManifest } from "@savalet/contracts";

/**
 * 内置插件宿主占位（第二波次工作包 E 实现）。
 * 插件可启停，但绝不可关闭或绕过 policy-core。
 */
export interface SavaletPlugin {
  manifest: PluginManifest;
}
