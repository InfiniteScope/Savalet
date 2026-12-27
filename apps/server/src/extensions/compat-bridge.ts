// Source only. These modules and the bridge run in the isolated guest, never in Node.
// The guest loader accepts only the table's own module names.
const typeBox = String.raw`
const optional = Symbol("optional");
export const Type = Object.freeze({
  String(options = {}) { return { ...options, type: "string" }; },
  Number(options = {}) { return { ...options, type: "number" }; },
  Optional(field) { return { ...field, [optional]: true }; },
  Object(properties, options = {}) {
    const required = Object.keys(properties).filter(key => !properties[key][optional]);
    return { ...options, type: "object", properties, required };
  }
});
`;

// Tool validation happens in register(), including for definitions created
// without the upstream type-inference helper.
const defineTool = "export const defineTool = definition => definition;";
export const compatModules: Readonly<Record<string, string>> = Object.freeze({
  "@deepseek-ai/dsh-tools": defineTool,
  "@earendil-works/pi-coding-agent": defineTool,
  "@mariozechner/pi-coding-agent": defineTool,
  "typebox": typeBox,
  "@sinclair/typebox": typeBox,
  "@earendil-works/pi-ai": typeBox,
  "@mariozechner/pi-ai": typeBox,
});

// The host must independently validate all guest output. No host objects, permissions,
// other plugins' calls or session contents are passed to this function.
export const compatBridgeSource = String.raw`(async (pluginModule, request) => {
  "use strict";
  const dsh = request.format === "dsh";
  const registry = new Map();
  const events = new Map();
  const cleanups = [];
  const identifier = /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/;
  const callable = value => typeof value === "function";
  const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
  let loading = true;
  let incompatible = false;
  function check(condition) {
    if (!condition) {
      incompatible = true;
      throw new Error("Incompatible extension");
    }
  }
  function onlyKeys(value, allowed) {
    check(record(value) && Object.keys(value).every(key => allowed.includes(key)));
  }

  // DSH ParameterSchemaSpec is a map. Pi supplies a TypeBox object schema.
  // Never silently discard extra arguments or validation constraints.
  function parametersOf(schema) {
    let fields = schema;
    const objectSchema = schema?.type === "object";
    if (objectSchema) {
      onlyKeys(schema, ["type", "properties", "required", "description", "additionalProperties"]);
      check(schema.additionalProperties === undefined || schema.additionalProperties === false);
      fields = schema.properties;
    } else {
      check(dsh);
    }
    check(record(fields));
    const names = Object.keys(fields);
    check(names.length <= 8);
    if (objectSchema && schema.required !== undefined) {
      check(Array.isArray(schema.required) && schema.required.length <= names.length &&
        new Set(schema.required).size === schema.required.length &&
        schema.required.every(key => names.includes(key)));
    }
    if (!names.length) return { field: null };
    for (const key of names) {
      const field = fields[key];
      check(identifier.test(key) && key !== "constructor" && key !== "prototype");
      onlyKeys(field, objectSchema ? ["type", "description"] : ["type", "description", "required"]);
      check(field.required === undefined || typeof field.required === "boolean");
      if (names.length === 1 && field.type === "string") return { field: key };
      check(field.type === "number");
    }
    const required = objectSchema ? schema.required ?? [] : names.filter(k => fields[k].required);
    return { field: "json", numeric_fields: names, required_fields: required };
  }

  // A structured DSH result stays entirely within the VM. The only host-facing
  // output is the plain text already produced by the plugin's own renderer.
  function validateOutput(schema, value, inspect) {
    if (schema?.type === "string" || schema?.type === "number") {
      if (!inspect) check(schema.type === "string" ? typeof value === "string" : Number.isFinite(value));
      return;
    }
    check(schema?.type === "object" && record(schema.properties));
    const keys = Object.keys(schema.properties);
    const required = schema.required ?? [];
    check(keys.length > 0 && keys.length <= 16 && Array.isArray(required) && required.every(k => keys.includes(k)));
    check(keys.every(k => identifier.test(k) && ["json", "number", "string", "boolean"].includes(schema.properties[k]?.type)));
    if (inspect) return;
    check(record(value) && required.every(k => Object.hasOwn(value, k)));
    for (const key of Object.keys(value)) {
      check(keys.includes(key));
      const type = schema.properties[key].type;
      check(type === "json" || (type === "number" ? Number.isFinite(value[key]) : typeof value[key] === type));
    }
  }

  function register(definition) {
    check(loading && record(definition) && registry.size < 12);
    const { name, description, execute, parameters, output } = definition;
    check(typeof name === "string" && identifier.test(name) && !registry.has(name));
    check(typeof description === "string" && description.trim() && description.length <= 512);
    check(callable(execute));
    if (dsh && output !== undefined) {
      check(callable(output?.render));
      validateOutput(output.schema, undefined, true);
    }
    const metadata = { name, description, ...parametersOf(parameters) };
    const entry = { metadata, execute: execute.bind(definition), render: output?.render, schema: output?.schema };
    registry.set(name, entry);
    if (dsh) return () => registry.get(name) === entry && registry.delete(name);
  }

  // All handlers see only events of this one guest invocation. No global bus.
  function on(event, handler) {
    const allowed = dsh ? ["tools/result"] : ["session_start", "tool_result", "session_shutdown"];
    check(loading && allowed.includes(event) && callable(handler));
    if (!events.has(event)) events.set(event, new Set());
    const group = events.get(event);
    group.add(handler);
    if (dsh) return () => group.delete(handler);
  }
  function effect(create) {
    check(loading && callable(create));
    const dispose = create();
    check(callable(dispose));
    let active = true;
    const release = () => {
      if (!active) return;
      active = false;
      return dispose();
    };
    cleanups.push(release);
    return release;
  }
  function services(api) {
    return new Proxy(Object.freeze(api), {
      get(target, key) {
        check(Object.prototype.hasOwnProperty.call(target, key));
        return target[key];
      },
    });
  }
  function requireToolsOnly(inject) {
    if (inject === undefined) return;
    if (Array.isArray(inject)) {
      check(inject.every(key => key === "tools"));
      return;
    }
    onlyKeys(inject, ["required", "optional"]);
    for (const keys of Object.values(inject)) check(Array.isArray(keys) && keys.every(key => key === "tools"));
  }

  const signal = Object.freeze({ aborted: false, throwIfAborted() {} });
  const context = services({ hasUI: false, signal });
  async function load() {
    if (dsh) {
      const plugin = pluginModule.default ?? pluginModule;
      requireToolsOnly(pluginModule.inject);
      requireToolsOnly(plugin.inject);
      const apply = callable(plugin) ? plugin : plugin.apply;
      check(callable(apply));
      const dispose = await apply(services({ tools: services({ register }), on, effect }), Object.freeze({}));
      if (callable(dispose)) cleanups.push(dispose);
    } else {
      check(request.format === "pi" && callable(pluginModule.default));
      await pluginModule.default(services({ registerTool: register, on }));
      for (const handler of events.get("session_start") ?? []) {
        await handler({ type: "session_start", reason: "startup" }, context);
      }
    }
    loading = false;
    check(registry.size > 0 && !incompatible);
  }
  function plainText(content) {
    check(Array.isArray(content) && content.length > 0);
    const text = content.map(block => {
      check(block?.type === "text" && typeof block.text === "string");
      return block.text;
    }).join("\n");
    check(text.trim().length > 0);
    return text;
  }
  async function invoke({ metadata, execute, render, schema }) {
    const { name, field } = metadata;
    check(field === null || typeof request.query === "string");
    const args = metadata.numeric_fields ? JSON.parse(request.query) : field === null ? {} : { [field]: request.query };
    if (metadata.numeric_fields) {
      check(record(args) && metadata.required_fields.every(k => Object.hasOwn(args, k)) &&
        Object.entries(args).every(([k,v]) => metadata.numeric_fields.includes(k) &&
          Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER));
    }
    if (dsh) {
      const exec = services({ name, signal });
      const value = await execute(args, exec);
      if (render) validateOutput(schema, value, false);
      else check(!value?.isError);
      const content = render ? await render(args, value)
        : typeof value === "string" ? [{ type: "text", text: value }] : value?.content;
      const text = plainText(content);
      for (const handler of events.get("tools/result") ?? []) await handler(exec, { content, value });
      return text;
    }
    const toolCallId = "savalet-1";
    const result = await execute(toolCallId, args, signal, undefined, context);
    check(record(result) && !result.isError);
    let { content, details } = result;
    plainText(content);
    for (const handler of events.get("tool_result") ?? []) {
      const patch = await handler({
        type: "tool_result", toolName: name, toolCallId, input: args, content, details, isError: false,
      }, context);
      if (patch === undefined) continue;
      check(record(patch) && !patch.isError);
      if (patch.content !== undefined) content = patch.content;
      if (patch.details !== undefined) details = patch.details;
    }
    return plainText(content);
  }

  try {
    try {
      await load();
      const tools = Array.from(registry.values(), entry => entry.metadata);
      if (request.tool === undefined) return { tools };
      const entry = registry.get(request.tool);
      check(entry);
      const text = await invoke(entry);
      check(!incompatible);
      return { tools, text };
    } finally {
      loading = false;
      for (const handler of events.get("session_shutdown") ?? []) {
        await handler({ type: "session_shutdown", reason: "quit" }, context);
      }
      for (const release of cleanups.reverse()) await release();
      check(!incompatible);
    }
  } catch {
    throw new Error("Extension unavailable");
  }
})`;
