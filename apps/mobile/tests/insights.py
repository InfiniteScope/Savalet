"""Mobile organization and recommendations on a real page with an isolated Android bridge."""
import argparse
import tempfile
from playwright.sync_api import expect, sync_playwright
from interaction import TESTS, peer


BRIDGE = """
window.calls = [];
window.granted = sessionStorage.granted === 'true';
window.__TAURI_INTERNALS__ = {invoke: async (_, {action, body, handle}) => {
  const ok = data => ({status:200, data});
  const token = "x".repeat(43);
  if (action === "deliver_revocations" && !handle && !Object.keys(body).length) return ok({pending:0});
  if (action === "share") return ok({});
  if (action === "pair") return ok({token,libraryId:"demo",deviceId:"phone",scope:"mobile-demo",
    access:"read",confirmRequired:true});
  calls.push({action,body});
  if (handle === token) {
    if (action === "confirm") return ok({ok:true,capabilities:{profile:granted,digest:granted}});
    if (granted && action === "profile" && body.op === "topics") return ok({topics:["Ceramics"]});
    if (granted && action === "digest" && !Object.keys(body).length) {
      if (window.fail) return {status:503,data:{error:"unavailable"}};
      return ok({enabled:true,items:[
        {title:navigator.language.startsWith("zh")?"水彩画":"Watercolor",
          url:"https://example.org/paint",excerpt:"<img src=x>"},
        {title:"Ceramics",url:"https://example.org/clay",excerpt:"Glazes"},
        {title:"Unrelated",url:"https://example.org/other",excerpt:"Cycling"},
      ]});
    }
  }
  console.error("unexpected request",action);
  return {status:403,data:{error:"unavailable"}};
}};
"""


def exercise(browser, origin, english, screenshots):
    def tr(zh, en):
        return en if english else zh

    errors = []
    with browser.new_context(locale=tr("zh-CN", "en-US"), color_scheme=tr("light", "dark"),
                             viewport={"width": tr(360, 320), "height": tr(720, 640)},
                             is_mobile=True, has_touch=True) as context:
        context.add_init_script(BRIDGE)
        page = context.new_page()
        page.set_default_timeout(5000)
        page.on("pageerror", lambda err: errors.append(str(err)))
        page.on("console", lambda c: errors.append(c.text) if "unexpected request" in c.text else None)
        page.on("request", lambda req: errors.append("external") if not req.url.startswith(origin + "/") else None)
        page.goto(origin)
        panel = page.locator("#insights")
        body = panel.locator("#insight-body")
        groups = body.locator("[data-group]")
        feedback = panel.locator("#insight-feedback")
        articles = body.locator("article")
        topic = tr("水彩画", "Watercolor")

        def press(zh, en):
            panel.get_by_role("button", name=tr(zh, en), exact=True).tap()

        def discover():
            press("发现", "Discover")
            assert body.evaluate("el => el.scrollWidth <= el.clientWidth")

        def photo(name):
            if screenshots:
                page.screenshot(animations="disabled", path=TESTS / f"insights-{'en' if english else 'zh'}-{name}.png")

        def grant(value):
            page.tap('[data-tab="sync"]')
            page.evaluate("value => { window.granted = value; sessionStorage.granted = value; }", value)
            page.tap("#refresh-access")
            expect(page.locator("#receipts")).to_contain_text(
                tr("发现", "Discover") if value else tr("尚未开放", "No extra access"))
            page.tap('[data-tab="library"]')

        # Repeated untagged notes are grouped without uploading any text.
        for i, title in enumerate(["Mist", "Canopy"]):
            page.tap("#add" if i else "#empty-action")
            page.fill("#text", title + "\n" + topic)
            page.tap("#confirm")
            expect(page.locator("#notes li")).to_have_count(i + 1)
        page.tap("#insight-open")
        expect(groups).to_have_count(1)
        expect(groups).to_contain_text(topic)
        photo("groups")
        groups.tap()
        expect(body.locator(".insight-preview")).to_have_count(2)
        assert not page.evaluate("calls.length")

        # Simulate a failed settings transaction, then retry and reload.
        page.evaluate("""() => {
          const put = IDBObjectStore.prototype.put;
          IDBObjectStore.prototype.put = function(value,key) {
            if (key !== "insights") return put.apply(this, arguments);
            IDBObjectStore.prototype.put = put;
            throw new DOMException("quota", "QuotaExceededError");
          };
        }""")
        press("隐藏此主题", "Hide topic")
        expect(feedback).to_contain_text(tr("未保存", "Not saved"))
        expect(body.locator(".insight-preview")).to_have_count(2)
        press("重试", "Retry")
        expect(feedback).to_contain_text(tr("已隐藏", "Hidden"))
        expect(groups).to_have_count(0)
        page.reload()
        page.tap("#insight-open")
        expect(groups).to_have_count(0)
        press("偏好", "Controls")
        press("恢复 " + topic, "Restore " + topic.lower())
        expect(feedback).to_contain_text(tr("已恢复", "Restored"))
        press("主题", "Topics")
        expect(groups).to_have_count(1)
        page.tap("#insight-close")
        page.locator("#notes .preview").first.tap()
        page.tap("#revisit summary")
        expect(page.locator("#related-notes")).to_contain_text("Mist")
        page.keyboard.press("Escape")

        page.tap('[data-tab="sync"]')
        page.tap("#connect")
        page.fill("#code", "https://127.0.0.1:8789|" + "a"*64 + "|" + "b"*24)
        page.tap("#confirm")
        expect(page.locator("#connection")).to_have_text(tr("电脑在线 · 直连", "Online · direct"))
        page.tap('[data-tab="library"]')
        page.tap("#insight-open")
        discover()
        expect(body).to_contain_text(tr("手机配对", "Allow Discovery"))
        assert not page.evaluate("calls.some(c=>['profile','digest'].includes(c.action))")
        page.tap("#insight-close")

        # One-shot profile access expires when the sheet closes.
        grant(True)
        page.tap("#insight-open")
        discover()
        expect(articles).to_have_count(1)
        expect(articles).to_contain_text(topic)
        expect(articles.locator("img")).to_have_count(0)
        assert not page.evaluate("calls.some(c=>c.action==='profile')")
        press("本次参考已确认兴趣", "Use approved interests once")
        expect(articles).to_have_count(2)
        expect(body).to_contain_text("Ceramics")
        expect(body).not_to_contain_text("Unrelated")
        photo("discover")
        press("本次略过", "Skip this time")
        expect(articles).to_have_count(1)
        press("偏好", "Controls")
        expect(body).not_to_contain_text("ceramics")
        page.tap("#insight-close")
        page.tap("#insight-open")
        discover()
        expect(articles).to_have_count(1)
        expect(body).not_to_contain_text("Ceramics")
        page.evaluate("window.fail=true")
        press("刷新", "Refresh")
        expect(body).to_contain_text(tr("读取失败", "Check your connection"))
        expect(articles).to_have_count(0)
        page.evaluate("window.fail=false")
        press("刷新", "Refresh")
        expect(articles).to_have_count(1)

        # Opening the proposed interest pre-fills a draft; leaving never submits.
        press("主题", "Topics")
        groups.tap()
        press("起草兴趣建议", "Draft an interest")
        profile = page.locator(".sv-profile")
        expect(profile.locator("select")).to_have_value("interest")
        expect(profile.locator("textarea")).to_have_value(tr("我对水彩画感兴趣。", "I am interested in Watercolor."))
        page.once("dialog", lambda dialog: dialog.accept())
        page.keyboard.press("Escape")
        expect(profile).not_to_be_visible()
        assert page.evaluate("calls.filter(c=>c.action==='profile').map(c=>c.body.op)") == ["topics"]
        page.tap("#insight-open")
        press("偏好", "Controls")
        press("暂停自动整理与发现", "Pause organizing and discovery")
        expect(feedback).to_contain_text(tr("已暂停", "Paused"))
        page.reload()
        expect(page.locator("#insight-open")).to_have_text(tr("整理已暂停", "Paused"))
        page.tap("#insight-open")
        expect(panel.locator("#insight-tabs button")).to_have_count(0)
        assert not page.evaluate("calls.some(c=>c.action==='digest')")
        # The user can open Discover before the next idle slot on a busy phone.
        page.evaluate("window.requestIdleCallback = fn => setTimeout(fn, 750)")
        press("恢复自动整理", "Resume")
        expect(feedback).to_contain_text(tr("已恢复", "Resumed"))
        discover()
        assert not errors, errors
        expect(articles).to_have_count(1)
        press("记一条", "Capture")
        expect(page.locator("#text")).to_have_value(topic + "\n\nhttps://example.org/paint\n\n<img src=x>")
        expect(page.locator("#notes li")).to_have_count(2)
        page.tap("#confirm")
        expect(page.locator("#notes li")).to_have_count(3)
        page.tap("#insight-open")
        discover()
        expect(articles).to_have_count(0)
        page.tap("#insight-close")
        grant(False)
        page.tap("#insight-open")
        discover()
        expect(body).to_contain_text(tr("手机配对", "Allow Discovery"))
        expect(articles).to_have_count(0)
        assert not errors, errors
        print("PASS insights", tr("zh light", "en dark"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--channel", default="msedge")
    parser.add_argument("--screenshots", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(dir=TESTS, prefix="insights-") as home:
        tempfile.tempdir = home
        with sync_playwright() as pw, peer(home) as (origin, _, _):
            browser = pw.chromium.launch(channel=args.channel)
            try:
                for english in (False, True):
                    exercise(browser, origin, english, args.screenshots)
            finally:
                browser.close()
