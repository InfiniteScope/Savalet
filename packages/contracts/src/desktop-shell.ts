/** Owner-local UI commands. The desktop bridge supplies plugin state itself. */
export type DesktopCloseMode = "ask" | "tray" | "exit";
export type NotificationStyle = "system" | "popup";
export type CompanionHotkey = "space" | "j" | "off";
export type DesktopTarget = "main" | "new_chat" | "search" | "discovery" | "settings" | "models" | "plugins" | "session";
export type FontScale = "sm" | "md" | "lg" | "xl";

export interface DesktopShellState {
  close_mode: DesktopCloseMode;
  /** Missing on legacy shells. Null until the first explicit device choice. */
  notify_on_complete?: boolean | null;
  font_scale?: FontScale | null;
  /** Only Windows hosts offering both delivery methods return a style. */
  notification_style?: NotificationStyle | null;
  tray_available: boolean;
  hotkey: CompanionHotkey;
  hotkey_active: boolean;
  companion_enabled: boolean;
  companion_visible: boolean;
  expanded: boolean;
  english: boolean;
  dark: boolean;
  mac: boolean;
  asking: boolean;
}

export type DesktopShellRequest =
  | { action: "connect"; dark: boolean; english: boolean }
  | { action: "status" | "reveal" | "hide" | "reset" | "expand" | "collapse" | "drag" }
  | { action: "preferences"; close_mode?: DesktopCloseMode; hotkey?: CompanionHotkey; notify_on_complete?: boolean; notification_style?: NotificationStyle; font_scale?: FontScale }
  | { action: "decide"; decision: DesktopCloseMode; remember: boolean }
  | { action: "show"; target: DesktopTarget; session_id?: string };

export type DesktopShellEvent =
  | { action: "closing" | "quick" }
  | { action: "changed"; state: DesktopShellState }
  | { action: "open"; target: DesktopTarget; session_id?: string };

export interface DesktopCapture {
  file_name: string;
  text: string;
  warnings: string[];
}
