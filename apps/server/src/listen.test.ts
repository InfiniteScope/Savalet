import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import test from "node:test";
import { listenHttp } from "./listen.ts";

test("ephemeral HTTP retries a browser-blocked port without disposing application services", async t => {
  const server = createServer((_req, res) => res.end("ready"));
  t.after(() => { server.close(); });
  const address = server.address.bind(server);
  let retries = 0;
  t.mock.method(server, "address", () => {
    if (retries++ === 0) return { port: 6000, address: "127.0.0.1", family: "IPv4" };
    return address();
  });
  const result = await listenHttp(server, 0, "127.0.0.1");
  assert.ok(retries >= 2);
  assert.equal(await (await fetch(`http://127.0.0.1:${result.port}`)).text(), "ready");
});

test("bounded retry closes the last unusable listener", async t => {
  const server = createServer();
  t.mock.method(server, "address", () => ({ port: 10080, address: "127.0.0.1", family: "IPv4" }));
  await assert.rejects(listenHttp(server, 0, "127.0.0.1"), /浏览器禁用/);
  assert.equal(server.listening, false);
});
