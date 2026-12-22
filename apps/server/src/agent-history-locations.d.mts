export interface HistoryLocation {
  roots?: string[];
  id?: string;
  invalid?: true;
  name?: string;
}
export function defaultRoots(home: string, client: string): string[];
export function historyLocation(home: string, client: string, env: NodeJS.ProcessEnv): HistoryLocation;
