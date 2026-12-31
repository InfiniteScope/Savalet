"""Measure the phone's usable viewport with synthetic notes and a simulated Android bridge."""
import argparse
import json
from pathlib import Path
import tempfile

from playwright.sync_api import expect, sync_playwright
from interaction import TESTS, peer


BRIDGE = """
window.__TAURI_INTERNALS__ = {invoke: async (_, {action, body}) => {
  const ok = data => ({status:200, data});
  const en = navigator.language.startsWith("en");
  const many = f => Array.from({length:12}, (_,i) => f(String(i + 1)));
  if (action === "share") return ok({});
  if (action === "pair") return ok({token:"x".repeat(43), libraryId:"demo", deviceId:"phone",
    scope:"mobile-demo", access:"read", chat:true, chatTarget:"Model · example.org", confirmRequired:true});
  if (action === "confirm") return ok({ok:true, capabilities:{stream:true, knowledge:true, agent:true}});
  if (action === "knowledge" && body.op === "list") return ok({workspaces:many(i =>
    ({id:"space"+i,name:(en?"Reading journal ":"阅读笔记 · ") + i}))});
  if (action === "profile" && body.op === "list") return ok({active:12, drafts:0,
    entries:many(i => ({id:"p"+i, category:"interest", label:(en?"Illustration ":"插画 · ") + i,
       version:"1", status:"active", value:en?"Watercolor sketches":"偏爱水彩速写"}))});
  return {status:403, data:{error:"unavailable"}};
}};
"""


def exercise(browser, origin, locale, scheme, width, height, snapshots=None, public=None):
    zh = locale == "zh-CN"
    errors = []
    with browser.new_context(locale=locale, color_scheme=scheme, is_mobile=True, has_touch=True,
                             viewport={"width": width, "height": height}, reduced_motion="reduce") as context:
        # A saved public/ tree lets the same fixture measure a pre-change build.
        if public:
            def intercept(route):
                name = route.request.url.removeprefix(origin).lstrip("/") or "index.html"
                target = (public / name).resolve()
                if target.is_file() and target.is_relative_to(public):
                    route.fulfill(path=target)
                else:
                    route.abort()
            context.route("**/*", intercept)
        context.add_init_script(BRIDGE)
        page = context.new_page()
        page.on("pageerror", lambda err: errors.append(str(err)))
        page.set_default_timeout(5000)
        page.goto(origin)
        data = {}
        def touch_targets(selectors):
            if public:
                return
            undersized = page.evaluate("""selectors => Array.from(document.querySelectorAll(selectors))
              .filter(button => {
                const box = button.getBoundingClientRect();
                return box.width && (box.width < 48 || box.height < 48);
              }).map(button => button.id || button.className)""", selectors)
            assert not undersized, undersized

        def measure(name, selector=None, bottom="nav"):
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (name, width)
            if selector:
                data[name] = page.evaluate("""([selector,bottom]) => {
                  const rows = Array.from(document.querySelectorAll(selector), n => n.getBoundingClientRect());
                  const edge = document.querySelector(bottom).getBoundingClientRect();
                  const limit = bottom === "nav" ? edge.top : edge.bottom;
                  return {start:Math.round(rows[0].top), row:Math.round(rows[0].height),
                    visible:rows.filter(r => r.top>=0 && r.bottom <= limit).length};
                }""", [selector, bottom])
            if snapshots:
                page.screenshot(path=snapshots / f"{width}-{name}.png")

        page.tap('[data-tab="sync"]')
        page.tap("#connect")
        page.fill("#code", "https://127.0.0.1:8789|" + "a" * 64 + "|" + "b" * 24)
        page.tap("#confirm")
        expect(page.locator("#connection")).to_have_text("电脑在线 · 直连" if zh else "Online · direct")
        measure("sync")
        page.tap('[data-tab="library"]')
        for i in range(8):
            page.tap("#add" if i else "#empty-action")
            page.fill("#text", f"河岸写生 · {i+1}\n色彩与光线的变化" if zh else f"Riverbank · {i+1}\nLight and color")
            page.tap("#confirm")
            expect(page.locator("#notes li")).to_have_count(i + 1)
        page.reload()
        expect(page.locator("#notes li")).to_have_count(8)
        measure("notes", "#notes li")
        touch_targets("#open-profile, #favorite-filter, #add, #insight-open, #notes button, nav button")
        expect(page.locator("#add")).to_have_accessible_name("记一条" if zh else "New note")
        page.tap("#favorite-filter")
        expect(page.locator("#favorite-filter")).to_have_attribute("aria-current", "page")
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        page.tap("#favorite-filter")
        page.tap('[data-tab="knowledge"]')
        expect(page.locator(".file-row")).to_have_count(12)
        measure("knowledge", "#kb-items li")
        touch_targets("#kb-refresh, .switch button, .file-row, #kb-ask")
        page.tap('[data-tab="chat"]')
        expect(page.locator("#chat-ready")).to_be_visible()
        data["chatHeight"] = round(page.locator("#messages").bounding_box()["height"])
        measure("chat")
        touch_targets("#new-chat, #delete-chat, #agent-toggle, #chat-attach, #chat-send")
        page.fill("#message", "draft")
        page.set_viewport_size({"width": width, "height": 350})
        expect(page.locator("#message")).to_be_in_viewport(ratio=1)
        expect(page.locator("#chat-send")).to_be_in_viewport(ratio=1)
        expect(page.locator("#message")).to_have_value("draft")
        page.set_viewport_size({"width": width, "height": height})
        page.tap("#open-profile")
        expect(page.locator(".sv-profile-card")).to_have_count(12)
        measure("profile", ".sv-profile-card", ".sv-profile-body")
        touch_targets(".sv-profile button")
        page.keyboard.press("Escape")
        expect(page.locator(".sv-profile")).not_to_be_visible()
        assert not errors, errors
        print(width, json.dumps(data))
        if not public:
            assert data["notes"]["visible"] >= 4, data
            assert data["knowledge"]["visible"] >= 5, data
            assert data["chatHeight"] >= height * .56, data
            assert data["profile"]["visible"] >= 2, data


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--channel", default="msedge")
    parser.add_argument("--public", type=Path)
    parser.add_argument("--screenshots", action="store_true")
    args = parser.parse_args()
    public = args.public.resolve() if args.public else None
    snapshots = TESTS / ("density-before" if public else "density-after") if args.screenshots else None
    if snapshots:
        snapshots.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=TESTS, prefix="density-") as home:
        tempfile.tempdir = home
        with sync_playwright() as pw, peer(home) as (origin, _, _):
            browser = pw.chromium.launch(channel=args.channel)
            try:
                exercise(browser, origin, "zh-CN", "light", 360, 720, snapshots, public)
                exercise(browser, origin, "en-US", "dark", 320, 640, snapshots, public)
            finally:
                browser.close()
