"""Exercise the built Atlas UI and real HTTP service with synthetic catalog and excerpts."""
import argparse
import json
import runpy
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

smoke = runpy.run_path(str(Path(__file__).with_name("interaction-smoke.py")))


def seed(home, public, large):
    files, evidence, spaces = [], [], []
    for workspace, name, visibility in [("ws_notes", "个人笔记", "owner-private"), ("ws_blog_public", "博客", "blog-public")]:
        folder = home / workspace
        folder.mkdir()
        spaces.append(dict(id=workspace, name=name, path=str(folder), visibility=visibility, allow_owner_write=False))
    for i in range(61):
        guest = i == 60
        workspace = spaces[int(guest)]
        scope, source = workspace["visibility"], workspace["id"]
        area, topic = [("摄影笔记", "街头观察"), ("城市建筑", "旧城走访"), ("阅读记录", "散文"),
                       ("旅行计划", "行程"), ("博客", "随笔")][sum(i >= n for n in [44, 52, 58, 60])]
        name = (["雨后路口的倒影", "黄昏的光线与色温", "橱窗里的行人", "老街的明暗层次"][i]
                if i < 4 else f"{topic}手记 {i+1:02}")
        ext = "md" if i < 44 or guest else "pdf" if i < 52 else "txt" if i < 58 else "docx"
        rel = f"{area}/{topic}/{name}.{ext}"
        stamp = datetime.now(timezone.utc).isoformat() if i == 0 else f"2025-0{i % 5 + 1}-14T09:00:00Z"
        doc = f"d_{i}"
        files.append(dict(doc_id=doc, file_id=f"f_{i}", workspace_id=source, rel_path=rel,
                          mime="text/markdown" if ext == "md" else "application/octet-stream",
                          size_bytes=471, content_hash=f"h_{i}", processing_depth="deep-index", visibility=scope,
                          index_state="indexed", source_updated_at=stamp, indexed_at=stamp, error_message=None))
        evidence.append(dict(doc_id=doc, evidence_id=f"ev_{i}", source_type="article" if guest else "note",
                             source_id=source, title=name, visibility=scope, content_version=f"h_{i}",
                             locator=dict(workspace_id=source, path=rel, start_line=1, end_line=4),
                             text=f"# {name}\n{topic} · {'公开正文' if guest else '笔记正文'}\n## 观察方法\n记录构图与光线的变化。"))
        if i == 1:
            evidence[-1]["text"] += "\n补充记录" * 145 + "\n## 色温对比\n长文末段"
            evidence[-1]["locator"]["end_line"] = 151
    if large:
        # Fill the first page budget with a different workspace. Only the
        # catalog metadata is needed for these entries.
        files[:0] = [dict(files[-1], doc_id=f"archive_{i}", file_id=f"archive_file_{i}",
                          rel_path=f"Archive/{i}.md", content_hash=f"archive_hash_{i}") for i in range(4000)]
    fixture = {"public": public, "workspaces": spaces, "ipc": {"files": files, "evidences": evidence}}
    (home / "atlas-fixture.json").write_text(json.dumps(fixture), encoding="utf-8")


def check(browser, lang, theme, public, screenshots):
    title = f"{lang}-{theme}-{'public' if public else 'owner'}"
    errors, requests, long_reads = [], [], []
    t = lambda zh, en: zh if lang == "zh" else en
    with tempfile.TemporaryDirectory(prefix="savalet-ui-", dir=smoke["TEST_ROOT"]) as home:
        large = lang == "en" and not public
        seed(Path(home), public, large)
        with smoke["isolated_server"](home) as origin, browser.new_context(
            color_scheme=theme, viewport={"width": 1440, "height": 875}, service_workers="block"
        ) as ctx:
            def intercept(route):
                url = route.request.url
                if not url.startswith(origin + "/"):
                    errors.append("External request")
                    return route.abort()
                path = urlsplit(url).path
                if path.endswith("/outline"):
                    if public or "use_llm=0" not in url:
                        errors.append("Unexpected outline request")
                    first = "outline" not in requests
                    requests.append("outline")
                    if first:
                        return route.fulfill(status=500, json={"error": "OUTLINE_FAILED"})
                elif path in ("/api/admin/atlas", "/api/admin/document", "/api/atlas", "/api/atlas/document"):
                    first = path not in requests
                    requests.append(path)
                    if first and not public:
                        return route.fulfill(status=500, json={"error": "TEST_FAILURE"})
                    if path == "/api/admin/document":
                        params = parse_qs(urlsplit(url).query)
                        if params.get("doc_id") == ["d_1"]:
                            start = int(params["start_line"][0])
                            long_reads.append(start)
                            if start > 1 and long_reads.count(start) == 1:
                                return route.fulfill(status=500, json={"error": "TEST_SLICE_FAILURE"})
                route.continue_()
            ctx.route("**/*", intercept)
            page = ctx.new_page()
            page.set_default_timeout(6000)
            page.on("pageerror", lambda err: errors.append(str(err)))
            page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" and "500" not in msg.text else None)
            page.add_init_script(f"localStorage.setItem('savalet.theme','{theme}');localStorage.setItem('savalet.lang','{lang}');"
                                 "window.violations=[];document.addEventListener('securitypolicyviolation',e=>violations.push(e.violatedDirective));")
            def shot(label):
                if screenshots:
                    page.screenshot(path=smoke["TEST_ROOT"] / f"atlas-{title}-{label}.png", animations="disabled")
            try:
                assert "content-security-policy" in page.goto(origin + ("/atlas" if public else "")).headers
                if not public:
                    page.locator(".gs-dialog .gs-skip").click()
                    page.locator('.v2-nav-row[title="' + t("图谱", "Atlas") + '"]').click()
                    page.locator(".atlas-inline-strip.error button").click()
                stage = page.locator(".atlas-subview")
                views = stage.locator(".atlas-layout-choices button")
                canvas = stage.locator("canvas")
                expect(canvas).to_be_visible()
                if large:
                    expect(stage.locator(".atlas-inline-strip.info")).to_contain_text("4000 of 4061")
                    shot("coverage")
                stage.locator(".atlas-mode-pills button").nth(1).click()
                expect(stage.locator(".atlas-mode-pills button").nth(1)).to_have_attribute("aria-selected", "true")
                if not public:
                    part = stage.locator(".atlas-header-left select")
                    expect(part.locator("option")).to_have_count(3)
                    part.select_option(value=part.locator('option').filter(has_text="(60)").get_attribute("value"))
                views.nth(1).press("Enter")
                status = stage.locator(".atlas-explorer-caption [role=status]")
                expect(status).to_contain_text(t("1 / 1", "1 of 1") if public else t("60 / 60", "60 of 60"))
                expect(stage.locator(".atlas-inline-strip.info")).to_have_count(0)
                expect(canvas).to_have_count(0)
                rows = stage.locator(".atlas-tree-document")
                drawer = stage.locator(".atlas-focus-card")
                tools = stage.locator(".atlas-explorer-tools")
                branches = stage.locator(".atlas-branches > li > .atlas-branch-head .atlas-branch-toggle")
                count = len(requests)
                if public:
                    expect(stage.locator(".atlas-mode-pills button")).to_have_count(2)
                    expect(stage.locator(".atlas-menu-trigger")).to_be_hidden()
                    views.last.click()
                    branches.first.click()
                    expect(rows).to_have_count(1)
                    rows.first.click()
                    expect(drawer).to_contain_text("公开正文")
                    expect(drawer.locator(".atlas-chapters")).to_have_count(0)
                    expect(stage).not_to_contain_text("摄影笔记")
                    assert "/api/atlas/document" in requests and not any("/admin/" in path for path in requests)
                else:
                    expect(branches).to_have_count(4)
                    branches.first.press("Enter")
                    stage.locator(".atlas-tree-children .atlas-branch-toggle").first.click()
                    expect(rows).to_have_count(40)
                    shot("tree")
                    stage.locator(".atlas-tree-more").click()
                    expect(rows).to_have_count(44)
                    rows.first.press("Enter")
                    drawer.get_by_role("button", name=t("重试", "Retry")).click()
                    expect(drawer).to_contain_text("笔记正文")
                    chapters = drawer.locator(".atlas-chapters")
                    assert "outline" not in requests
                    chapters.locator("button").first.click()
                    expect(chapters.locator("[role=alert]")).to_be_visible()
                    expect(drawer).to_contain_text("笔记正文")
                    chapters.locator("[role=alert] button").click()
                    chapters.locator(".v2-outline-node-btn").filter(has_text="观察方法").press("Enter")
                    expect(drawer.locator(".slice-line").nth(2)).to_be_focused()
                    shot("reader")
                    drawer.get_by_role("button", name=t("钉选文档", "Pin document")).click()
                    expect(drawer.get_by_role("button", name=t("已钉选", "Pinned"))).to_be_visible()
                    page.keyboard.press("Escape")
                    expect(drawer).to_have_count(0)
                    expect(rows.first).to_be_focused()
                    tools.locator("select").select_option("pinned")
                    expect(status).to_contain_text(t("1 / 60", "1 of 60"))
                    expect(rows).to_have_count(1)
                    views.last.click()
                    expect(branches.first).to_contain_text("100%")
                    tools.locator("select").last.select_option("recent")
                    expect(status).to_contain_text(t("1 / 60", "1 of 60"))
                    search = tools.locator("input")
                    search.fill("no-such-note")
                    stage.locator(".atlas-explorer-empty button").press("Enter")
                    expect(search).to_have_value("")
                    group = tools.locator("select").first
                    group.select_option("format")
                    expect(branches.first).to_contain_text("73.3%")
                    expect(branches).to_have_count(4)
                    if screenshots:
                        expect(page.locator(".v2-toast")).to_be_hidden()
                    shot("distribution")
                    search.fill("摄影笔记/")
                    expect(status).to_contain_text(t("44 / 60", "44 of 60"))
                    expect(branches.first).to_contain_text("100%")
                    search.fill("")
                    group.select_option("month")
                    expect(branches).to_have_count(6)
                    assert requests[count:] == ["/api/admin/document"] * 2 + ["outline"] * 2, requests
                    search.fill("黄昏")
                    branches.first.click()
                    rows.first.click()
                    expect(drawer.locator(".slice-line")).to_have_count(140)
                    chapters.locator("button").first.click()
                    chapters.locator(".v2-outline-node-btn").filter(has_text="色温对比").click()
                    drawer.get_by_role("button", name=t("重试", "Retry")).click()
                    expect(drawer.locator(".slice-line")).to_have_count(2)
                    expect(drawer).to_contain_text("长文末段")
                    chapters.locator("button").first.click()
                    chapters.locator(".v2-outline-node-btn").first.click()
                    drawer.locator(".atlas-load-more").click()
                    expect(drawer.locator(".atlas-load-more")).to_have_text(t("重试", "Retry"))
                    expect(drawer.locator(".slice-line")).to_have_count(140)
                    drawer.locator(".atlas-load-more").click()
                    expect(drawer.locator(".slice-line")).to_have_count(151)
                    assert long_reads == [1, 150, 150, 1, 141, 141], long_reads
                    page.keyboard.press("Escape")
                    search.fill("")
                    page.set_viewport_size({"width": 420, "height": 765})
                    page.wait_for_timeout(400)
                    for selector in (".atlas-header", ".atlas-explorer-tools", ".atlas-branches"):
                        assert stage.locator(selector).evaluate("e=>e.scrollWidth <= e.clientWidth+1"), selector
                    shot("narrow")
                    stage.locator(".atlas-menu-trigger").click()
                    options = stage.locator(".atlas-options-popover")
                    expect(options).to_be_visible()
                    rect = options.bounding_box()
                    assert 0 <= rect["x"] and rect["x"] + rect["width"] <= 420 and rect["y"] + rect["height"] <= 765, rect
                    page.keyboard.press("Escape")
                    expect(options).to_be_hidden()
                    branches.last.click()
                    rows.first.click()
                    expect(drawer).to_contain_text("笔记正文")
                    expect(stage.locator(".atlas-explorer")).to_be_hidden()
                    drawer.locator(".atlas-focus-head button").last.click()
                    expect(rows.first).to_be_visible()
                    page.set_viewport_size({"width": 1440, "height": 875})
                    group.select_option("domain")
                    stage.locator(".atlas-node-detail").first.click()
                    drawer.get_by_role("button", name=t("在星图中聚焦", "Focus on map")).click()
                    expect(canvas).to_be_visible()
                    expect(stage.locator(".atlas-breadcrumb")).to_be_visible()
                    page.wait_for_function("""() => {const c=document.querySelector('canvas.atlas-canvas');
                        return c && c.width && c.getContext('2d').getImageData(0,0,c.width,c.height).data.some(v=>v>0)}""")
                    views.last.click()
                    expect(stage.locator(".atlas-explorer")).to_be_visible()
                    stage.locator(".atlas-header-actions > button").last.click()
                    page.locator('.v2-nav-row[title="' + t("图谱", "Atlas") + '"]').click()
                    expect(views.first).to_have_attribute("aria-pressed", "true")
                    expect(canvas).to_be_visible()
                assert not errors and not page.evaluate("window.violations"), (errors, page.evaluate("window.violations"))
                print("PASS", title)
            except Exception:
                shot("error")
                print(title, errors, requests)
                raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--channel")
    parser.add_argument("--screenshots", action="store_true")
    args = parser.parse_args()
    with sync_playwright() as pw, pw.chromium.launch(channel=args.channel) as browser:
        for settings in (("zh", "light", False), ("en", "dark", False), ("zh", "dark", True)):
            check(browser, *settings, args.screenshots)
