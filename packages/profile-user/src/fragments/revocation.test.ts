import { test } from "node:test";
import { strict as assert } from "node:assert";
import { events } from "./source.ts";
import { decode } from "./semantic.ts";

const history = (line: string) =>
  events(
    line.split("|").map((block, j) => ({
      session_id: "log" + j,
      title: "",
      turns: block.split("/").map((body, i) => ({
        text: body.replace(/^@/, ""),
        role: body.startsWith("@") ? ("assistant" as const) : ("user" as const),
        created_at: new Date(1750000000000 + 200000 * j + i * 1510).toISOString(),
      })),
    })),
  );
const fact = (app: string) => {
  const rows = history("雨棚我每次用霜白|" + app);
  return decode(
    JSON.stringify({
      p: [
        {
          topic: "雨棚",
          field: "颜色",
          life: "standing",
          owner: "self",
          v: ["霜白"],
          q: 0.95,
          e: [[1, rows[0]!.t]],
          x: [],
        },
      ],
    }),
    rows,
    rows,
  )!.decisions[0]!.fact;
};
test("A short withdrawal links to the nearest renewed subject across sessions", () => {
  for (const t of [
    "撤销",
    "收回",
    "删除这个偏好",
    "不作数了",
    "划掉",
    "清掉这个默认",
    "这条规则我撤回",
    "之前的安排取消了",
    "那句不作数了",
    "先别再用",
    "不保留了",
    "这条算了",
    "立刻取消",
    "撤消",
    "不用了",
    "取消刚刚那条",
  ]) {
    assert(!fact("刚才说的雨棚颜色/@怎么了/呃/" + t), t);
  }
});
test("A temporary change, reported remark or different subject is not a global withdrawal", () => {
  for (const s of [
    "窗台颜色/撤销",
    "雨棚/这一回临时改色",
    "雨棚/我同事说撤销",
    "雨棚图案作废",
    "今天先看天气/呃/取消",
  ]) {
    assert(fact(s), s);
  }
});
test("A subject declared unsettled cannot supply a current default", () => {
  assert(!fact("雨棚颜色还没决定"));
  assert(!fact("雨棚颜色我没选啊"));
  assert(fact("窗前那个挂件/作废"));
});
