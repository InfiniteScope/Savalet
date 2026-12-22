// Isolated case runner. Never starts a server, opens a transcript directory,
// reads a user's profile or writes a draft. Inputs must be synthetic.
import { randomInt } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OpenAiCompatibleGateway } from "../../packages/llm-gateway/src/index.ts";
import { reviewHistory } from "../../packages/profile-user/src/index.ts";

const args = process.argv.slice(2);
const live = args.includes("--live-deepseek");
const [input, reviews, ...extra] = args.filter(a => a !== "--live-deepseek");
if (!input || extra.length) throw Error("Pass a synthetic cases JSON file or an existing run directory and a grades JSON file.");
const read = file => JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const save = (dir,name,data) => writeFileSync(join(dir, name + ".json"), JSON.stringify(data, null, 2), { flag:"wx",mode:0o600 });
const modes = ["local","deep","hybrid"];
const letters = "ABC";

if (reviews) {
  const results = read(join(input,"metrics.json"));
  const grades = read(reviews);
  const keys = read(join(input,"order.json"));
  const ids = new Set(grades.map(x=>x.id));
  if (ids.size !== grades.length || !ids.size || results.length !== 3 * ids.size) throw Error("Incomplete or duplicate grades");
  for (const mode of modes) {
    const rows = grades.map(({id,positive,...grade}) => {
      const row = results.find(r => r.mode === mode && r.id === id);
      const correct = grade[letters[keys[id].indexOf(mode)]];
      if (!row || typeof positive !== "boolean" || typeof correct !== "boolean" ||
          (!row.count && correct === positive) || (!positive && correct && row.count)) throw Error("Inconsistent grade for " + id);
      return { ...row,correct,positive };
    });
    const n = pred => rows.filter(pred).length;
    const total = field => rows.reduce((sum,r)=> sum+r[field],0);
    const predicted = n(r=>r.count);
    const actual = n(r=>r.positive);
    const tp = n(r=>r.positive && r.correct);
    const ms = rows.map(r=>r.ms).sort((a,b)=>a-b);
    console.log({mode,correct:n(r=>r.correct),cases:rows.length,tp,predicted,actual,
      accuracy:n(r=>r.correct)/rows.length, precision:predicted ? tp/predicted : null,
      recall:actual ? tp/actual : null, input:total("input_tokens"),output:total("output_tokens"),
      cached:total("cached"),requests:total("requests"), p50:ms[Math.ceil(ms.length*.5)-1],p95:ms[Math.ceil(ms.length*.95)-1]});
  }
} else {
  const data = read(input);
  if (!Array.isArray(data) || !data.length || data.length > 500 ||
      new Set(data.map(d=>d.id)).size !== data.length ||
      data.some(d=>!/^([A-Za-z]+\d+)$/.test(d.id) || !Array.isArray(d.sessions) ||
        d.sessions.some(s=>!s.session_id || !Array.isArray(s.turns) ||
          s.turns.some(t=>!["user","assistant"].includes(t.role) || typeof t.text!=="string"))))
    throw Error("Expected up to 500 synthetic cases, each with id, sessions and turns.");
  const apiKey = process.env.SAVALET_LLM_API_KEY;
  if (live && !apiKey) throw Error("Missing SAVALET_LLM_API_KEY for live run.");
  const gateway = live && new OpenAiCompatibleGateway({
    baseUrl:"https://api.deepseek.com",apiKey,fastModel:"deepseek-flash",mainModel:"deepseek-flash",
  });
  const queue = data.flatMap(({id,sessions})=>(live ? modes : ["local"]).map(mode=>({id,sessions,mode})));
  const metrics=[], blind=[], keys={};
  const start=performance.now();
  const run = async () => {
    while(queue.length) {
      const {id,mode,sessions} = queue.shift();
      let cached = 0;
      const model = gateway ? { async generate(...args) {
        const result = await gateway.generate(...args);
        cached += result.usage.cached_tokens;
        return result;
      }} : undefined;
      const t=performance.now();
      const { usage, error, drafts, pending, observed, selected, skipped } = await reviewHistory(sessions,{mode, model});
      metrics.push({id,mode,...usage,cached,ms:performance.now()-t,error,pending,observed,selected,skipped,count:drafts.length,
        drafts:drafts.map(d=>[d.label,d.value,d.scope])});
    }
  };
  await Promise.all(Array.from({length:5},run));
  for(const {id} of data){
    const rows = metrics.filter(r=>r.id===id);
    for(let i=rows.length-1;i>0;i--){
      const j=randomInt(i+1);
      [rows[i],rows[j]]=[rows[j],rows[i]];
    }
    blind.push({id,...Object.fromEntries(rows.map((r,i)=>[letters[i],r.drafts]))});
    keys[id]=rows.map(r=>r.mode);
  }
  const dir=join("target","history-review-"+Date.now());
  mkdirSync(dir,{recursive:true,mode:0o700});
  save(dir,"blind",blind);
  save(dir,"order",keys);
  save(dir,"metrics",metrics.map(({drafts,...r})=>r));
  console.log({dir,cases:data.length,live,ms:performance.now()-start});
}
