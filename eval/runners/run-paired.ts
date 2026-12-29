// Local only. Inputs and the assignment key are private, even for public benchmarks.
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { blindReview, countVotes } from "./lib/blind-review.ts";
import { compareTrials, type BlindTask, type Trial } from "./lib/paired-trials.ts";

const parent = resolve(import.meta.dirname,"../../artifacts/tests");
const [dir,...extra] = process.argv.slice(2);
if (!dir || (extra.length && (extra.length !== 1 || extra[0] !== "--scores")))
  throw Error("Pass a directory under artifacts/tests with tasks.json, control.json and candidate.json, or a review directory with --scores");
function local(path:string) {
  const file = realpathSync(path);
  const name = relative(parent,file);
  if (!name || isAbsolute(name) || name === ".." || name.startsWith(".."+sep)) throw Error("Keep review files in artifacts/tests");
  return file;
}
const input = local(dir);
function load<T>(name:string): T {
  return JSON.parse(readFileSync(local(join(input,name+".json")),"utf8").replace(/^\uFEFF/,""));
}
if (extra[0] === "--scores") {
  console.log(JSON.stringify(countVotes(load("private/assignment"),load("savalet-blind-scores")),null,2));
  process.exit(0);
}
const tasks = load<BlindTask[]>("tasks");
const control = load<Trial[]>("control");
const candidate = load<Trial[]>("candidate");
const stats = compareTrials(tasks,control,candidate);
const answers = (rows:Trial[])=>new Map(rows.map(t=>[t.id,t.status==="answered"?t.answer:""]));
const a = answers(control), b = answers(candidate);
const { html,key,reviewId } = blindReview(tasks.map(({id,question})=>({id,question,control:a.get(id)!,candidate:b.get(id)!})));
const out = local(mkdtempSync(join(input,"review-")));
const options = {flag:"wx",mode:0o600};
mkdirSync(join(out,"private"),{mode:0o700});
writeFileSync(join(out,"private","assignment.json"),JSON.stringify({ids:tasks.map(t=>t.id),key,stats,reviewId},null,2),options);
writeFileSync(join(out,"review.html"),html,options);
console.log(JSON.stringify(stats,null,2));
console.log("Local review:",join(out,"review.html"));
