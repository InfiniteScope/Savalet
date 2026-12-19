import { strict as assert } from "node:assert";
import test from "node:test";
import { connectTerminal } from "./client/lib/terminalStream.ts";
import { terminalCellColor } from "./client/lib/terminalSheet.ts";

test("terminal DOM fallback applies both truecolour channels without setting arbitrary declarations", () => {
  const cell = { style: {} } as HTMLElement;
  terminalCellColor(cell, "background-color:#181818");
  terminalCellColor(cell, "color:#80e3da");
  terminalCellColor(cell, "position:fixed");
  assert.deepEqual(cell.style, { backgroundColor: "#181818", color: "#80e3da" });
});

class TestSocket {
  readyState = 0;
  sent: unknown[] = [];
  onopen = () => {};
  onclose = () => {};
  onmessage = (_event: { data: string }) => {};
  open() { this.readyState = 1; this.onopen(); }
  close() { this.readyState = 3; this.onclose(); }
  frame(cursor: number, alive = true) {
    this.onmessage({ data: JSON.stringify({ text: "世界", cursor, alive, exit_code: alive ? null : 12 }) });
  }
  send(data: string) { this.sent.push(JSON.parse(data)); }
}

test("PTY input bypasses display backpressure, acknowledgements follow parsing and resize is deduplicated", () => {
  const socket = new TestSocket();
  let parsed: (() => void) | undefined;
  const stream = connectTerminal(() => socket as unknown as WebSocket, {
    write(frame, ack) { assert.equal(frame.text, "世界"); parsed = ack; },
    ready(connected) { assert.equal(connected, true); },
    exit: () => assert.fail(),
  });
  stream.resize(90, 25);
  stream.resize(110, 33);
  socket.open();
  socket.frame(10);
  stream.resize(110, 33);
  stream.input("你好");
  assert.deepEqual(socket.sent, [{ type: "resize", cols: 110, rows: 33 }, { type: "input", data: "你好" }]);
  parsed!();
  assert.deepEqual(socket.sent.at(-1), { type: "ack", cursor: 10 });
  stream.dispose();
  assert.equal(socket.readyState, 3);
});

test("PTY resumes at the queued cursor, never resends input or stale acknowledgements and stops on exit", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sockets: TestSocket[] = [];
  const cursors: number[] = [];
  const callbacks: (() => void)[] = [];
  const exits: unknown[] = [];
  const stream = connectTerminal(cursor => {
    cursors.push(cursor);
    const socket = new TestSocket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  }, {
    ready() {},
    write(_frame, parsed) { callbacks.push(parsed); },
    exit(code) { exits.push(code); },
  });
  sockets[0].open();
  sockets[0].frame(5);
  stream.input("a");
  sockets[0].close();
  stream.input("b");
  t.mock.timers.tick(500);
  sockets[1].open();
  callbacks[0]();
  sockets[1].frame(6, false);
  callbacks[1]();
  t.mock.timers.tick(6000);
  assert.deepEqual(cursors, [0, 5]);
  assert.deepEqual(sockets[1].sent, []);
  assert.deepEqual(exits, [12]);
  stream.dispose();
});
