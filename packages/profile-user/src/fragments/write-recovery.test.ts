import { test } from "node:test";
import assert from "node:assert/strict";
import { events } from "./source.ts";
import { decode, consolidate } from "./semantic.ts";

const stream = (raw: string) =>
  events(
    raw.split("|").map((log, k) => {
      let at = Date.UTC(2026, 0, 1) + k * 150000;
      return {
        session_id: "s" + k,
        title: "",
        turns: log.split("/").map((token) => {
          at += token.startsWith("~") ? 14200 : 720;
          const text = token.replace(/^~/u, "");
          return {
            text: text.replace(/^@/u, ""),
            role: text.startsWith("@") ? ("assistant" as const) : ("user" as const),
            created_at: new Date(at).toISOString(),
          };
        }),
      };
    }),
  );
const check = (
  raw: string,
  topic: string,
  field: string,
  v: string[],
  ids: number[],
  life = "standing",
  exclude: number[] = [],
) => {
  const rows = stream(raw);
  const item = {
    owner: "self",
    topic,
    field,
    v,
    life,
    e: ids.map((id) => [id, rows[id - 1]!.t]),
    q: 0.93,
    x: exclude,
  };
  return consolidate(decode(JSON.stringify({ p: [item] }), rows, rows)?.decisions ?? []);
};
const fallback = (raw: string) => {
  const rows = stream(raw);
  return consolidate(decode('{"p":[]}', rows, rows)!.decisions);
};
test("A time gap requires explicit order markers and a renewed subject on both sides", () => {
  const v = ["工位", "日期"];
  for (const [raw, ids] of [
    ["签到簿/先写工位/~靠/@嗯/下雨了/然后写日期/签到簿我每次这么排", [1, 2, 6, 7]],
    ["签到簿/先写工位/~哎/换零件呢/签到簿啊/再列日期/每次都一样", [1, 2, 5, 6, 7]],
    ["签到簿/先写工位/哎/~卡了/然后写日期/签到簿一直这么排", [2, 5, 6]],
  ] as [string, number[]][]) {
    const result = check(raw, "签到簿", "顺序", v, ids);
    assert.equal(result[0]?.subject, "签到簿", raw);
    assert.deepEqual(result[0]?.values, v);
    assert(result[0]?.cite.some((c) => c.id === 1));
  }
  for (const text of [
    "另一个单子",
    "没定",
    "我同事说",
    "只限这次",
    "登记卡先填工种",
    "签到簿算了",
    "别的表格的规矩",
  ]) {
    const raw = "签到簿/先写工位/~" + text + "/再列日期/签到簿每次这样";
    assert(!check(raw, "签到簿", "顺序", v, [1, 2, 4, 5]).some((f) => f.values.includes("日期")), raw);
  }
  assert(!check("签到簿/先写工位/~卡了/然后写日期/一直这样", "签到簿", "顺序", v, [1, 2, 4, 5]).length);
});
test("A shared value can be withdrawn for just one previously attested object", () => {
  const stem = "票根的颜色我默认用灰绿/飘带的颜色我固定用灰绿|";
  for (const next of [
    "飘带的颜色灰绿取消",
    "飘带/颜色/灰绿/收回吧",
    "飘带/当时我设置的那个/作废吧",
    "飘带/颜色/灰绿/算了/撤回",
    "飘带的颜色灰绿不用了/取消",
  ]) {
    const text = stem + next;
    assert.equal(check(text, "票根", "颜色", ["灰绿"], [1]).length, 1, next);
    assert.equal(check(text, "飘带", "颜色", ["灰绿"], [2]).length, 0, next);
  }
  for (const next of [
    "灰绿取消",
    "票根的颜色灰绿作废",
    "全部灰绿取消",
    "票根/以前定下来的那项/删掉吧",
    "飘带/颜色/灰绿/算了/票根/收回",
    "飘带的颜色灰绿不用了/灰绿全部作废",
  ]) {
    assert.equal(check(stem + next, "票根", "颜色", ["灰绿"], [1]).length, 0, next);
  }
});
test("A signed withdrawal may refer to a previously chosen setting, without a value in its request", () => {
  const original = "账目的颜色我一直用青墨";
  const current = (end: string) => check(original + "|" + end, "账目", "颜色", ["青墨"], [1]).length;
  assert.equal(current("账目/嗯"), 1);
  for (const wording of [
    "账目/我先前定的/作废吧",
    "账目/原先选过的/撤了",
    "账目/刚才约定的那项/给我取消",
    "账目/是我之前设的那个/算我没说",
    "账目/我前面/定的/请帮忙删掉",
    "账目/颜色/之前的那个设置/不用了",
  ])
    assert.equal(current(wording), 0, wording);
  for (const wording of [
    "账目/我弟先前定的/作废吧",
    "账目/先前定的格式/作废吧",
    "账目/我先前定的/别撤销这条偏好",
    "账目/我先前定的/请不要取消那个约定",
    "账目/我先前定的/这是别人的要求/作废吧",
    "账目/没说要作废",
    "账目/我先前定的|作废吧",
    "账目/我先前定的/这个作废了吗？",
    "折页/我先前定的/算了吧",
  ])
    assert.equal(current(wording), 1, wording);
});
test("Repeated labels and fields are not replacements or unrelated attribute mentions", () => {
  for (const [topic, field, value] of [
    ["明细册", "第一项", "品类"],
    ["材料表", "顺序", "价格"],
    ["换乘表", "第一项", "时刻"],
    ["宣传贴", "字", "向日葵"],
    ["手提袋", "边", "金线"],
    ["户外日志", "steep climbs tag", "STEEP"],
  ] as const) {
    const verify = (suffix: string) =>
      check(topic + "的" + field + "我每次都用" + value + suffix, topic, field, [value], [1]).length;
    assert.equal(verify(""), 1, topic);
    assert.equal(verify("|" + topic + "/" + field + "/嗯/撤销这条偏好吧"), 0, topic);
    assert.equal(verify("|" + topic + "/" + field + "/别撤销这条偏好"), 1, topic);
    assert.equal(verify("|" + topic + "/原先定的/作废"), 0, topic);
  }
});

test("A print or engraving choice is not proof of its location or its color", () => {
  for (const field of ["颜色", "图案颜色", "封皮", "页脚", "正面", "封面", "页眉"]) {
    const f = check("明信片的封面/换个事/邀请函我一直印琥珀", "邀请函", field, ["琥珀"], [3])[0];
    assert.equal(f?.field, "印制内容", field);
    assert.deepEqual(f?.trail?.support, [3]);
    assert(f!.confidence <= 0.84);
  }
  assert.equal(check("邀请函封面我一直印星星", "邀请函", "封面", ["星星"], [1])[0]?.field, "封面");
  assert.equal(check("邀请函我一直印朱红色", "邀请函", "颜色", ["朱红色"], [1])[0]?.field, "颜色");
  assert(!check("邀请函我一直印星星/那是别人的", "邀请函", "封面", ["星星"], [1]).length);
  assert(!check("邀请函我一直印星星|邀请函/封面/这个撤销", "邀请函", "封面", ["星星"], [1]).length);
  assert(!check("邀请函我一直印星星|邀请函/颜色/这个撤销", "邀请函", "颜色", ["星星"], [1]).length);
});

test("Quantified choices require the counter, author, gap, and follow-up to agree", () => {
  const a = "挂件/刻/春分";
  for (const tail of [
    "就这个",
    "每只/就这一个",
    "@每只/就这个",
    "每只/~就这个",
    "每只/就这个？",
    "每只/就这个/只限本次",
    "每只/就这个/我说的是我同学",
    "每只/就这个/撤销",
    "今天/每只/就这个",
  ])
    assert(!fallback(a + "/" + tail).length, tail);
  assert.equal(fallback(a + "/每只/就这个")[0]?.values[0], "春分");
});

test("Closing someone else's comment is different from introducing one", () => {
  const claim = "名章/刻/清风/每枚";
  for (const prev of ["之前讲的是我同学/我还没有决定", "上句话/只是复述同事的选择"])
    assert(fallback(prev + "/~" + claim).length, prev);
  for (const prev of [
    "我要引用同学的话/我同学说",
    "沈先生/原话如下",
    "只是模拟/这是同学的要求",
    "室友的原文/我没有决定",
    "前面说的是他/我替人转达",
  ])
    assert(!fallback(prev + "/~" + claim).length, prev);
});

test("The same withdrawal expressed with natural attribute variants stays local", () => {
  for (const [field, spoken, value] of [
    ["位置", "摆法", "左端"],
    ["摆放位置", "摆位", "左端"],
    ["材料", "用料", "黄铜"],
    ["配色", "颜色", "黄绿"],
    ["落款", "署名", "行云"],
    ["排版", "版式", "横排"],
    ["文件格式", "后缀", "PDF"],
    ["顺序", "先后", "日期"],
  ] as [string, string, string][]) {
    const base = "招贴" + field + "我一直用" + value;
    for (const action of ["去掉吧", "我撤销", "请帮忙取消"]) {
      const stillThere = (what: string) =>
        check(base + "|" + what + "/上回的" + spoken + "/@啊/" + action, "招贴", field, [value], [1]).length;
      assert(!stillThere("招贴"), spoken + action);
      assert(stillThere("书封"), "other object " + spoken + action);
      assert(
        check(base + "|招贴/之前的厚度/" + action, "招贴", field, [value], [1]).length,
        "other field " + spoken,
      );
    }
  }
});
test("The superseded choice is context only, even when the change is in one chat", () => {
  for (const raw of [
    "贺卡/我一直用雪青/贺卡/现在我改用秋蓝/每张都是秋蓝/原来那种我弃了",
    "贺卡/我一直用雪青/贺卡/换成秋蓝/往后用秋蓝/雪青就不用了",
  ]) {
    const got = check(raw, "贺卡", "配色", ["秋蓝"], [1, 2, 3, 4, 5, 6], "changed")[0];
    assert(got, raw);
    assert(!got.trail?.support.includes(2));
    assert(!got.trail?.support.includes(6));
    assert(got.trail?.withdrawn.includes(2) && got.trail?.withdrawn.includes(6));
    assert(!check(raw + "/秋蓝别再用了", "贺卡", "配色", ["秋蓝"], [1, 2, 3, 4, 5, 6], "changed").length);
  }
});
test("A one-character fix is not a standalone object and its provenance spans both messages", () => {
  const r = check("风零/铃！/靠/我每次买银色", "铃", "颜色", ["银色"], [1, 2, 4])[0];
  assert.equal(r?.subject, "风铃");
  assert.deepEqual(r?.trail?.corrections[0]?.ids, [1, 2]);
  assert(!fallback("同事的原话/风零/铃！/每套我都买银色").length);
  const t = fallback("纹张/章！/我靠/底色/每套我都用鹅黄");
  assert.equal(t[0]?.subject, "纹章");
  assert.deepEqual(t[0]?.values, ["鹅黄"]);
  assert.equal(fallback("手镯/刻/嗯/林中/每只/就这个")[0]?.subject, "手镯");
});
test("A competing list requires an explicit resumption and a separate closing statement", () => {
  const order = (echo: string) =>
    check(
      "盘存表/我都先写数量/~周末野餐/先放果汁/烦/" + echo + "/后面写批次/一直这样",
      "盘存表",
      "顺序",
      ["数量", "批次"],
      [1, 2, 6, 7, 8],
    );
  assert.deepEqual(order("盘存表继续")[0]?.values, ["数量", "批次"]);
  assert(!order("继续").length);
  assert(!order("野餐继续").length);
  assert(!order("如果盘存表继续").length);
  assert(!order("盘存表不要了").length);
  assert(!order("他要的盘存表继续").length);
  const separate = check(
    "补货单/首栏是日期/~我的天/咋回事/@网络差/第二栏填货号/补货单每回按这套",
    "补货单",
    "顺序",
    ["日期", "货号"],
    [1, 2, 6, 7],
  );
  assert.deepEqual(separate[0]?.values, ["日期", "货号"]);
});

test("Interpreting a first-person turn cannot erase an open quotation or example", () => {
  for (const preamble of [
    "朋友原话",
    "我只是举例",
    "转述一下",
    "这是我表哥要的",
    "临时演戏",
    "我照读",
    "我同事发给我的",
    "以下是台词",
    "举个例子",
    "他这么说",
    "模拟对话",
  ]) {
    for (const bridge of ["@你呢", "同事选长袖", "嗯"]) {
      const s = preamble + "/" + bridge + "/我自己/队服我每次都买短袖";
      for (const cite of [[2, 3, 4], [3, 4], [4]])
        assert(!check(s, "队服", "款式", ["短袖"], cite, "standing", [1, 2]).length, s);
    }
  }
  const own = "她选长袖/@你呢/我自己/队服我每次都买短袖";
  assert(check(own, "队服", "款式", ["短袖"], [2, 3, 4], "standing", [1]).length);
  assert(
    check("朋友的原话/她每次都选长袖|我自己/队服我每次都买短袖", "队服", "款式", ["短袖"], [3, 4]).length,
  );
});

test("A quoted preamble may be discarded only at a verified switch back to the owner", () => {
  const good = "同桌常选木纹/那是他的/至于我/台垫我每次都用网格";
  for (const raw of [good, good.replace("那是他的", "@你呢")]) {
    const fact = check(raw, "台垫", "图案", ["网格"], [1, 2, 3, 4], "standing", [1])[0];
    assert.deepEqual(fact?.trail?.support, [3, 4], raw);
    assert.deepEqual(fact?.trail?.excluded, [1, 2]);
    assert(fact!.confidence <= 0.84);
  }
  for (const s of [
    good.replace("同桌常选木纹", "同桌原话"),
    good.replace("同桌常选木纹", "同桌转发给我"),
    good.replace("同桌常选木纹", "同桌常选网格"),
    good.replace("那是他的", "@他说呢"),
    good.replace("至于我", "你呢"),
    good.replace("至于我", "同桌说"),
    good.replace("至于我", "@至于我"),
    good.replace("台垫我", "~台垫我"),
    good.replace("台垫我", "要是台垫我"),
    good.replace("台垫我", "今天台垫我"),
    good.replace("台垫我", "台垫他"),
    good.replace("他", "他原话"),
    good + "/我只是帮人代写的",
    good + "/那个不算",
  ])
    assert(!check(s, "台垫", "图案", ["网格"], [1, 2, 3, 4], "standing", [1]).length, s);
  for (const x of [
    [1, 4],
    [1, 3],
    [1, 1],
  ])
    assert(!check(good, "台垫", "图案", ["网格"], [1, 2, 3, 4], "standing", x).length);
  assert(!check(good, "台垫", "图案", ["木纹"], [1, 2, 3, 4], "standing", [1]).length);
  const rows = stream(good);
  const p = {
    owner: "self",
    topic: "台垫",
    field: "图案",
    v: ["网格"],
    life: "standing",
    q: 0.93,
    e: [
      [1, "同桌常选石纹"],
      [2, "那是他的"],
      [3, "至于我"],
      [4, "台垫我每次都用网格"],
    ],
    x: [1],
  };
  assert(!consolidate(decode(JSON.stringify({ p: [p] }), rows, rows)?.decisions ?? []).length);
});

test("An explicit correction of who was speaking survives pauses and assistant turns", () => {
  const raw = "风衣我一直买藏青";
  for (const tail of [
    "我说的是我搭档",
    "说的是/我表妹",
    "我刚才是指/我同学",
    "指我邻居",
    "@好/前面/讲的是我室友",
    "补充/我说的是别人",
    "那是我队长的偏好",
    "刚刚/我代笔的",
  ])
    assert(!check(raw + "/" + tail, "风衣", "颜色", ["藏青"], [1]).length, tail);
  for (const tail of ["我说的是我自己", "我喜欢这个风格", "我哥买的风筝坏了", "另说一个问题/我说的是我同事"])
    assert(check(raw + "/" + tail, "风衣", "颜色", ["藏青"], [1]).length, tail);
  assert(!fallback("彩盒/印/落霞/每次/我指的是我邻居").length);
});

test("Polite, delayed withdrawal binds to the named object and attribute", () => {
  const raw = "眼镜盒我平时用琥珀色|眼镜盒的";
  for (const tail of [
    "帮我撤掉吧",
    "麻烦你撤一下",
    "给我取消掉",
    "请你删了",
    "替我收回吧",
    "请帮我撤销",
    "把那条给我作废吧",
    "请清除这个默认",
  ]) {
    assert(!check(raw + "颜色/原先那项/@好/" + tail, "眼镜盒", "颜色", ["琥珀色"], [1]).length, tail);
    assert(check(raw + "材质/原先那项/@好/" + tail, "眼镜盒", "颜色", ["琥珀色"], [1]).length, tail);
    assert(
      check("眼镜盒我平时用琥珀色|皮夹的颜色/原先那项/@好/" + tail, "眼镜盒", "颜色", ["琥珀色"], [1]).length,
      tail,
    );
  }
});

test("Reconstruction keeps positions attached to objects and rejects an unsettled parent", () => {
  const expected = fallback("玻璃瓶/背面/刻/海星/每只/都这样");
  assert(expected.some((f) => f.subject === "玻璃瓶" && f.field.includes("背面") && f.values[0] === "海星"));
  for (const loc of ["上方", "底下", "右边", "背面", "内侧"])
    assert(!fallback(loc + "/刻/海星/每件").length, loc);
  assert(!check("礼盒/等下/缎带每次用金色/盒子待定", "礼盒", "缎带颜色", ["金色"], [1, 3]).length);
  assert(check("礼盒/等下/缎带每次用金色/盒子待定", "缎带", "颜色", ["金色"], [3]).length);
});
test("Separate ordered values need source order, not merely a plausible sequence", () => {
  assert(
    !check(
      "出库单|气球破了/然后写数量/出库单按这个排/每回",
      "出库单",
      "顺序",
      ["气球破了", "数量"],
      [1, 2, 3, 4, 5],
    ).length,
  );
  assert(
    !check("出库单/鞋坏了/再写数量/出库单每次这样", "出库单", "顺序", ["鞋坏了", "数量"], [1, 2, 3, 4])
      .length,
  );
  const row = "出库单/每回我把批次排前面/~咋了/@卡住/然后写数量/出库单就是这个顺序";
  assert.deepEqual(check(row, "出库单", "顺序", ["批次", "数量"], [1, 2, 5, 6])[0]?.values, ["批次", "数量"]);
  assert.equal(check(row, "出库单", "顺序", ["批次"], [1, 2, 5, 6])[0]?.field, "第一项");
  const marked = "批改簿/先标班级/~真卡/接着写组别/批改簿回回这样";
  assert.deepEqual(check(marked, "批改簿", "顺序", ["标班级", "组别"], [1, 2, 4, 5])[0]?.values, [
    "班级",
    "组别",
  ]);
});

test("A separate attribute heading and deictic retirement require the earlier named value", () => {
  for (const tail of ["纸浆别再用了", "纸浆那个不用了", "纸浆那款作废"]) {
    const s = "包装盒材料我通常用纸浆|包装盒/材料/现在换成竹片/以后都照这样/" + tail;
    const fixed = check(s, "包装盒", "材料", ["竹片"], [1, 2, 3, 4, 5, 6], "changed");
    assert.deepEqual(fixed[0]?.trail?.withdrawn, [1, 6], tail);
    assert.deepEqual(fixed[0]?.trail?.support, [2, 3, 4, 5]);
    for (const bad of [
      s.replace("材料/", "颜色/"),
      s.replace("纸浆|", "棉布|"),
      s.replace(tail, "竹片那个不用了"),
      s.replace("包装盒/", "饭盒/"),
      s.replace("纸浆|", "纸浆|我同事说/"),
    ])
      assert(!check(bad, "包装盒", "材料", ["竹片"], [1, 2, 3, 4, 5, 6], "changed").length, bad);
  }
});

test("A qualification outside the quoted span can veto an otherwise complete utterance", () => {
  const own = "纸盒/刻/云影/每套";
  for (const prefix of ["今天这张", "暂时这样", "这是网友的", "我代人问", "仅用于送礼", "临时", "假设这样"]) {
    assert(!fallback(prefix + "/" + own).length, prefix);
  }
  for (const tail of [
    "等下/我代人转述",
    "这条作废",
    "我刚才只是开玩笑",
    "我并非自己要的",
    "前面是台词",
    "不再有默认",
  ]) {
    assert(!fallback(own + "/" + tail).length, tail);
  }
  assert(fallback(own + "/刚说的色卡我换个颜色").length);
});
test("Partial alias repair cannot supply a missing fact or silently cross another source", () => {
  const s = "臂张/章！/我一贯用月白";
  assert(fallback(s).some((f) => f.subject === "臂章" && f.values[0] === "月白"));
  for (const t of [
    "同事原话/" + s,
    s + "/只是打个比方",
    s + "/上面我弟写的",
    s + "/这个默认我收回",
    s.replace("章！", "@章！"),
    s.replace("一贯", "这次"),
  ]) {
    assert(!fallback(t).length, t);
  }
  const rows = stream(s);
  for (const bad of [
    "{",
    "{}",
    JSON.stringify({
      p: [
        {
          owner: "other",
          life: "standing",
          topic: "臂章",
          field: "颜色",
          q: 0.9,
          v: ["月白"],
          e: [[3, rows[2]!.t]],
          x: [],
        },
      ],
    }),
  ]) {
    assert.equal(consolidate(decode(bad, rows, rows)?.decisions ?? []).length, 0);
  }
});
test("A second full instruction about a different subject does not cancel the first one", () => {
  const base = "草图我每次都用红墨水";
  for (const tail of [
    "请帮我重写目录，先列问题再给一个例子。",
    "只限这一次，请用加粗字体给卡片做落款。",
    "我撤回关于日记页眉的旧规定，以后无需页眉。",
  ]) {
    assert.equal(check(base + "/" + tail, "草图", "墨水", ["红墨水"], [1]).length, 1, tail);
  }
});
test("An explicit change can retire a named old value written separately from its object", () => {
  const raw = "帆布包/我一贯用紫色底色|帆布包底色/改成杏色/原来的紫色不要了/以后就这样";
  const result = check(raw, "帆布包", "底色", ["杏色"], [1, 2, 3, 4, 5, 6], "changed");
  assert.deepEqual(result[0]?.values, ["杏色"]);
  assert(result[0]?.trail?.withdrawn.includes(5));
  assert(!result[0]?.trail?.support.some((i) => [2, 5].includes(i)));
  for (const ending of [
    "刚才的规则我撤了",
    "帆布包底色/先不设了",
    "杏色也不要了",
    "杏色作废",
    "我说的只是举例",
  ]) {
    assert(
      !check(raw + "/" + ending, "帆布包", "底色", ["杏色"], [1, 2, 3, 4, 5, 6], "changed").length,
      ending,
    );
  }
  for (const newValue of ["别人家改成杏色", "这次换成杏色", "如果改成杏色", "还没确定杏色"]) {
    assert(
      !check(raw.replace("改成杏色", newValue), "帆布包", "底色", ["杏色"], [1, 2, 3, 4, 5, 6], "changed")
        .length,
      newValue,
    );
  }
});
test("A bare topic ending in a speech verb is not a quote, and an introduction stays a quote", () => {
  assert(check("步道/我一般选北线", "步道", "路线", ["北线"], [1, 2]).length);
  for (const intro of ["他讲道", "室友说道", "同伴发来的", "挚友说", "她原话"]) {
    assert(!check(intro + "/步道/我一般选北线", "步道", "路线", ["北线"], [2, 3]).length, intro);
  }
  const own = check(
    "同学用软套/我不是他/镜头盖/我只买硬壳/每个都这样",
    "镜头盖",
    "材质",
    ["硬壳"],
    [3, 4, 5],
  );
  assert.equal(own[0]?.values[0], "硬壳");
  assert(!check("他原话/镜头盖/我只买硬壳/每个都这样", "镜头盖", "材质", ["硬壳"], [2, 3, 4]).length);
  assert(
    !check("他原话/我不是他/镜头盖/我只买硬壳/每个都这样", "镜头盖", "材质", ["硬壳"], [3, 4, 5]).length,
  );
});
test("A locally complete short slot can recover a missing proposal with a verbatim trace", () => {
  for (const [raw, value] of [
    ["信纸/页眉/每次/写/星河", "星河"],
    ["访谈/片尾/雨声/就它/往后", "雨声"],
    ["胶带/印/方格/嗯/每卷/都", "方格"],
    ["以后/叫我/青苔/吧", "青苔"],
    ["领结袋/图案/青鸟/每个都这个", "青鸟"],
    ["地图/存/都用/SVG/以后", "SVG"],
  ] as const) {
    const fs = fallback(raw);
    assert.equal(fs.length, 1, raw);
    assert.equal(fs[0]!.values[0], value);
    assert(fs[0]!.cite.some((c) => c.quote.includes(value)));
    assert(fs[0]!.trail?.support.every((i) => fs[0]!.cite.some((c) => c.id === i)));
  }
  for (const raw of [
    "他原话/信纸/页眉/每次/写/星河",
    "信纸/页眉/暂时/星河",
    "信纸/页眉/星河/每次/我只是转述",
    "信纸/页眉/每次/写/星河/收回",
    "信纸/页眉/每次/@写/星河",
    "信纸/页眉/每次/写/~星河",
    "信纸/页眉/每次/写|星河",
    "我同事说/以后/叫我/青苔/吧",
    "信纸/页眉/写/星河/每次/只限今天",
    "信纸/页眉/星河/还没定/每次",
    "信纸/页眉/星河/每次/改用丹青",
    "如果开学/信纸/页眉/每次/写/星河",
    "以后/叫我/下楼/吧",
    "证件/图案/星河/每个都这个/这是别人说的",
  ]) {
    assert.equal(fallback(raw).length, 0, raw);
  }
});
test("An explicit partial spelling correction retains its unchanged suffix and source IDs", () => {
  const pos = check("音平剪辑/我说音频/格式用WAV/一直这么做", "音频剪辑", "格式", ["WAV"], [1, 2, 3, 4]);
  assert.equal(pos[0]?.subject, "音频剪辑");
  assert.deepEqual(pos[0]?.trail?.corrections[0]?.ids, [1, 2]);
  assert.equal(pos[0]?.cite[0]?.quote, "音平剪辑");
  for (const x of ["改频率", "音频", "@我说音频", "同学说音频", "正确的是别的"]) {
    assert(
      !check("音平剪辑/" + x + "/格式用WAV/一直这么做", "音频剪辑", "格式", ["WAV"], [1, 2, 3, 4]).length,
      x,
    );
  }
});
