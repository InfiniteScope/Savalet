export type Search = { action: "info" } | { action: "search"; query: string; fingerprint: string };
export function sealRequest(params: Search, key: string): { id: string; body: string };
export function openRequest(body: string, key: string): Search & { id: string; time: number };
export function sealResponse(value: unknown, key: string, id: string): string;
export function openResponse(body: string, key: string, id: string): unknown;
export function maskBridgeText(value: string): string;
