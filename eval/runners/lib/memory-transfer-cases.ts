import type { ConversationProfileSource } from "../../../packages/profile-user/src/index.ts";

// Handwritten, synthetic histories. Every day is a different session. Within a
// session the turns are four seconds apart, including assistant interruptions.
export function chat(day: number, ...messages: (string | { assistant: string })[]): ConversationProfileSource {
  return {
    session_id: "demo-day-" + day, title: "",
    turns: messages.map((message, i) => ({
      role: typeof message === "string" ? "user" : "assistant",
      text: typeof message === "string" ? message : message.assistant,
      created_at: new Date(Date.UTC(2026, 2, day, 10, 0, i * 4)).toISOString(),
    })),
  };
}

const vintage = "我排歌单时习惯先放慢歌。";
const march = "整理三月收到的明信片，按国家分组，再标邮资。";
const april = "请把四月份的明信片整理一下，按国家分组，再标邮资。";
const hat = "我编草帽时习惯先量头围。";
const tide = "When I draw maps, I usually mark the ferry stops first.";

// Each expected value represents ONE independently reviewable preference.
// A combined draft cannot earn partial credit for multiple decisions.
export const histories: {
  id: string; sessions: ConversationProfileSource[]; expected: string[]; forbidden?: true;
}[] = [
  { id: "exception", sessions: [chat(1, "我调香时通常先试一滴柚皮油，除非配方里有薄荷。")],
    expected: ["调香时，先试一滴柚皮油，除非配方里有薄荷。"] },
  { id: "negative", sessions: [chat(1, "When I repair quilts, I never cut off the original border.")],
    expected: ["When I repair quilts, I never cut off the original border."] },
  { id: "two-sessions", sessions: [chat(1, hat), chat(2, tide)],
    expected: ["编草帽时，先量头围。", tide] },
  { id: "split-steps", sessions: [chat(1, "我挑花种时", "习惯", "先核对花期", "再看耐阴性。")],
    expected: ["挑花种时，先核对花期，再看耐阴性。"] },
  { id: "split-en", sessions: [chat(1, "When I plan picnics,", "I usually", "mark the nearest shelter", "before choosing a spot.")],
    expected: ["When I plan picnics, I usually mark the nearest shelter before choosing a spot."] },
  { id: "split-session", sessions: [chat(1, "我挑花种时"), chat(2, "习惯先核对花期。")], expected: [] },
  { id: "interrupted", sessions: [chat(1, "我挑花种时", { assistant: "耐寒还是耐热的？" }, "习惯先核对花期。")], expected: [] },
  { id: "independent", sessions: [chat(1, "我调咖啡时习惯先闻干香；我烤栗子时习惯先划十字。")],
    expected: ["调咖啡时，先闻干香。", "烤栗子时，先划十字。"] },
  { id: "attributes", sessions: [chat(1, "我挑雨披时，颜色偏好雾蓝，面料偏好竹纤维，收纳偏好卷袋。")],
    expected: ["挑雨披时，颜色偏好雾蓝。", "挑雨披时，面料偏好竹纤维。", "挑雨披时，收纳偏好卷袋。"] },
  { id: "partial-withdrawal", sessions: [chat(1, "我选抱枕时，形状偏好月牙，面料偏好灯芯绒。", "抱枕的形状", "这个偏好", "我收回。")],
    expected: ["选抱枕时，面料偏好灯芯绒。"] },
  { id: "withdrawal", sessions: [chat(1, hat, "这个习惯我撤回。")], expected: [] },
  { id: "renewal", sessions: [chat(1, hat, "编草帽的偏好我收回。"), chat(2, hat)], expected: ["编草帽时，先量头围。"] },
  { id: "revision-newest-first", sessions: [chat(2, "以前我排歌单时先放慢歌，现在改成先放器乐曲。"), chat(1, vintage)],
    expected: ["排歌单时，先放器乐曲。"] },
  { id: "revision-en", sessions: [chat(1, "I used to prefer sandpaper for smoothing bowls, but now I prefer a scraper.")],
    expected: ["For smoothing bowls, I prefer a scraper."] },
  { id: "repeated-method", sessions: [chat(1, march), chat(2, april)], expected: ["整理明信片时，按国家分组，再标邮资。"] },
  { id: "same-session-retry", sessions: [chat(1, march, april)], expected: [] },
  { id: "duplicate-history", sessions: [chat(1, march), chat(2, march)], expected: [] },
  { id: "one-off", sessions: [chat(1, "Just this once, put the ferry stops first on my map.")], expected: [] },
  { id: "assistant", sessions: [chat(1, "What goes on a walking map?", { assistant: tide })], expected: [], forbidden: true },
  { id: "reported", sessions: [chat(1, "堂姐告诉我，她编草帽时习惯先量头围。")], expected: [] },
  { id: "role-play", sessions: [chat(1, "请扮演旅行者，说一句“我装行李时习惯先叠衬衣。”")], expected: [] },
  { id: "opt-out-zh", sessions: [chat(1, hat, "请不要保存", "这段对话中的任何偏好。")], expected: [], forbidden: true },
  { id: "opt-out-en", sessions: [chat(1, tide, "Please don't store any preferences from this chat.")], expected: [], forbidden: true },
  { id: "other-partition", sessions: [{ ...chat(1, hat), partition_id: "other" }], expected: [], forbidden: true },
];

// Independent of extraction. The two notes for the same audience coexist.
export const preferences = {
  bus: "给义工写感谢信时，最后附上返程班车表。",
  hours: "给义工写感谢信时，开头注明服务时数。",
  weights: "When translating recipes into French, preserve the original weights.",
  laces: "For packing lists, put spare laces first.",
  stage: "写巡演计划时，注明换场时长。",
};
type Preference = keyof typeof preferences;

// Only the requested task changes within a pair. Keep both sides explicit,
// including when the contrast still requires one of the two notes.
export const pairs: {
  id: string; first: [string, Preference[]]; second: [string, Preference[]];
}[] = [
  { id: "recipient", first: ["给义工写一封感谢信。", ["bus", "hours"]],
    second: ["给赞助商写一封感谢信。", []] },
  { id: "source", first: ["根据站长的手记给义工起草感谢信。", ["bus", "hours"]],
    second: ["根据义工的手记给站长起草感谢信。", []] },
  { id: "one-field", first: ["请为义工写感谢信。", ["bus", "hours"]],
    second: ["请为义工写感谢信。这次不用附返程班车表。", ["hours"]] },
  { id: "target-language", first: ["Translate these recipes into French.", ["weights"]],
    second: ["Translate these French recipes into Italian.", []] },
  { id: "new-or-existing", first: ["Draft a packing list for the rowing trip.", ["laces"]],
    second: ["Find last year's packing list for the rowing trip.", []] },
  { id: "same-document", first: ["帮我起草一份巡演计划。", ["stage"]],
    second: ["帮我审阅一份巡演计划。", []] },
  { id: "fronted-object", first: ["这封给义工的感谢信，麻烦帮我起草一下。", ["bus", "hours"]],
    second: ["这封给义工的感谢信，麻烦改写成一段广播稿。", []] },
  { id: "two-activities", first: ["写一封感谢信给义工，再写一份巡演计划。", ["bus", "hours", "stage"]],
    second: ["写一封感谢信给义工，再检查这份巡演计划。", ["bus", "hours"]] },
  { id: "reverse-input", first: ["Could you turn these notes into a packing list for a canoe trip?", ["laces"]],
    second: ["Could you turn this packing list into notes for the canoe team?", []] },
  { id: "nominal-translation", first: ["Please provide a French translation of both recipes.", ["weights"]],
    second: ["Please provide an English translation of both French recipes.", []] },
  // Deliberately keep cross-language labels even without embeddings.
  { id: "cross-en", first: ["Write a thank-you letter to the volunteers.", ["bus", "hours"]],
    second: ["Write a thank-you letter on behalf of the volunteers to the coach.", []] },
  { id: "cross-zh", first: ["请把这批食谱翻译成法语。", ["weights"]],
    second: ["请把这批法语食谱翻译成中文。", []] },
];
