export interface Output { out(line: string): void; err(line: string): void }
export const terminal: Output = {
  out(line) { process.stdout.write(line + "\n"); },
  err(line) { process.stderr.write(line + "\n"); },
};

// Used for diagnostics before strict parsing succeeds. After --, every word is data.
export function optionValue(argv: readonly string[], flag: string) {
  for (const [i, arg] of argv.entries()) {
    if (arg === "--") break;
    if (arg === flag) return argv[i + 1];
    if (arg.startsWith(flag + "=")) return arg.slice(flag.length + 1);
  }
}
