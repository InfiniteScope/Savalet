import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";
import { WebglAddon } from "@xterm/addon-webgl";
import { openDesktopPtyStream } from "../lib/api.ts";
import { terminalMenus } from "../lib/terminalMenu.ts";
import { connectTerminal } from "../lib/terminalStream.ts";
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
  conptyBuild?: number;
  visible: boolean;
  paused: boolean;
  alive: boolean;
  en: boolean;
  theme: Theme;
  onExit: (code?: number | null) => void;
}

export default function TerminalView({ id, conptyBuild, visible, paused, alive, en, theme, onExit }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const stream = useRef<ReturnType<typeof connectTerminal> | null>(null);
  const exit = useRef(onExit);
  const [error, setError] = useState("");
  const [disconnected, setDisconnected] = useState(false);
  const [dropped, setDropped] = useState(false);
  const [started, setStarted] = useState(visible);
  useEffect(() => { exit.current = onExit; }, [onExit]);
  useEffect(() => { if (visible) setStarted(true); }, [visible]);

  useEffect(() => {
    if (!started || !host.current) return;
    const term = new Terminal({
      fontFamily: '"Cascadia Mono", Consolas, "Microsoft YaHei UI", monospace',
      fontSize: 14, lineHeight: 1, letterSpacing: 0, customGlyphs: true,
      minimumContrastRatio: 4.5, rescaleOverlappingGlyphs: true,
      windowsPty: conptyBuild ? { backend: "conpty", buildNumber: conptyBuild } : undefined,
      cursorBlink: true, cursorStyle: "bar", drawBoldTextInBrightColors: false,
      scrollback: 6000, theme: colors[theme], allowProposedApi: true, disableStdin: true,
      linkHandler: { activate() {} },
    });
    terminal.current = term;
    fit.current = new FitAddon();
    term.loadAddon(fit.current);
    term.loadAddon(new UnicodeGraphemesAddon());
    const element = host.current;
    term.open(element);
    terminalMenus.set(element, term);
    try {
      const renderer = new WebglAddon();
      renderer.onContextLoss(() => renderer.dispose());
      term.loadAddon(renderer);
    } catch {
      // WebView2 can have GPU acceleration disabled. Keep the DOM renderer.
    }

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

    let disposed = false;
    let replay = false;
    const connection = connectTerminal(cursor => openDesktopPtyStream(id, cursor), {
      ready(connected) {
        term.options.disableStdin = !connected;
        setDisconnected(!connected);
      },
      write(frame, parsed) {
        if (frame.dropped) setDropped(true);
        // Historical DA, DSR and colour queries must not inject replies into
        // the shell. Live queries are answered by xterm at its actual cursor.
        replay = frame.replay;
        term.write(frame.text, () => {
          if (disposed) return;
          replay = false;
          parsed();
        });
      },
      exit(code) {
        term.options.disableStdin = true;
        exit.current(code);
      },
    });
    stream.current = connection;
    term.onData(data => { if (!replay) connection.input(data); });
    return () => {
      disposed = true;
      connection.dispose();
      terminalMenus.delete(element);
      term.dispose();
      terminal.current = null;
      fit.current = null;
      stream.current = null;
    };
  }, [started, id]);

  useEffect(() => {
    const term = terminal.current;
    const element = host.current;
    if (!term || !visible || !element) return;
    term.options.theme = colors[theme];
    let frame = 0;
    function resize() {
      if (!term || !element?.clientWidth || !element.clientHeight) return;
      const size = fit.current?.proposeDimensions();
      if (!size) return;
      const cols = Math.min(512, Math.max(20, size.cols));
      const rows = Math.min(200, Math.max(5, size.rows));
      if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows);
      if (alive) stream.current?.resize(cols, rows);
    }
    resize();
    term.refresh(0, term.rows - 1);
    if (paused) term.blur();
    else if (alive) term.focus();
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(resize);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      term.blur();
    };
  }, [id, visible, started, theme, alive, paused]);

  return (
    <div className="v2-term-view" hidden={!visible}>
      {(error || disconnected || dropped) && <div className="v2-term-notice" role="status">
        {error || (disconnected && (en ? "Terminal disconnected. Reconnecting…" : "终端连接中断，正在重连…")) || (en ? "Older output expired" : "早期输出超出缓冲区，已显示可用部分")}
        <button onClick={() => { setError(""); setDropped(false); }}>×</button>
      </div>}
      <div className="v2-term-host" inert={paused} ref={host} />
    </div>
  );
}
