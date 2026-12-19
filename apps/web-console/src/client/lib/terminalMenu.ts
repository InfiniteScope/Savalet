import type { Terminal } from "@xterm/xterm";

// Keep xterm out of the main bundle. Its selection and paste protocol are not DOM editing.
export const terminalMenus = new WeakMap<Element, Terminal>();

export function canPasteTerminalText(value: string) {
  // No key sequences, tabs or line endings that can execute a command.
  return !!value && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value);
}
