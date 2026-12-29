"""Offline discovery checks against built UI, loopback HTTP, synthetic catalog IPC and feeds."""
import argparse
import json
import runpy
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

smoke = runpy.run_path(str(Path(__file__).with_name("interaction-smoke.py")))


def seed(home):
    spaces = []
    for identifier, scope in [("ws_notes", "owner-private"), ("ws_blog", "blog-public")]:
        path = home / identifier
        path.mkdir()
        spaces.append(dict(id=identifier, name=identifier, path=str(path), visibility=scope, allow_owner_write=False))
    note = dict(doc_id="doc", file_id="file", workspace_id="ws_notes", rel_path="private/湿地遥感笔记.md",
                visibility="owner-private", index_state="indexed", mime="text/markdown", processing_depth="deep-index",
                source_updated_at="2025-01-14T00:00:00Z", indexed_at=None, error_message=None, size_bytes=10, content_hash="v1")
    (home / "atlas-fixture.json").write_text(json.dumps(dict(workspaces=spaces, ipc=dict(files=[note]))), encoding="utf-8")
    articles = [dict(id=f"2502.0000{i}", title=title, authors=["Ada"], summary="Local fixture", published="2025-02-02")
                for i, title in enumerate(["湿地遥感分类进展", "SQL queries", "陶瓷修复", "陶瓷修复课程"])]
    (home / "data").mkdir()
    (home / "data/discovery.json").write_text(json.dumps(dict(
        sources=["arxiv"], topics=["SQL"], items=articles, marks={}, daily=False, checked_at=None, issue=None
    )), encoding="utf-8")


def check(browser, lang, theme):
    t = lambda zh, en: zh if lang == "zh" else en
    errors = []
    with tempfile.TemporaryDirectory(prefix="savalet-ui-", dir=smoke["TEST_ROOT"]) as directory:
        seed(Path(directory))
        for restart in [False, True]:
            detached = restart and theme == "dark"
            if detached:
                fixture = Path(directory, "atlas-fixture.json")
                data = json.loads(fixture.read_text(encoding="utf-8"))
                data["workspaces"] = [ws for ws in data["workspaces"] if ws["id"] != "ws_notes"]
                fixture.write_text(json.dumps(data), encoding="utf-8")
            with smoke["isolated_server"](directory) as origin, browser.new_context(
                    viewport={"width": 1380, "height": 860}, color_scheme=theme, service_workers="block") as ctx:
                url = origin + "/api/admin/discovery"

                def local_only(route):
                    if not route.request.url.startswith(origin + "/"):
                        errors.append("External request")
                        return route.abort()
                    route.continue_()

                ctx.route("**/*", local_only)
                page = ctx.new_page()
                page.set_default_timeout(6500)
                page.add_init_script(f"localStorage.setItem('savalet.theme','{theme}');localStorage.setItem('savalet.lang','{lang}');"
                                     "window.violations=[];document.addEventListener('securitypolicyviolation',e=>violations.push(e.violatedDirective));")
                page.on("pageerror", lambda err: errors.append(str(err)))
                page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" and "500" not in msg.text else None)
                assert "content-security-policy" in page.goto(origin).headers
                page.locator(".gs-dialog .gs-skip").click()
                nav = page.locator('.v2-nav-row[title="' + t("发现", "Discover") + '"]')
                nav.click()
                form = page.locator(".discover-form")
                options = page.locator("#discover-tracking")
                feedback = form.get_by_label(t("按稍后阅读", "Rank similar"))
                settings = page.get_by_role("button", name=t("兴趣与来源", "Interests & sources"), exact=True)
                tab = lambda name: page.locator('[data-list="' + name + '"]')
                articles = page.locator(".discover article")
                read = lambda: ctx.request.get(url).json()
                try:
                    if restart:
                        assert read()["tracking_workspace"] == "ws_notes" and not read()["use_feedback"]
                        tab("updates").click()
                        if detached:
                            expect(articles).to_have_count(0)
                            assert read()["tracking"]["status"] == "unavailable"
                            settings.click()
                            expect(form.locator(".discover-tracking-warning")).to_be_visible()
                            feedback.check()
                            with page.expect_request(lambda r: r.url == url and r.method == "POST") as save:
                                form.locator(".primary").click()
                            assert "tracking_workspace" not in save.value.post_data_json
                            expect(form).not_to_be_visible()
                            assert read()["tracking_workspace"] == "ws_notes" and read()["use_feedback"]
                        else:
                            expect(articles).to_have_count(1)
                            expect(articles.first).to_contain_text("湿地遥感笔记")
                        settings.click()
                        expect(options).to_have_value("ws_notes")
                        if not detached:
                            expect(feedback).not_to_be_checked()
                        options.select_option("")
                        feedback.check()
                        form.locator(".primary").click()
                        expect(form).not_to_be_visible()
                        assert read()["tracking_workspace"] is None and read()["use_feedback"]
                        tab("updates").click()
                        expect(articles).to_have_count(0)
                        expect(page.locator(".discover-notice button")).to_contain_text(t("选择目录", "Choose folder"))
                        continue
                    expect(articles).to_have_count(1)
                    tab("updates").press("Enter")
                    page.locator(".discover-notice button").click()
                    expect(options.locator("option")).to_have_count(2)
                    options.select_option("ws_notes")
                    feedback.uncheck()
                    page.keyboard.press("Escape")
                    expect(form).to_be_visible()
                    form.locator(".discover-cancel").click()
                    assert read()["tracking_workspace"] is None and read()["use_feedback"]
                    settings.click()
                    expect(feedback).to_be_checked()
                    options.select_option("ws_notes")
                    feedback.uncheck()
                    page.route(url, lambda route: route.fulfill(status=500, json={"error": "fixture"}), times=1)
                    form.locator(".primary").click()
                    expect(form.locator("[role=alert]")).to_be_visible()
                    expect(options).to_have_value("ws_notes")
                    assert read()["tracking_workspace"] is None

                    def interests_unavailable(route):
                        saved = route.fetch()
                        assert saved.ok
                        route.fulfill(response=saved, json=dict(saved.json(), interests_unavailable=True))

                    page.route(url, interests_unavailable, times=1)
                    form.locator(".primary").click()
                    expect(form).not_to_be_visible()
                    assert read()["tracking_workspace"] == "ws_notes" and not read()["use_feedback"]
                    fallback = page.locator(".discover-interests")
                    expect(fallback).to_be_visible()
                    with page.expect_request(lambda r: r.url == url) as retry_read:
                        fallback.locator("button").click()
                    assert retry_read.value.method == "GET"
                    expect(fallback).not_to_be_visible()
                    expect(articles).to_have_count(2)
                    tab("updates").click()
                    expect(articles).to_have_count(1)
                    expect(articles.first).to_contain_text("湿地遥感笔记")
                    articles.first.locator(".note-action").click()
                    note = page.locator("dialog.discovery-note textarea")
                    expect(note).to_be_visible()
                    assert "湿地遥感笔记" not in note.input_value()
                    assert "private/" not in note.input_value()
                    page.keyboard.press("Escape")
                    page.locator(".discover-notice button").last.click()
                    expect(articles).to_have_count(1)
                    tab("explore").click()
                    expect(articles).to_have_count(2)
                    page.route(url + "?view=mark", lambda route: route.fulfill(status=500, json={"error": "fixture"}), times=1)
                    articles.first.locator("[data-action=save]").press("s")
                    retry = page.locator(".discover [role=alert] button")
                    expect(retry).to_be_visible()
                    expect(articles).to_have_count(2)
                    retry.click()
                    expect(articles).to_have_count(1)
                    articles.first.get_by_role("button", name=t("隐藏", "Hide"), exact=True).click()
                    expect(articles).to_have_count(0)
                    tab("hidden").click()
                    articles.first.get_by_role("button", name=t("恢复", "Restore")).click()
                    expect(articles).to_have_count(0)
                    tab("saved").click()
                    expect(articles).to_have_count(1)
                    articles.first.locator("[data-action=save]").click()
                    expect(articles).to_have_count(0)
                    page.reload()
                    nav.click()
                    expect(articles).to_have_count(2)
                    page.set_viewport_size({"width": 394, "height": 830})
                    tab("updates").click()
                    expect(articles).to_have_count(1)
                    assert page.locator(".discover").evaluate("e=>e.scrollWidth<=e.clientWidth+1")
                    settings.click()
                    expect(options).to_have_value("ws_notes")
                    assert form.evaluate("e=>e.scrollWidth<=e.clientWidth+1")
                    page.keyboard.press("Escape")
                    expect(form).not_to_be_visible()
                finally:
                    assert not page.evaluate("window.violations")
                    assert not errors, errors
                    assert "湿地遥感笔记" not in json.dumps(json.loads(
                        Path(directory, "data/discovery.json").read_text(encoding="utf-8")), ensure_ascii=False)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", default="chromium", choices=["chrome", "msedge", "chromium"])
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=parser.parse_args().channel)
        for language in ("zh", "en"):
            for mode in ("light", "dark"):
                check(browser, language, mode)
                print("PASS", language, mode, "including restart", flush=True)
        browser.close()
