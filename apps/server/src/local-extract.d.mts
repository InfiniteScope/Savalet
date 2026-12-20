export function extractLocalText(bytes: Uint8Array, kind: "ocr" | "doc" | "ppt", timeout: number): Promise<string | null>;
