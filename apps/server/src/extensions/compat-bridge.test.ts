import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compatBridgeSource, compatModules } from "./compat-bridge.ts";
import { acceptsInput, inspectRuntime, runRuntime, validRuntime } from "./compat.ts";

const launcher = fileURLToPath(new URL("./compat-worker.mjs", import.meta.url));

// Run the real launcher. Neither the fixtures nor shipped examples are imported by Node.
function run(format: "pi" | "dsh", source: string, tool?: string, query?: string, entry = "index.js") {
  const payload = { source, format, entry, bridge: compatBridgeSource, modules: compatModules, tool, query };
  const result = spawnSync(process.execPath, [launcher], {
    input: JSON.stringify(payload), encoding: "utf8", timeout: 10_000, windowsHide: true,
    env: { TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

for (const format of ["dsh", "pi"] as const) {
  test(`the standalone ${format} example registers and runs in an isolated guest`, () => {
    const name = format === "pi" ? "lookup_term_pi" : "lookup_term";
    const path = new URL(`../../../../examples/compat/${format}-glossary/index.js`, import.meta.url);
    const source = readFileSync(path, "utf8");
    const tools = [{ name, description: "Look up the expansion of API or SDK in the bundled glossary.", field: "query" }];
    assert.deepEqual(run(format, source), { value: { tools } });
    assert.deepEqual(run(format, source, name, " API "), {
      value: { tools, text: "Application Programming Interface" },
    });
  });
}

test("CommonJS can load the in-guest helpers, never Node packages", () => {
  const source = [
    "const {defineTool} = require('@deepseek-ai/dsh-tools');",
    "exports.apply = ctx => {ctx.tools.register(defineTool({",
    "name:'simple', description:'A basic tool', parameters:{}, execute:()=> 'ok'",
    "}));};",
  ].join("\n");
  for (const entry of ["plugin.cjs", "lib/index.js"]) {
    assert.equal(run("dsh", source, "simple", undefined, entry).value.text, "ok");
    assert.equal(run("dsh", "require('node:fs');\n" + source, undefined, undefined, entry).error, "COMPAT_UNSUPPORTED");
  }
});

test("Pi's typed defineTool helper works with a single TypeScript entry and either package scope", () => {
  for (const scope of ["earendil-works", "mariozechner"]) {
    const source = `
      import { Type } from "@${scope}/pi-ai";
      import { type ExtensionAPI, defineTool } from "@${scope}/pi-coding-agent";
      const word = defineTool({
        name: "letters", description: "Count letters", parameters: Type.Object({ word: Type.String() }),
        execute(_id: string, params: {word: string}) {
          return { content: [{ type: "text", text: String(params.word.length) }] };
        }
      });
      export default (pi: ExtensionAPI) => pi.registerTool(word);
    `;
    assert.deepEqual(run("pi", source, "letters", "blue", "index.ts"), {
      value: { tools: [{ name: "letters", description: "Count letters", field: "word" }], text: "4" },
    });
  }
});

test("Cordis lifecycle, non-query parameter name, canonical string output and result observer", () => {
  const source = `
    export default {
      inject: { required: ["tools"] },
      apply(ctx) {
        let active = false;
        let observed = false;
        ctx.effect(() => {
          active = true;
          return () => { if (!observed) throw Error(); };
        });
        const stale = ctx.tools.register({
          name: "first", description: "Removed", parameters: {}, execute() { throw Error(); }
        });
        stale();
        ctx.tools.register({
          name: "spell", description: "Spell a word", parameters: { word: { type: "string" } },
          output: {
            schema: { type: "string" },
            render: (args, value) => [{ type: "text", text: args.word + ": " + value }],
          },
          execute: async (args, exec) => active && !exec.signal.aborted ? args.word.toUpperCase() : ""
        });
        ctx.on("tools/result", (exec, result) => {
          observed = exec.name === "spell" && result.content[0].text === "two: TWO";
        });
      }
    };
  `;
  assert.deepEqual(run("dsh", source, "spell", "two"), {
    value: { tools: [{ name: "spell", description: "Spell a word", field: "word" }], text: "two: TWO" },
  });
});

test("Pi session startup, optional TypeBox field, async tool and tool_result patch", () => {
  const source = `
    import { Type } from "@sinclair/typebox";
    export default async function(pi) {
      let ready = false;
      pi.on("session_start", (event, ctx) => { ready = event.type === "session_start" && !ctx.hasUI; });
      pi.registerTool({
        name: "echo", label: "Echo", description: "Repeat input",
        parameters: Type.Object({ term: Type.Optional(Type.String()) }),
        async execute(id, params, signal, _, ctx) {
          if (!ready || ctx.hasUI || signal.aborted || !id) throw Error();
          return { content: [{ type: "text", text: params.term }] };
        }
      });
      pi.on("tool_result", event => ({
        content: [...event.content, { type: "text", text: event.toolName }],
      }));
    }
  `;
  assert.deepEqual(run("pi", source, "echo", "ok"), {
    value: { tools: [{ name: "echo", description: "Repeat input", field: "term" }], text: "ok\necho" },
  });
  const shutdown = source.replace('let ready = false;', 'pi.on("session_shutdown", () => {throw Error()}); let ready = false;');
  assert.deepEqual(run("pi", shutdown), { error: "COMPAT_UNSUPPORTED" });
});

test("probe never executes the tool, even for zero arguments, and errors are opaque", () => {
  const source = `export function apply(ctx) {
    ctx.tools.register({ name: "help", description: "Describe inputs", parameters: {},
      execute() { throw Error("sensitive message"); } });
  }`;
  assert.deepEqual(run("dsh", source), {
    value: { tools: [{ name: "help", description: "Describe inputs", field: null }] },
  });
  for (const name of ["help", "missing"]) {
    assert.deepEqual(run("dsh", source, name), { error: "COMPAT_FAILED" });
  }
});

test("incompatible dependencies, hidden service access and global hooks are rejected", () => {
  const plugin = `export function apply(ctx) {
    ctx.tools.register({ name: "echo", description: "Echo", parameters: {}, execute() { return "ok" } });
  }`;
  for (const extra of [
    'export const inject = ["tools", "webServer"];',
    'import "node:fs";',
  ]) {
    assert.deepEqual(run("dsh", extra + plugin), { error: "COMPAT_UNSUPPORTED" });
  }
  for (const operation of ['ctx.on("tools/pre-execute", () => {});', "void ctx.terminal;"]) {
    const source = plugin.replace("ctx.tools.register", `try { ${operation} } catch {} ctx.tools.register`);
    assert.deepEqual(run("dsh", source), { error: "COMPAT_UNSUPPORTED" });
  }
  const pi = `export default function(pi) {
    pi.registerTool({name: "a", description: "a", parameters: {type:"object", properties:{}}, execute() {}});
    pi.on("before_agent_start", () => {});
  }`;
  assert.deepEqual(run("pi", pi), { error: "COMPAT_UNSUPPORTED" });
});

test("invalid declarations and non-text results are not silently projected", () => {
  const source = `export function apply(ctx) {
    const tool = { name: "echo", description: "Echo", parameters: {},
      execute() { return { content: [{ type: "text", text: "ok" }, { type: "image", data: "..." }] }; } };
    ctx.tools.register(tool);
  }`;
  for (const changed of [
    source.replace("parameters: {}", 'parameters: { a: { type: "string" }, b: { type: "string" } }'),
    source.replace("parameters: {}", 'parameters: { q: {type: "number", minimum: 1} }'),
    source.replace("parameters: {}", 'parameters: { q: {type: "number"}, x: {type: "string"} }'),
    source.replace("parameters: {}", 'parameters: { q: {type: "string", enum: ["red"]} }'),
    source.replace('name: "echo"', 'name: "../invalid"'),
    source.replace('description: "Echo"', 'description: "a".repeat(513)'),
    source.replace("ctx.tools.register(tool);", "ctx.tools.register(tool);ctx.tools.register(tool);"),
    source.replace("ctx.tools.register(tool);", 'for (let i=0;i<13;i++)ctx.tools.register({...tool,name:"t"+i});'),
  ]) {
    assert.deepEqual(run("dsh", changed), { error: "COMPAT_UNSUPPORTED" });
  }
  assert.deepEqual(run("dsh", source, "echo"), { error: "COMPAT_FAILED" });
});

test("fixed numeric inputs and a structured DSH result stay in the guest, only rendered text crosses back", async () => {
  const source = `
    export function apply(ctx) {
      ctx.tools.register({
        name: "area", description: "Rectangle area",
        parameters: { width: { type: "number", required: true }, height: { type: "number" } },
        output: {
          schema: { type: "object", properties: { output: { type: "json" } }, required: ["output"] },
          render: (_, v) => [{ type: "text", text: "Area = " + v.output.area }]
        },
        execute({width,height=2}) { return { output: { area: width * height, internal: "unrendered" } }; }
      });
    }`;
  const signal = new AbortController().signal;
  const runtime = await inspectRuntime("dsh", "index.js", source, signal);
  const tool = runtime.tools[0]!;
  assert.equal(tool.field, "json");
  assert.deepEqual(tool.numeric_fields, ["width", "height"]);
  assert.deepEqual(tool.required_fields, ["width"]);
  assert.ok(validRuntime(runtime));
  for (const bad of [undefined, "{}", "15", "[]", '{"width":"7"}', '{"width":true}', '{"width":{"n":7}}',
    '{"width":1,"width":2}', '{"width":1,"extra":2}', '{"width":1e999}', '{"width":9007199254740992}']) {
    assert.equal(acceptsInput(tool, bad), false);
  }
  assert.ok(acceptsInput(tool, '{"width":-2.5}'));
  assert.equal(await runRuntime("dsh", runtime, "area", '{"height":3,"width":4.5}', signal), "Area = 13.5");
  for (const invalid of [{ numeric_fields: [] }, { required_fields: ["missing"] },
    { numeric_fields: ["width", "width"] }, { numeric_fields: ["width", "constructor"] }]) {
    assert.equal(validRuntime({ ...runtime, tools: [{ ...tool, ...invalid }] }), false);
  }
  const mismatched = { ...runtime, tools: [{ ...tool, required_fields: [] }] };
  await assert.rejects(runRuntime("dsh", mismatched, "area", '{"width":3}', signal), /PLUGIN_UNAVAILABLE/);
});

test("Pi TypeBox numbers support empty optional arguments and reject unknown keys", async () => {
  const source = `
    import { Type } from "typebox";
    export default pi => pi.registerTool({
      name: "square", description: "Square a number",
      parameters: Type.Object({ x: Type.Optional(Type.Number()) }),
      execute(_, {x=3}) { return { content: [{type:"text",text:String(x*x)}] }; }
    });`;
  const signal = new AbortController().signal;
  const runtime = await inspectRuntime("pi", "index.js", source, signal);
  assert.equal(await runRuntime("pi", runtime, "square", "{}", signal), "9");
  assert.equal(await runRuntime("pi", runtime, "square", '{"x":-2.5}', signal), "6.25");
  await assert.rejects(runRuntime("pi", runtime, "square", '{"y":1}', signal), /INVALID_ARGUMENTS/);
});

test("DSH object output is rendered only with its declared fields and plain-text renderer", () => {
  const source = `
    export function apply(ctx) {
      ctx.tools.register({name:"read",description:"Show a label",parameters:{},
        output:{schema:{type:"object",properties:{label:{type:"string"}},required:["label"]},
          render:(_, v) => [{type:"text",text:v.label}]},
        execute:()=>({label:"green"})});
    }`;
  assert.equal(run("dsh", source, "read").value.text, "green");
  for (const result of ['{}', '{label:5}', '{label:"green",other:1}']) {
    assert.equal(run("dsh", source.replace('{label:"green"}', result), "read").error, "COMPAT_FAILED");
  }
  assert.equal(run("dsh", source.replace('type:"text"', 'type:"image"'), "read").error, "COMPAT_FAILED");
});
