import type { UserProfileEntry, UserProfileExport } from "@savalet/contracts";

/**
 * 局部用户画像（user_profile）双轨沉淀与导出模块占位（第二波次工作包 D 实现）。
 * 约束：严格隔离在本地主人作用域，严禁流入公开访客上下文。
 */
export const PROFILE_USER_MODULE = "@savalet/profile-user";

export type ScopedUserProfileExport = UserProfileExport;
export type ScopedUserProfileEntry = UserProfileEntry;
