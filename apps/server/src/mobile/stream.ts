import type { ServerResponse } from "node:http";
import { PeerError } from "./library.ts";

export type StreamChunk = { type: "text" | "thinking" | "status" | "tool"; text: string };
export type SendChunk = (chunk: StreamChunk, allowed?: () => boolean) => void;

// The phone reads one bounded NDJSON frame at a time. Coalesce tiny provider
// deltas, but flush immediately on phase changes. Never retain a second copy of
// a reasoning transcript, and never retry a partially delivered generation.
export function phoneStream(res: ServerResponse) {
  let buffered: StreamChunk | undefined;
  let guard: (() => boolean) | undefined;
  let sent = 0;
  let timer: NodeJS.Timeout | undefined;
  let failed = false;
  function write(value: unknown) {
    const line = JSON.stringify(value) + "\n";
    const count = Buffer.byteLength(line);
    if (res.destroyed || res.writableEnded || failed) return;
    if (count > 250_000 || sent + count > 1_000_000 || res.writableLength > 512_000) {
      failed = true;
      if (res.headersSent) res.end('{"type":"error","error":"too_large"}\n');
      else res.writeHead(413, { "Content-Type": "application/json" }).end('{"error":"too_large"}');
      return;
    }
    if (!res.headersSent) res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no",
    });
    sent += count;
    res.write(line);
  }
  function discard() {
    clearTimeout(timer);
    timer = undefined;
    buffered = undefined;
    guard = undefined;
  }
  function flush() {
    // A grant may have been withdrawn while the last tokens were buffered.
    if (buffered && (!guard || guard())) write(buffered);
    discard();
  }
  res.once("close", discard);
  return {
    send(value: StreamChunk, allowed?: () => boolean) {
      if (res.destroyed || failed || !value.text) return;
      if (buffered && buffered.type !== value.type) flush();
      if (value.type === "status" || value.type === "tool") {
        if (!allowed || allowed()) write(value);
        return;
      }
      guard = allowed;
      if (!buffered) buffered = { ...value };
      else buffered.text += value.text;
      if (buffered.text.length >= 2048) flush();
      else timer ??= setTimeout(flush, 32);
    },
    done(value: object) {
      flush();
      write({ ...value, type: "done" });
      if (!res.writableEnded) res.end();
    },
    fail(error: PeerError) {
      discard();
      if (!res.headersSent) return false;
      if (!res.writableEnded) res.end(JSON.stringify({ type: "error", error: error.message }) + "\n");
      return true;
    },
  };
}
