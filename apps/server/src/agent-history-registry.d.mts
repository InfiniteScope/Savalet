interface HistoryLayout {
  root: string[];
  dirs: RegExp[];
  file: RegExp;
  companion?: string;
}
export const historyLayouts: Readonly<Record<string, HistoryLayout>>;
export function historyLayout(client: string): HistoryLayout;
export function matchesHistoryPath(spec: HistoryLayout, segments: string[]): boolean;
export function companionName(spec: HistoryLayout, parent: string): string | undefined;
