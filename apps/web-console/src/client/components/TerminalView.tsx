import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { fetchDesktopPtyOutput, resizeDesktopPtySession, sendDesktopPtyInput } from "../lib/api.ts";
import { terminalInputChunks } from "../lib/terminalInput.ts";
import type { Theme } from "../lib/theme.ts";

const colors = {
  light: {
    background: "#ffffff", foreground: "#202020", cursor: "#11665e", selectionBackground: "#c5dfd9",
    black: "#161b22", red: "#b42339", green: "#187250", yellow: "#925900", blue: "#2456b5",
    magenta: "#8e3984", cyan: "#006c83", white: "#515960", brightBlack: "#69737a",
    brightRed: "#c9263d", brightGreen: "#088355", brightYellow: "#996200", brightBlue: "#2965cc",
    brightMagenta: "#9f4596", brightCyan: "#007789", brightWhite: "#242d39",
  },
  dark: {
    background: "#1b1b1b", foreground: "#e6e6e6", cursor: "#85cfc1", selectionBackground: "#34524c",
    red: "#ff8585", green: "#81d9a9", yellow: "#edc875", blue: "#82b6ff", magenta: "#dda4f9", cyan: "#7ed9e8",
    brightBlack: "#9ba7b5",
  },
};

interface Props {
  id: string;
  visible: boolean;
  paused: boolean;
  alive: boolean;
  en: boolean;
  theme: Theme;
  onExit: (code?: number | null) => void;
}

export default function TerminalView({ id, visible, paused, alive, en, theme, onExit }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const cursor = useRef(0);
  const exit = useRef(onExit);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [dropped, setDropped] = useState(false);
  const [started, setStarted] = useState(visible);
  useEffect(() => { exit.current = onExit; }, [onExit]);
  useEffect(() => { if (visible) setStarted(true); }, [visible]);

  useEffect(() => {
    if (!started || !host.current) return;
    let disposed = false;
    const term = new Terminal({
      fontFamily: '"Cascadia Mono", Consolas, "Microsoft YaHei UI", monospace',
      fontSize: 13, lineHeight: 1.18, cursorBlink: true, cursorStyle: "bar",
      scrollback: 6000, theme: colors[theme], allowProposedApi: false,
      linkHandler: { activate() {} },
    });
    terminal.current = term;
    fit.current = new FitAddon();
    term.loadAddon(fit.current);
    term.open(host.current);
    // ConPTY 的位置和设备查询已由宿主回复，回放历史时也不能再向 shell 注入应答。
    term.parser.registerCsiHandler({ final: "c" }, () => true);
    term.parser.registerCsiHandler({ final: "n" }, params => params[0] === 6);
    term.parser.registerOscHandler(52, () => true);
    term.attachCustomKeyEventHandler(event => {
      if (event.ctrlKey && event.key.toLowerCase() === "c" && term.hasSelection()) {
        if (event.type === "keydown") {
          event.preventDefault();
          navigator.clipboard.writeText(term.getSelection()).catch(err => setError(String(err)));
        }
        return false;
      }
      return true;
    });

    // 同一会话只允许一个输入请求在途。发送失败后丢弃排队内容，避免残缺命令继续执行。
    let pending = "";
    let sending = false;
    term.onData(async data => {
      pending += data;
      if (sending) return;
      sending = true;
      try {
        while (pending && !disposed) {
          const batch = pending;
          pending = "";
          for (const chunk of terminalInputChunks(batch)) {
            if (disposed) return;
            await sendDesktopPtyInput(id, chunk);
          }
        }
      } catch (err) {
        pending = "";
        if (!disposed) setError(String(err));
      } finally {
        sending = false;
      }
    });
    return () => {
      disposed = true;
      term.dispose();
      terminal.current = null;
      cursor.current = 0;
    };
  }, [started, id]);

  useEffect(() => {
    const term = terminal.current;
    if (!term || !visible || !host.current) return;
    if (paused) {
      term.options.disableStdin = true;
      return;
    }
    term.options.theme = colors[theme];
    term.options.disableStdin = !alive;
    let timer = 0;
    function resize() {
      const size = fit.current?.proposeDimensions();
      if (!size || !term || !host.current?.clientWidth) return;
      const cols = Math.min(240, Math.max(40, size.cols));
      const rows = Math.min(80, Math.max(10, size.rows));
      term.resize(cols, rows);
      clearTimeout(timer);
      if (alive) timer = window.setTimeout(() => {
        resizeDesktopPtySession(id, cols, rows).catch(err => setError(String(err)));
      }, 80);
    }
    resize();
    term.focus();
    const observer = new ResizeObserver(resize);
    observer.observe(host.current);
    return () => { observer.disconnect(); clearTimeout(timer); };
  }, [id, visible, started, theme, alive, paused]);

  useEffect(() => {
    const term = terminal.current;
    if (!visible || !term || paused) return;
    let cancelled = false;
    let timer = 0;
    let idle = 0;
    async function read() {
      if (cancelled || !term) return;
      try {
        const page = await fetchDesktopPtyOutput(id, cursor.current);
        if (cancelled) return;
        setReadError("");
        if (page.dropped) setDropped(true);
        const text = page.chunks.map(c => c.data).join("");
        cursor.current = page.next_cursor;
        if (text) term.write(text);
        if (!page.alive) {
          term.options.disableStdin = true;
          exit.current(page.exit_code);
          return;
        }
        idle = text ? 0 : idle + 1;
        timer = window.setTimeout(read, document.hidden ? 800 : idle < 6 ? 40 : 150);
      } catch (err) {
        if (cancelled) return;
        setReadError(String(err));
        timer = window.setTimeout(read, 1500);
      }
    }
    void read();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [id, visible, started, paused]);

  return (
    <div className="v2-term-view" hidden={!visible}>
      {(error || readError || dropped) && <div className="v2-term-notice" role="status">
        {error || readError || (en ? "Older output expired" : "早期输出超出缓冲区，已显示可用部分")}
        <button onClick={() => { setError(""); setReadError(""); setDropped(false); }}>×</button>
      </div>}
      <div className="v2-term-host" ref={host} />
    </div>
  );
}
