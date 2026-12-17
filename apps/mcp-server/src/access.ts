import type { ViewerRole } from "@savalet/contracts";

// 显式只授权公开资料时，主人的凭据也不能开启全局画像、私人批注或写入口。
// 本机默认配置另含 global。未获私有授权的调用只能采用公开视图。
export function roleForScopes(role: ViewerRole | undefined, scopes: readonly string[]): ViewerRole {
  const privateAccess = scopes.some(scope => scope !== "blog-public" && scope.trim().length > 0);
  return role === "guest" || !privateAccess ? "guest" : "owner";
}
