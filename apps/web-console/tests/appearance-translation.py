"""Exercise sizing, contextual help, and offline translation in a disposable owner UI.

Run after a web build. Optionally supply --pack to exercise the real WASM worker.
Only a copy of that file is used, including for removal and recovery.
"""
import argparse
import runpy
import shutil
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

isolated_server = runpy.run_path(str(Path(__file__).with_name("interaction-smoke.py")))["isolated_server"]
TERMS = "Northwind Studio\nfield notes = 田野笔记"


def appearance(page):
    page.locator(".v2-modal-tab-label").nth(1).click()
    expect(page.locator('[data-setting="font"]')).to_be_visible()


def check_help(page):
    page.locator(".v2-modal-tab-label").nth(5).click()
    row = page.locator(".v2-ctx-threshold-row")
    help_button = row.locator(".setting-help")
    tooltip = page.locator(".setting-help-text")
    for width in (1350, 420):
        page.set_viewport_size({"width": width, "height": 720})
        info = row.locator(".v2-setting-info").bounding_box()
        presets = row.locator(".v2-seg-pills").bounding_box()
        assert info["height"] < 65 and 0 <= presets["y"] - info["y"] - info["height"] <= 16, (info, presets)
        help_button.hover()
        expect(tooltip).to_be_visible()
        rect = tooltip.bounding_box()
        assert rect["x"] >= 0 and rect["x"] + rect["width"] <= width
        help_button.click()
        page.mouse.move(2, 2)
        page.wait_for_timeout(200)
        expect(tooltip).to_be_visible()
        page.keyboard.press("Escape")
        expect(tooltip).to_have_count(0)
        expect(row).to_be_visible()
        help_button.press("Enter")
        expect(tooltip).to_be_visible()
        row.locator(".v2-setting-label").click(position={"x": 2, "y": 4})
        expect(tooltip).to_have_count(0)
        assert row.evaluate("e=>e.scrollWidth <= e.clientWidth + 1")
        help_button.click()
        other = page.locator('[data-setting="compaction"] .setting-help').nth(1)
        other.hover()
        expect(other).to_have_attribute("aria-expanded", "true")
        expect(help_button).to_have_attribute("aria-expanded", "false")
        expect(tooltip).to_have_count(1)
        page.keyboard.press("Escape")
    page.set_viewport_size({"width": 1350, "height": 900})


def check_size(page):
    appearance(page)
    row = page.locator('[data-setting="font"]')
    def sizes():
        return page.evaluate("""() => ['.v2-modal-tab-label', '.v2-composer-input',
          '.v2-footer-settings-btn','[data-setting=font] .v2-setting-label'].map(
            selector=>parseFloat(getComputedStyle(document.querySelector(selector)).fontSize))""")

    starting = sizes()
    page.evaluate("""() => {
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function(k, v) {
            if (k === 'savalet.font') {Storage.prototype.setItem = write; throw new Error('full')}
            return write.call(this,k,v)
        }
    }""")
    row.get_by_text("125%").click()
    expect(row.locator("[role=alert]")).to_be_visible()
    assert sizes() == starting
    expect(row.get_by_text("100%")).to_have_attribute("aria-pressed", "true")
    row.locator("[role=alert] button").press("Enter")
    expect(page.locator("html")).to_have_attribute("data-font", "xl")
    expect(row.get_by_text("125%")).to_be_focused()
    assert all(abs(b/a-1.25) < .01 for a,b in zip(starting, sizes())), (starting, sizes())
    page.keyboard.press("Escape")
    page.locator("button.v2-footer-settings-btn").click()
    appearance(page)
    expect(row.get_by_text("125%")).to_have_attribute("aria-pressed", "true")
    page.reload()
    expect(page.locator("html")).to_have_attribute("data-font", "xl")
    page.locator("button.v2-footer-settings-btn").click()
    appearance(page)
    for size in ("90%", "110%", "100%", "125%"):
        row.get_by_role("button", name=size).click()
        expect(row.get_by_role("button", name=size)).to_have_attribute("aria-pressed", "true")
    assert page.evaluate("localStorage.getItem('savalet.font')") == "xl"
    check_help(page)


def check_discover(page, origin):
    """Use a synthetic feed and the live worker, with the network disabled."""
    page.keyboard.press("Escape")
    url = origin + "/api/admin/discovery"
    feed = page.request.get(url).json()
    entry = dict(id="2401.00001", title="I write field notes in Northwind Studio.",
                 summary="", mark="none", matches=[], authors=[])
    cached = dict(entry, id="2401.00002", title="A cached translation",
                  translation=dict(title="另存的译文", summary=""))
    feed.update(configured=True, sources=["arxiv"], topics=[], papers=[entry, cached], other=[])
    page.route(url, lambda route: route.fulfill(json=feed), times=1)
    page.locator('button[title="发现"], button[title="Discover"]').first.click()
    articles = page.locator(".discover article")
    expect(articles).to_have_count(2)
    title = articles.first.locator("h3")
    translate = articles.first.locator('[data-action="translate"]')
    expect(translate).to_have_text("Translate locally" if page.locator("html").get_attribute("lang") == "en" else "本机翻译")
    translate.click()
    expect(title).to_contain_text("田野笔记", timeout=15000)
    panel = page.locator('[data-setting="translation"]')
    for name in ("观察记录", "田野笔记"):
        page.locator("button.v2-footer-settings-btn").click()
        appearance(page)
        panel.locator(".v2-setting-row button").last.click()
        editor = panel.locator(".glossary-editor")
        editor.locator("textarea").fill(TERMS.replace("田野笔记", name))
        editor.locator("button.primary").click()
        expect(editor).not_to_have_attribute("data-settings-draft", "saving")
        editor.locator(".v2-ghost-pill").click()
        expect(panel.locator(".v2-setting-row button").last).to_be_focused()
        page.keyboard.press("Escape")
        expect(panel).to_have_count(0)
        expect(title).to_contain_text(entry["title"])
        expect(articles.last.locator("h3")).to_contain_text(cached["title"])
        translate.click()
        expect(title).to_contain_text(name, timeout=15000)
    local = page.locator('.discover [data-engine="local"]')
    llm = page.locator('.discover [data-engine="llm"]')
    expect(local).to_have_attribute("aria-pressed", "true")
    calls = []

    def model(route):
        calls.append(route.request.post_data_json)
        route.fulfill(json=dict(title="模型译文", summary=""))

    page.route(url, model)
    page.route(url + "?view=translation_mode", lambda r: r.fulfill(status=500, json={"error": "TEST"}), times=1)
    llm.click()
    retry = page.locator(".discover [role=alert] button")
    expect(retry).to_be_visible()
    expect(local).to_have_attribute("aria-pressed", "true")
    expect(title).to_contain_text("田野笔记")
    retry.click()
    expect(llm).to_have_attribute("aria-pressed", "true")
    expect(page.locator(".discover-cost")).to_be_visible()
    assert page.request.get(url).json()["translation_mode"] == "llm"
    expect(title).to_contain_text(entry["title"])
    expect(articles.last.locator("h3")).to_contain_text("另存的译文")
    assert not calls
    translate.press("t")
    expect(title).to_contain_text("模型译文")
    translate.click()
    expect(title).to_contain_text(entry["title"])
    translate.click()
    expect(title).to_contain_text("模型译文")
    local.click()
    expect(title).to_contain_text("田野笔记")
    llm.click()
    expect(title).to_contain_text("模型译文")
    local.click()
    expect(local).to_have_attribute("aria-pressed", "true")
    assert page.request.get(url).json()["translation_mode"] == "local"
    assert calls == [dict(action="translate", id=entry["id"])]
    page.unroute(url, model)
    page.locator("button.v2-footer-settings-btn").click()
    appearance(page)
    panel.locator("button[aria-expanded]").last.click()


def check_translation(page, origin, pack):
    search = page.locator(".v2-modal-search-input")
    search.fill("Mozilla")
    search.press("Enter")
    panel = page.locator('[data-setting="translation"]')
    expect(panel).to_be_focused()
    manage = panel.locator("button[aria-expanded]").last
    manage.click()
    expect(panel.locator(".translation-pack")).to_be_visible()
    if not pack:
        expect(panel.locator(".translation-pack button.primary")).to_be_disabled()
    panel.locator(".v2-setting-row button").last.click()
    editor = panel.locator(".glossary-editor")
    field = editor.locator("textarea")
    field.fill("Broken = ")
    expect(editor.locator("[role=alert]")).to_be_visible()
    expect(editor.locator("button.primary")).to_be_disabled()
    field.fill(TERMS)
    page.keyboard.press("Escape")
    expect(page.locator("dialog.sv-removal")).to_be_visible()
    page.keyboard.press("Escape")
    expect(field).to_have_value(TERMS)
    editor.locator(".v2-ghost-pill").click()
    panel.locator(".v2-setting-row button").last.click()
    expect(field).to_have_value("")
    field.fill(TERMS)
    api = origin + "/api/admin/translation"
    page.route(api, lambda route: route.fulfill(status=500, json={"error": "TEST_SAVE_FAILURE"}), times=1)
    editor.locator("button.primary").click()
    expect(editor.locator("[role=alert]")).to_be_visible()
    expect(field).to_have_value(TERMS)
    editor.locator("button.primary").press("Enter")
    expect(editor.locator("button.primary")).to_be_disabled()
    assert page.request.post(api, data={"action":"glossary"}).json()["text"] == TERMS
    editor.locator(".v2-ghost-pill").click()
    if pack:
        trial = panel.locator(".translation-trial")
        for text, expected in [
            ("I write field notes in Northwind Studio.", ["田野笔记", "Northwind Studio"]),
            ("Robotics: Control of Skyfin in Atlas Lab and Nimbus Studio", ["Skyfin", "Atlas Lab", "Nimbus Studio"]),
        ]:
            trial.locator("input").fill(text)
            trial.locator("input").press("Enter")
            for term in expected:
                expect(trial.locator("[role=status]")).to_contain_text(term, timeout=15000)
            assert "XZ-" not in trial.inner_text()
        check_discover(page, origin)
        remove = panel.locator(".translation-pack .v2-ghost-pill")
        remove.click()
        remove.click()  # cancel removal
        expect(trial).to_be_visible()
        remove.click()
        panel.locator(".translation-pack .v2-btn-pill").last.click()
        expect(trial).to_have_count(0)
        assert page.request.get(api).json()["state"] == "absent"
        assert page.request.post(api, data={"action":"glossary"}).json()["text"] == TERMS


def exercise(browser, theme, lang, pack):
    errors = []
    with tempfile.TemporaryDirectory(prefix="savalet-ui-") as home, browser.new_context(
            color_scheme=theme, viewport={"width": 1350, "height": 900}, service_workers="block") as context:
        root = Path(home, "data")
        root.mkdir()
        if pack:
            shutil.copyfile(pack, root / "mozilla-en-zh-hans-v3.pack")
        with isolated_server(home) as origin:
            def local_only(route):
                if not route.request.url.startswith(origin + "/"):
                    errors.append("Unexpected outbound request")
                    return route.abort()
                route.continue_()
            context.route("**/*", local_only)
            page = context.new_page()
            page.set_default_timeout(6500)
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("console", lambda m: errors.append(m.text) if m.type == "error" and "500" not in m.text else None)
            page.add_init_script(f"localStorage.setItem('savalet.lang','{lang}');" +
                                 "window.violations=[];document.addEventListener('securitypolicyviolation',e=>violations.push(e.violatedDirective));")
            assert "content-security-policy" in page.goto(origin).headers
            page.wait_for_timeout(950)
            for label in ("跳过", "Skip", "Skip intro"):
                button = page.get_by_text(label, exact=True).first
                if button.is_visible():
                    button.click()
            page.locator("button.v2-footer-settings-btn").click()
            check_size(page)
            check_translation(page, origin, pack)
            assert not page.evaluate("window.violations")
            assert not errors, errors
        with isolated_server(home) as restarted:
            result = context.request.post(restarted + "/api/admin/translation", data={"action":"glossary"}).json()
            assert result["text"] == TERMS


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", default="chromium", choices=["chrome", "msedge", "chromium"])
    parser.add_argument("--pack", type=Path)
    args = parser.parse_args()
    with sync_playwright() as driver:
        browser = driver.chromium.launch(channel=args.channel)
        for theme, lang in (("light", "zh"), ("dark", "en")):
            exercise(browser, theme, lang, args.pack)
            print("PASS", theme, lang, "text size, help, offline translation", flush=True)
        browser.close()
