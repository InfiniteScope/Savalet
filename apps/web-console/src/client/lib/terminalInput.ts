/** PTY 单次最多 8192 个 UTF-8 字节。按码点分块，避免切断中文或代理对。 */
export function* terminalInputChunks(text: string) {
  let chunk = "";
  let bytes = 0;
  for (const char of text) {
    const cp = char.codePointAt(0)!;
    const size = cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    if (bytes + size > 8192) {
      yield chunk;
      bytes = 0;
      chunk = "";
    }
    chunk += char;
    bytes += size;
  }
  if (chunk) yield chunk;
}
