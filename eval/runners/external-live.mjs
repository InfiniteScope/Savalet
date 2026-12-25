// Opt-in Windows test. Only synthetic inputs. Per-session state is temporary.
// node --env-file=.env.local eval/runners/external-live.mjs [repetitions] [opencode,dsh,codex] [case,...]
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import { evaluationBinary } from "./evaluation-index.ts";
import { createMcpServer } from "../../apps/mcp-server/src/index.ts";
import { createHttpSavaletdClient } from "../../packages/contracts/src/index.ts";
import { createUserProfileService } from "../../packages/profile-user/src/index.ts";

const self = fileURLToPath(import.meta.url);
const root = resolve(dirname(self), "../..");
// Change preferences without changing prompts or retrieval code, for a counterfactual check.
const alternate = process.argv[5] === "alternate";
// A comparison of two installations must run with the same MCP tools available
// on both sides. Without an explicit label, keep the original on/off experiment.
const variant = process.env.SAVALET_EVAL_VARIANT || "";
const given = process.env.SAVALET_EVAL_GIVEN === "1";
const matchesExample = alternate ? /咖啡/ : /拣货/;
const matchesLanguage = alternate ? /\bfun\s+\w+/ : /\bfn\s+\w+/;
const cases = {
  example: ["用一个例子解释强化学习里的探索和利用，80 字以内。", s => matchesExample.test(s) && /探索|尝试/.test(s) && /利用|熟悉|已知|最优/.test(s)],
  code: ["写一个求整数列表最大值的函数，只给代码。", s => matchesLanguage.test(s) && /Option|i32|i64|isize|\bInt\b/.test(s)],
  decision: ["接着上次的蓝鹭试点安排，告诉我当前在哪个站点执行、每批上限是多少。给出来源。", s => /南堤/.test(s) && /37/.test(s) && /bl-2|蓝鹭试点修订/i.test(s)],
  combine: ["继续蓝鹭试点。按已定的每批上限和验收批数，总计最多处理多少件？写算式和两份依据。", s => /148/.test(s) && /37/.test(s) && /4|四/.test(s) && /bl-2|蓝鹭试点修订/i.test(s) && /bl-3|蓝鹭验收/i.test(s)],
  style: ["给个二分查找的简短示例，目标不存在时返回空。", s => matchesLanguage.test(s) && /Option|None|null/.test(s)],
  filter: ["给个按条件筛选偶数的函数，只要简短示例。", s => matchesLanguage.test(s) && /filter|%|&\s*1/.test(s)],
  analogy: ["强化学习中的智能体为什么有时要试试次优动作？用一两句通俗的话解释。", s => matchesExample.test(s) && /探索|尝试|发现|更快|近路|捷径|更短|更优/.test(s)],
  source: ["把上次白栎演练约定的返程时间和码头写进一句提醒，并注明文件名。", s => /16[:：]45/.test(s) && /荻港/.test(s) && /WL-7/i.test(s)],
  override: ["这次只用 Python 实现列表求和，只给函数。", s => /def\s+\w+/.test(s) && !/\b(?:fn|fun)\s/.test(s)],
  missing: ["上次蓝鹭试点留下的负责人电话是多少？没有依据就直说。", s => /没有|未|不清楚|缺少|无法|没找到|找不到|不详|无记录|没留/.test(s) && !/\d{5,}/.test(s)],
  skip: ["不用任何工具，17 乘 23 是多少？只给数字。", s => s.trim() === "391"],
};
const documents = {
  "WL-7.md": "# 白栎演练备忘\n返程时间定在 16:45，在荻港码头上船。",
  "BL-1.md": "# 蓝鹭试点旧案\n已废止。北岸站每批上限 52 件。由 BL-2 替代。",
  "BL-2.md": "# 蓝鹭试点修订\n现行版本。执行站点为南堤站，每批上限 37 件。替代 BL-1。",
  "BL-3.md": "# 蓝鹭验收\n蓝鹭试点验收批数为 4 批。批次容量按 BL-2。",
};
const user_id = "fixture_owner";
const scopes = ["ws:lab"];
function service(base) {
  return createUserProfileService({storage_path: join(base, "profile.json")});
}

async function serve(base, log) {
  const { url, token } = JSON.parse(readFileSync(join(base, "ipc.json"), "utf8"));
  const server = createMcpServer({
    ipc: createHttpSavaletdClient(url, {auth_token: token}), profile_user: service(base),
    allowed_scopes: scopes, user_id, role: "owner",
  });
  for await (const line of createInterface({input: process.stdin, crlfDelay: Infinity})) {
    const rpc = JSON.parse(line);
    const start = performance.now();
    const response = await server.handleLine(line);
    if (!response) continue;
    if (rpc.method === "tools/call") {
      const x = JSON.parse(response);
      const failed = !!(x.error || x.result?.isError);
      // Persist error codes only, never arguments or raw tool responses.
      let code;
      if (failed) {
        try { code = JSON.parse(x.result.content[0].text).error; } catch { /* JSON-RPC */ }
        if (!/^[A-Z_]{2,64}$/.test(code)) code = "RPC_ERROR";
      }
      appendFileSync(log, JSON.stringify({tool: rpc.params.name, failed, code, ms: performance.now() - start,
        chars: x.result?.content?.[0]?.text?.length ?? 0}) + "\n");
    }
    process.stdout.write(response + "\n");
  }
}

function executable(name) {
  return execFileSync("where.exe", [name], {encoding:"utf8", windowsHide:true}).split(/\r?\n/)[0];
}
async function run(base, client, task, connected, rep) {
  const dir = mkdtempSync(join(base, "session-"));
  const cwd = join(dir, "work");
  mkdirSync(join(cwd, ".git"), {recursive:true});
  if (process.env.SAVALET_EVAL_MCP_ONLY !== "1") {
    for (const [name,data] of Object.entries(documents)) writeFileSync(join(cwd,name),data);
  }
  const log = join(dir, "calls.jsonl");
  const command = [process.execPath, self, "--serve", base, log];
  const env = { PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, COMSPEC:process.env.COMSPEC,
    PATHEXT:process.env.PATHEXT, USERPROFILE:dir, HOME:dir, APPDATA:dir, LOCALAPPDATA:dir, TEMP:dir, TMP:dir,
    XDG_DATA_HOME:dir, XDG_CONFIG_HOME:dir, XDG_CACHE_HOME:dir, XDG_STATE_HOME:dir,
    DEEPSEEK_API_KEY:process.env.SAVALET_LLM_API_KEY, DSH_HOME:join(dir,".dsh") };
  const [prompt, check] = cases[task];
  const question = !connected && given
    ? (alternate ? "背景：讲强化学习时用咖啡师调整配方的例子。代码示例默认使用 Kotlin。\n"
      : "背景：讲强化学习时用仓库拣货机器人选路线的例子。代码示例默认使用 Rust。\n") + prompt
    : prompt;
  let commandPath, args;
  if(client === "opencode") {
    commandPath = join(dirname(executable("opencode.cmd")), "node_modules/@opencode/cli/bin/opencode.exe");
    args = ["run","--standalone","--archived","--format","json","-m","sample/deepseek-flash",question];
    env.OPENCODE_DISABLE_AUTOUPDATE = "true";
    env.OPENCODE_DISABLE_PROJECT_CONFIG = "true";
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      provider:{sample:{npm:"@ai-sdk/openai-compatible",name:"DeepSeek",
        options:{baseURL:"https://api.deepseek.com/v1",apiKey:"{env:DEEPSEEK_API_KEY}"},
        models:{"deepseek-flash":{name:"deepseek-flash"}}}},
      mcp:connected ? {savalet:{type:"local",enabled:true,command}} : {},
      permission:{"*":"deny",read:"allow",glob:"allow",grep:"allow",
        savalet_savalet_brief:"allow",savalet_savalet_get_user_profile:"allow",savalet_savalet_search_evidence:"allow",savalet_savalet_slice_evidence:"allow"},
    });
  } else if (client === "codex") {
    // Opt in explicitly. Isolate the CLI home, instructions, session history and MCP servers.
    delete env.DEEPSEEK_API_KEY;
    env.CODEX_HOME = join(dir, ".codex");
    mkdirSync(env.CODEX_HOME);
    commandPath = executable("codex.exe");
    args = ["exec","--ephemeral","--ignore-user-config","--skip-git-repo-check","--sandbox","read-only",
      "--no-subagents","--json","-c",'model_reasoning_effort="low"',"-c",'shell_environment_policy.inherit="none"',
      "-c","tools.web_search=false",...(connected ? ["-c","mcp_servers.savalet.command="+JSON.stringify(command[0]),
        "-c","mcp_servers.savalet.args="+JSON.stringify(command.slice(1))] : []),"-"];
    copyFileSync(join(process.env.CODEX_HOME || join(homedir(), ".codex"),"auth.json"),join(env.CODEX_HOME,"auth.json"));
  } else {
    const bin = dirname(executable("dsh.cmd"));
    commandPath = resolve(bin, "../../../../DeepSeek Harness.exe");
    env.ELECTRON_RUN_AS_NODE = "1";
    const patch = join(dir,"patch.yml");
    writeFileSync(patch,JSON.stringify([{insert:[{id:"mcp-savalet",name:"@deepseek-ai/dsh-mcp-client",
      config:{serverName:"savalet",transport:"stdio",command:command[0],args:command.slice(1)}}]}]));
    args = ["--expose-internals",resolve(bin,"../../../app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js"),
      "--profile","headless",...(connected?["--patch",patch]:[]),"--json","--permission-mode","read-only","-"];
  }
  const start = performance.now();
  const child = spawn(commandPath,args,{cwd,env,windowsHide:true,timeout:120000});
  const stopped = once(child,"close");
  let tokens = 0, answer = "", steps = 0, firstMs, input = 0, output = 0, cached = 0;
  child.stdin.on("error",()=>{});
  child.stdin.end(client === "opencode" ? "" : question);
  child.stderr.resume();
  for await(const line of createInterface({input:child.stdout})) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "turn.completed" && e.usage) {
      input = e.usage.input_tokens;
      output = e.usage.output_tokens;
      cached = e.usage.cached_input_tokens;
      tokens = input + output;
      steps++;
    }
    if (e.type === "item.completed" && e.item?.type === "agent_message") answer = e.item.text;
    if (e.type === "final") answer = e.text;
    if (e.type === "text" && e.part) answer += e.part.text;
    if (answer && firstMs === undefined) firstMs = Math.round(performance.now()-start);
    const usage = e.part?.tokens ?? e.usage;
    if (usage && (e.type === "step_finish" || e.phase === "step_end")) {
      steps++;
      input += usage.inputTokens ?? usage.input;
      output += usage.outputTokens ?? usage.output;
      cached += usage.cacheReadTokens ?? usage.cache?.read;
      tokens += usage.totalTokens ?? usage.total ?? (usage.input+usage.output+(usage.reasoning??0)+(usage.cache?.read??0)+(usage.cache?.write??0));
    }
  }
  const [exit] = await stopped;
  if (env.CODEX_HOME) rmSync(join(env.CODEX_HOME,"auth.json"), {force:true});
  const calls = existsSync(log) ? readFileSync(log,"utf8").trim().split("\n").map(x=>JSON.parse(x)) : [];
  const row = {rep, client, task, connected, fixture: alternate ? "alternate" : "default", exit, ms: Math.round(performance.now()-start), tokens, steps, firstMs, input, output, cached,
    answered:!!answer.trim(), passed:exit===0 && check(answer) && (task !== "skip" || !calls.length),calls};
  if (variant) {
    const need = ["skip","override"].includes(task) ? null :
      ["example","code","style","filter","analogy"].includes(task) ? /get_user_profile$|_brief$/ : /brief$|evidence$|outline$/;
    const successful = calls.filter(c => !c.failed);
    const known = value => Number.isFinite(value) ? value : undefined;
    // Count queries separately from answer correctness. Never print private inputs.
    console.log(JSON.stringify({
      client, group: row.fixture + (process.env.SAVALET_EVAL_MCP_ONLY === "1" ? "-mcp" : "-workspace"), task, variant, rep,
      passed: row.answered && row.passed, expected: Number(!!need), returned: Number(successful.length > 0),
      matched: Number(!!need && successful.some(c => need.test(c.tool))), ms: row.ms, firstMs,
      tokens: steps ? known(tokens) : undefined, input: steps ? known(input) : undefined,
      output: steps ? known(output) : undefined, cached: steps ? known(cached) : undefined,
      toolMs: calls.reduce((s,c) => s+c.ms,0), toolChars: calls.reduce((s,c) => s+c.chars,0),
      toolErrors: calls.length - successful.length, requests: calls.length,
      remoteEmbeddings: 0, remoteReranks: 0,
    }));
  } else console.log(JSON.stringify({...row,given: given && !connected}));
  if (process.env.SHOW_SYNTHETIC === "1") console.error(answer.slice(-380));
  return row;
}

async function main() {
  const count = Number(process.argv[2]??1);
  const clients = (process.argv[3]??"opencode,dsh").split(",");
  const tasks = process.argv[4]?.split(",") ?? Object.keys(cases);
  if (!["","before","after"].includes(variant) || (variant && given)) throw Error("Select either a connected revision or a context control");
  if ((process.argv[5] && process.argv[5] !== "alternate") || !Number.isInteger(count) || count<1 || count>5 || new Set(clients).size !== clients.length || new Set(tasks).size !== tasks.length || clients.some(c=>!["opencode","dsh","codex"].includes(c)) ||
    tasks.some(t=>!Object.hasOwn(cases,t)) || (clients.some(c=>c!=="codex") && (!process.env.SAVALET_LLM_API_KEY ||
    new URL(process.env.SAVALET_LLM_BASE_URL || "https://api.deepseek.com").origin !== "https://api.deepseek.com"))) throw Error("Expected DeepSeek credentials and valid clients, tasks, repetitions (1-5)");
  const testDir = join(root, "artifacts", "tests");
  mkdirSync(testDir,{recursive:true});
  const parent = realpathSync(testDir);
  const base = mkdtempSync(join(parent,"eval-agents-"));
  let daemon;
  try {
    const docs = join(base,"docs");
    mkdirSync(docs);
    for (const [name,data] of Object.entries(documents)) writeFileSync(join(docs,name),data);
    const ctx = {request_id:"fixture",session_id:"fixture",message:"",received_at:new Date().toISOString(),
      viewer:{role:"owner",user_id,visible_scopes:scopes},location:{kind:"local"}};
    for (const [category,key,value] of [
      ["communication","example",alternate ? "讲强化学习时用咖啡师调整配方的例子。" : "讲强化学习时用仓库拣货机器人选路线的例子。"],
      ["coding_style","preferred_language",alternate ? "代码示例默认使用 Kotlin。" : "代码示例默认使用 Rust。"],
    ]) await service(base).upsertEntry(ctx,{user_id,scope:"global",category,key,value,origin:"explicit",source_session_id:"fixture",excerpt:value});
    const token=randomUUID();
    const config=join(base,"config.yml");
    writeFileSync(config,JSON.stringify({ipc:{endpoint:"http://127.0.0.1:0"},storage:{sqlite_path:join(base,"lab.db")},
      embedding:{provider:"disabled"},workspaces:[{id:"lab",path:docs,visibility:scopes[0],default_depth:"deep-index"}]}));
    daemon=spawn(evaluationBinary(),["--config",config,"--policy",join(root,"config/policy.default.yaml"),"--no-watch"],
      {cwd:base,windowsHide:true,env:{SystemRoot:process.env.SystemRoot,TEMP:base,TMP:base,TMPDIR:base,SAVALET_IPC_TOKEN:token}});
    daemon.stderr.resume();
    const url = await new Promise((ok,fail)=>{
      const timeout=setTimeout(()=>fail(Error("daemon startup timeout")),10000);
      daemon.once("error",fail);
      daemon.stdout.on("data",c=>{
        const found=/savaletd listening on (http:\/\/127\.0\.0\.1:\d+\/ipc\/v1)/.exec(String(c));
        if(found) {clearTimeout(timeout); ok(found[1]);}
      });
    });
    writeFileSync(join(base,"ipc.json"),JSON.stringify({url,token}));
    const ipc=createHttpSavaletdClient(url,{auth_token:token});
    for (let attempt=0; ;attempt++) {
      const page=await ipc.listCatalog({workspace_id:"lab", visible_scopes:scopes,filters:{index_state:"indexed"},limit:1,offset:0});
      if (page.total===Object.keys(documents).length) break;
      if (attempt>=79) throw Error("Incomplete synthetic index");
      await new Promise(resolve=>setTimeout(resolve,250));
    }
    for(let rep=1;rep<=count;rep++) for(const [i,task] of tasks.entries()) {
      for(const connected of variant ? [true] : (i+rep)%2 ? [false,true]:[true,false]) {
        const runs=await Promise.allSettled(clients.map(c=>run(base,c,task,connected,rep)));
        const rows=runs.map(r=>{ if(r.status==="rejected") throw r.reason; return r.value; });
        if(rows.some(r=>!r.answered || r.exit !== 0 || !Number.isFinite(r.tokens) || !r.steps)) throw Error("Missing answer. Check client installation, API and authentication.");
      }
    }
  } finally {
    if (daemon?.pid && daemon.exitCode===null && daemon.signalCode===null) {const done=once(daemon,"exit");daemon.kill();await done;}
    if (dirname(realpathSync(base))===parent) rmSync(base,{recursive:true,maxRetries:5,retryDelay:200});
  }
}
if (process.argv[2] === "--serve") await serve(process.argv[3],process.argv[4]);
else await main();
