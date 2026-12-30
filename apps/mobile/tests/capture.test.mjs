import assert from "node:assert/strict";
import test from "node:test";
import { sharedLink, topics } from "../public/capture.js";

test("native shares classify only exact hosts and their subdomains, without fetching content", () => {
  for (const [host, source] of [
    ["www.nowcoder.com", "牛客"], ["xhslink.com", "小红书"], ["b23.tv", "哔哩哔哩"],
    ["www.zhihu.com", "知乎"], ["www.cnblogs.com", "博客园"], ["x.com", "X"],
  ]) assert.deepEqual(sharedLink("原文 https://" + host + "/p?a=2。附注"), { source, url: "https://" + host + "/p?a=2" });
  assert.equal(sharedLink("https://x.com.evil.example").source, "x.com.evil.example");
  assert.equal(sharedLink("file:///secret"), undefined);
  assert.equal(sharedLink("https://account:pw@x.com/"), undefined);
});

test("local interests use explicit hashtags and count each note only once", () => {
  assert.deepEqual(topics([{ text: "#旅行 #旅行 #光影" }, { text: "#旅行。\n# Markdown\nhttps://example.com/#test" }]),
    [["#旅行", 2], ["#光影", 1]]);
});
