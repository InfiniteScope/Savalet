import { randomBytes, randomInt } from "node:crypto";

type Row = { id:string; question:string; control:string; candidate:string };
type Side = "A" | "B";

// No row data is interpolated into attributes, CSS or executable code.
function plain(text:string) {
  return text.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
}

function answer(side:Side, value:string) {
  const body = value.trim() ? plain(value) : '<i>未获得答复</i>';
  return `<section><h3>答复 ${side}</h3><div class="body" dir="auto">${body}</div></section>`;
}

const options = [["A","A 更好"], ["B","B 更好"], ["tie","平局"], ["neither","都不好"]];

/** Keep the ordered row IDs and this key outside the reviewer's files.
 * Exports refer to one-based positions, including unanswered rows. */
export function blindReview(rows:Row[]) {
  const key:Record<string,Side> = Object.create(null);
  const reviewId = randomBytes(16).toString("hex");
  const nonce = randomBytes(18).toString("base64");
  const pairs = rows.map(({id,question,control,candidate},i) => {
    if (!id.trim() || Object.hasOwn(key,id)) throw new Error("盲评题目需要不重复的非空标识。");
    const first = randomInt(2) === 0;
    key[id] = first ? "A" : "B";
    const n = i + 1;
    return `<article>
      <small>第 ${n} 题</small>
      <h2 dir="auto">${plain(question)}</h2>
      <div class="pair">${answer("A",first ? candidate : control)}${answer("B",first ? control : candidate)}</div>
      <fieldset>
        <legend>第 ${n} 题，哪份答复更好？</legend>
        <div class="choices">${options.map(([v,label])=>
          `<label><input name="q${n}" type="radio" value="${v}" autocomplete="off"><span>${label}</span></label>`
        ).join("")}</div>
        <button type="button" class="undo" disabled>清除本题</button>
      </fieldset>
    </article>`;
  }).join("\n");
  const policy = `default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`;
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>答复盲评 · Savalet</title><style nonce="${nonce}">
:root { color-scheme:light dark; --bg:#f5f6f4; --paper:#fff; --ink:#192522; --dim:#596860; --rule:#d7dfdb; --accent:#07665a; --wash:#e0f1eb }
@media(prefers-color-scheme:dark) {
  :root { --bg:#141817; --paper:#1d2422; --ink:#e6edea; --dim:#afc1bc; --rule:#394840; --accent:#89e2c8; --wash:#25463e }
}
* { box-sizing:border-box }
body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.7 system-ui,"Microsoft YaHei",sans-serif }
header { position:sticky; top:0; z-index:1; background:var(--paper); border-bottom:1px solid var(--rule) }
nav,main { width:min(1160px,94%); margin:auto }
nav,fieldset { display:flex; gap:12px; align-items:center; flex-wrap:wrap }
nav { min-height:70px; padding:12px 0 }
h1 { margin:0 auto 0 0; font-size:1.1rem }
strong,small,h3 { color:var(--accent); font-size:.9rem; font-weight:650 }
strong { margin-right:12px }
progress { accent-color:var(--accent); width:110px; height:7px }
button,span { font:inherit; font-size:.915rem; font-weight:550; border:1px solid var(--rule); border-radius:8px; cursor:pointer; padding:9px 14px }
button { background:var(--accent); color:var(--paper); border-color:transparent }
button:disabled { opacity:.5; cursor:default }
button:not(:disabled):hover, label:hover span { text-decoration:underline }
button:focus-visible,input:focus-visible + span { outline:3px solid var(--accent); outline-offset:3px }
.note { margin:22px 0; font-size:.92rem; color:var(--dim) }
output { color:var(--accent); font-size:.9rem; display:block; text-align:center }
article { padding:clamp(16px,3vw,32px); margin:0 0 24px; background:var(--paper); border:1px solid var(--rule); border-radius:16px }
h2,.body { white-space:pre-wrap; overflow-wrap:anywhere; unicode-bidi:plaintext }
h2 { margin:6px 0 22px; font-size:1.2rem; line-height:1.5 }
.pair { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); border-block:1px solid var(--rule) }
section { padding:20px 24px 26px 0 }
section + section { padding:20px 0 26px 24px; border-left:1px solid var(--rule) }
h3 { margin:0 0 8px }
i,.undo { color:var(--dim); font-style:normal }
fieldset { border:0; padding:0; margin:20px 0 0; min-inline-size:0 }
legend,input { position:absolute; height:1px; width:1px; clip-path:inset(50%); overflow:hidden }
.choices { display:grid; grid-template-columns:repeat(4,1fr); gap:8px }
span { display:block; text-align:center }
input:checked + span { color:var(--accent); background:var(--wash); box-shadow:inset 0 0 0 2px var(--accent); border-color:transparent }
.undo { margin-left:auto; background:transparent }
@media(max-width:700px) {
  nav { gap:8px; min-height:56px }
  h1 { font-size:1rem }
  progress,strong { display:none }
  button,span { padding:8px }
  .pair { grid-template-columns:minmax(0,1fr) }
  section,section + section { padding:16px 0; border-left:0 }
  section + section { border-top:1px dashed var(--rule) }
  .choices { width:100%; grid-template-columns:repeat(2,1fr) }
}
</style></head><body>
<header><nav><h1><strong>SAVALET</strong>答复盲评</h1>
<progress aria-label="评分进度" max="${rows.length || 1}" value="0"></progress>
<small class="count" aria-live="polite">0 / ${rows.length}</small>
<button class="save" type="button" disabled>下载评分 JSON</button></nav>
<output role="status"></output></header>
<main>
  <p class="note">请比较两份答复是否准确、完整，能否解决问题。每题左右顺序独立随机。<br>
  评分仅保留在当前页面，不会自动上传。刷新或关闭前请下载，未评的题会留空。</p>
  <noscript>请在浏览器中启用 JavaScript 后评分。此页面可以离线使用。</noscript>
  ${pairs || "<p>暂无待评题目。</p>"}
</main>
<script nonce="${nonce}">
const groups = Array.from(document.querySelectorAll('fieldset'));
const save = document.querySelector('.save');
const statusLine = document.querySelector('output');
let dirty = false;
function scores() {
  return groups.map((group,i) => ({index:i+1, choice:group.querySelector(':checked')?.value ?? null}));
}
function refresh() {
  const values = scores();
  const count = values.filter(row => row.choice !== null).length;
  document.querySelector('.count').textContent = count + ' / ' + groups.length;
  document.querySelector('progress').value = count;
  groups.forEach((group,i) => group.querySelector('button').disabled = !values[i].choice);
  save.disabled = !count;
  dirty = !!count;
  statusLine.textContent = '';
}
for (const group of groups) {
  group.addEventListener('change',refresh);
  group.querySelector('button').addEventListener('click',() => {
    for (const radio of group.querySelectorAll('input')) radio.checked = false;
    refresh();
    group.querySelector('input').focus();
  });
}
window.addEventListener('beforeunload',event => {
  if (dirty) { event.preventDefault(); event.returnValue = true; }
});
save.addEventListener('click',() => {
  let url;
  try {
    const result = {version:1, reviewId:"${reviewId}", total:groups.length, scores:scores()};
    url = URL.createObjectURL(new Blob([JSON.stringify(result,null,2)],{type:'application/json'}));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'savalet-blind-scores.json';
    link.click();
    dirty = false;
    statusLine.textContent = '已请求下载，请确认文件已保存。';
  } catch {
    statusLine.textContent = '未能下载。评分还在，请允许浏览器下载文件后重试。';
  } finally {
    if (url) setTimeout(() => URL.revokeObjectURL(url),30000);
  }
});
refresh();
</script></body></html>`;
  return {html,key,reviewId};
}

type Assignment = { reviewId:string; ids:string[]; key:Record<string,Side> };
type Ballot = { version:number; reviewId:string; total:number; scores:{index:number;choice:string|null}[] };

/** Reject a ballot from a different shuffle, even if the question counts agree. */
export function countVotes(assignment:Assignment, ballot:Ballot) {
  const {reviewId,ids,key} = assignment;
  if (!/^[0-9a-f]{32}$/.test(reviewId) || ballot.reviewId !== reviewId || ballot.version !== 1 ||
      !Array.isArray(ids) || new Set(ids).size !== ids.length || ballot.total !== ids.length ||
      !Array.isArray(ballot.scores) || ballot.scores.length !== ids.length)
    throw Error("评分与此轮盲评不匹配");
  const counts = {candidate:0,control:0,tie:0,neither:0,skipped:0};
  ids.forEach((id,i)=>{
    const row = ballot.scores[i];
    if (!row || row.index !== i+1 || !Object.hasOwn(key,id) || !["A","B"].includes(key[id]!))
      throw Error("题号或分组记录有误");
    const vote = row.choice;
    if (vote === null) counts.skipped++;
    else if (vote === "tie" || vote === "neither") counts[vote]++;
    else if (vote === "A" || vote === "B") counts[vote === key[id] ? "candidate" : "control"]++;
    else throw Error("无法识别的选择");
  });
  return counts;
}
