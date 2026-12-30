import assert from "node:assert/strict";
import test from "node:test";
import { sharedLink, topics, revisit } from "../public/capture.js";

test("native shares classify only exact hosts and their subdomains, without fetching content", () => {
  for (const [host, source] of [
    ["www.nowcoder.com", "牛客"], ["xhslink.com", "小红书"], ["b23.tv", "哔哩哔哩"],
    ["www.zhihu.com", "知乎"], ["www.cnblogs.com", "博客园"], ["x.com", "X"],
  ]) assert.deepEqual(sharedLink("原文 https://" + host + "/p?a=2。附注"), { source, url: "https://" + host + "/p?a=2" });
  assert.equal(sharedLink("https://x.com.evil.example").source, "x.com.evil.example");
  assert.equal(sharedLink("file:///secret"), undefined);
  assert.equal(sharedLink("https://account:pw@x.com/"), undefined);
});

test("revisit favors exact links, skips shared and duplicated notes, and stays bounded", () => {
  const local = (id, text) => ({ id, text, local: true });
  const current = local("a", "https://example.org/a #光影 #街拍");
  const list = [current, local("b", "人像 #光影"), local("c", "街头 #光影 #街拍"),
    local("d", "旧链接 https://example.org/a"), local("e", "人像 #光影"),
    local("f", "其他 https://example.org/b"), { ...local("g", "#街拍"), local: false },
    { ...local("h", "#光影"), libraryId: "shared" }, local("i", current.text)];
  assert.deepEqual(revisit(list, current).map(m => [m.note.id, m.sameLink, m.tags]),
    [["d", true, []], ["c", false, ["#光影", "#街拍"]], ["b", false, ["#光影"]]]);
  assert.deepEqual(revisit(list, list[6]), []);
  assert.deepEqual(revisit(list, list[7]), []);
  assert.deepEqual(revisit(list, list[5]), []);
  assert.deepEqual(revisit([...Array(200).fill(current), list[3]], current), []);
  assert.equal(revisit([...list, local("j", "主题 #街拍")], current).length, 3);
});

test("local interests use explicit hashtags and count each note only once", () => {
  assert.deepEqual(topics([{ text: "#旅行 #旅行 #光影" }, { text: "#旅行。\n# Markdown\nhttps://example.com/#test" }]),
    [["#旅行", 2], ["#光影", 1]]);
});
