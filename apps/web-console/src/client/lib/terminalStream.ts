import type { DesktopPtyFrame } from "./api.ts";
import { terminalInputChunks } from "./terminalInput.ts";

interface TerminalSink {
  write: (frame: DesktopPtyFrame, parsed: () => void) => void;
  ready: (connected: boolean) => void;
  exit: (code?: number | null) => void;
}

/** Resume output from the last enqueued cursor. Never replay keystrokes across connections. */
export function connectTerminal(open: (cursor: number) => WebSocket, sink: TerminalSink) {
  let socket: WebSocket | undefined;
  let cursor = 0;
  let retry = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let size: { cols: number; rows: number } | undefined;

  function send(command: object) {
    if (socket?.readyState === 1) socket.send(JSON.stringify(command));
  }

  function connect() {
    const current = socket = open(cursor);
    current.onopen = () => {
      if (socket !== current) return;
      retry = 0;
      if (size) send({ type: "resize", ...size });
      sink.ready(true);
    };
    current.onmessage = event => {
      if (socket !== current) return;
      const frame: DesktopPtyFrame = JSON.parse(event.data);
      cursor = frame.cursor;
      sink.write(frame, () => {
        // A slow renderer can hold up output, never input. A late callback
        // from a previous socket must not acknowledge the new connection.
        if (socket === current && frame.alive) send({ type: "ack", cursor: frame.cursor });
      });
      if (!frame.alive) {
        socket = undefined;
        current.close();
        sink.exit(frame.exit_code);
      }
    };
    current.onclose = () => {
      if (socket !== current) return;
      socket = undefined;
      sink.ready(false);
      timer = setTimeout(connect, Math.min(5000, 250 * 2 ** retry++));
    };
  }
  connect();
  return {
    input(data: string) {
      for (const chunk of terminalInputChunks(data)) send({ type: "input", data: chunk });
    },
    resize(cols: number, rows: number) {
      if (size?.cols === cols && size.rows === rows) return;
      size = { cols, rows };
      send({ type: "resize", ...size });
    },
    dispose() {
      clearTimeout(timer);
      const current = socket;
      socket = undefined;
      current?.close();
    },
  };
}
