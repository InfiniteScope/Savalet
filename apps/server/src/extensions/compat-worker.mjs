// One trusted Node launcher per inspection/call. User code is only ever a
// virtual module in QuickJS. Do not expose host functions, objects or loaders.
import { stripTypeScriptTypes } from "node:module";
import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";

// CommonJS plugins compiled by TypeScript often call require() for the
// registration helpers. This function writes guest source only. There is
// no fallback from the virtual table to the operating system's resolver.
function commonJS(source, modules) {
  const names = Object.keys(modules);
  const imports = names.map((name, i) => "import * as api" + i + " from " + JSON.stringify(name) + ";");
  const table = names.map((name, i) => "[" + JSON.stringify(name) + ",api" + i + "]");
  return imports.join("\n") + "\nconst dependencies=new Map([" + table.join(",") + "]);\n" +
    "const unit={exports:{}};\n(function(module,exports,require){\n" + source +
    "\n})(unit,unit.exports,name=>{if(!dependencies.has(name))throw Error();return dependencies.get(name)});\n" +
    "export default unit.exports?.__esModule ? unit.exports.default ?? unit.exports : unit.exports;";
}

async function execute({ format, entry, source, modules, bridge, tool, query }) {
  const code = entry.endsWith(".ts") ? stripTypeScriptTypes(source)
    : entry.endsWith(".cjs") || (entry.endsWith(".js") && /^\s*(?:module\.exports\s*=|exports\.\w+\s*=)/m.test(source) &&
        !/^\s*(?:import\s|export\s)/m.test(source)) ? commonJS(source, modules) : source;
  const engine = await newQuickJSWASMModuleFromVariant(variant);
  const rt = engine.newRuntime();
  rt.setMemoryLimit(16 << 20);
  rt.setMaxStackSize(512 << 10);
  const deadline = Date.now() + 400;
  let timedOut = false;
  rt.setInterruptHandler(() => (timedOut ||= Date.now() > deadline));
  rt.setModuleLoader(name => {
    if (name === "plugin-entry") return code;
    if (Object.hasOwn(modules, name)) return modules[name];
    throw Error("Unsupported import");
  });
  const vm = rt.newContext();
  let promise;
  const fail = () => ({ error: timedOut ? "COMPAT_TIMEOUT" : tool ? "COMPAT_FAILED" : "COMPAT_UNSUPPORTED" });
  try {
    const input = JSON.stringify({ format, tool, query });
    const start = '(async()=>{const encode = JSON.stringify; const invoke = (' + bridge + ');\n' +
      'const plugin = await import("plugin-entry");return encode(await invoke(plugin,' + input + '));})()';
    const run = vm.evalCode(start, "inspect.js", { type: "global" });
    if (run.error) { run.error.dispose(); return fail(); }
    promise = run.value;
    let jobs = 0;
    while (rt.hasPendingJob()) {
      if (Date.now() > deadline || ++jobs > 2048) return { error: "COMPAT_TIMEOUT" };
      const result = rt.executePendingJobs(1);
      if (result.error) { result.error.dispose(); return fail(); }
    }
    if (timedOut) return fail();
    const state = vm.getPromiseState(promise);
    if (state.type === "pending") return fail();
    if (state.type === "rejected") { state.error.dispose(); return fail(); }
    const out = state.value;
    try {
      if (vm.typeof(out) !== "string") return fail();
      const value = vm.getString(out);
      if (Buffer.byteLength(value) > 48 * 1024) return fail();
      return { value: JSON.parse(value) };
    } finally { out.dispose(); }
  } finally {
    promise?.dispose();
    vm.dispose();
    rt.dispose();
  }
}

try {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    if ((length += chunk.length) > 1024 * 1024) throw Error();
    chunks.push(chunk);
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const response = await execute(payload).catch(() => ({
    error: payload.tool ? "COMPAT_FAILED" : "COMPAT_UNSUPPORTED",
  }));
  process.stdout.write(JSON.stringify(response));
} catch {
  process.stdout.write('{"error":"COMPAT_FAILED"}');
}
