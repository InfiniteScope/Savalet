"""Run after a WebUI build. Isolated note drafts, learning reads and embedding help."""
import argparse
import os
from pathlib import Path
import runpy
import tempfile
import time
from types import SimpleNamespace

from playwright.sync_api import expect, sync_playwright

host = runpy.run_path(str(Path(__file__).with_name("background-progress.py")))
fixture, ROOT = host["fixture"], host["ROOT"]


def exercise(browser, en, screenshots):
    lang, theme, size = ("en", "dark", "xl") if en else ("zh", "light", "md")
    data = SimpleNamespace(plugin="on", extract="empty", writes=[], files=[], reads=[], held=[], hold=False,
                           running=True, recent=False, denied=False, saves=0, fail_write=403, folder="inbox")
    errors = []

    def save(page, name):
        if screenshots:
            page.wait_for_timeout(180)
            page.screenshot(path=ROOT / f"{lang}-{theme}-{size}-{name}.png")

    with fixture() as origin, browser.new_context(
        viewport={"width": 1170, "height": 820}, color_scheme=theme, service_workers="block"
    ) as ctx:
        def route(r):
            req = r.request
            if not req.url.startswith(origin + "/"):
                errors.append("Unexpected external request")
                return r.abort()
            path = req.url[len(origin):]
            if path == "/api/admin/agent-learning":
                if req.method == "POST":
                    assert req.post_data_json["action"] == "set_recent_default"
                    data.saves += 1
                    data.recent = req.post_data_json["recent"]
                else:
                    data.reads.append(time.monotonic())
                    if data.denied:
                        return r.fulfill(status=403, json={"error": "LOCAL_ONLY"})
                status = dict(available=True, running=data.running, recent_default=data.recent,
                              clients=[dict(client="codex", enabled=True, mode="local", directories=["synthetic-history"])])
                if req.method == "GET" and data.hold:
                    data.held.append((r, status))
                    return
                return r.fulfill(json=status)
            if path == "/api/admin/desktop/shell":
                return r.fulfill(json=dict(companion_enabled=True, companion_visible=True, expanded=True,
                                           hotkey="space", hotkey_active=True, mac=False, dark=en, english=en,
                                           font_scale=size, tray_available=True, close_mode="ask", asking=False))
            if path == "/api/admin/plugins" and req.frame.page == mini:
                if data.plugin == "offline":
                    return r.fulfill(status=503, json={"error": "OFFLINE"})
                return r.fulfill(json={"plugins": [{"id": "local-notes", "enabled": data.plugin == "on"}]})
            if path == "/api/admin/workspaces?include_paths=1" and req.frame.page == mini:
                return r.fulfill(json={"workspaces": [dict(id=data.folder, name=data.folder, allow_owner_write=True,
                                                           visibility="owner-private")]})
            if path == "/api/admin/desktop/capture":
                assert data.plugin == "on"
                name = req.post_data_json["file_name"]
                data.files.append(name)
                if data.extract == "failed":
                    return r.fulfill(status=415, json={"error": "ATTACHMENT_EMPTY_TEXT"})
                return r.fulfill(json=dict(file_name=name, text="" if data.extract == "empty" else "sample", warnings=[]))
            if path == "/api/admin/notes/confirm":
                assert data.plugin == "on"
                data.writes.append(req.post_data_json)
                if data.fail_write == 503:
                    return r.fulfill(status=503, json={"error": "OFFLINE"})
                if data.fail_write == 403:
                    data.plugin = "off"
                    return r.fulfill(status=403, json={"error": "NOTES_DISABLED"})
                return r.fulfill(json={"rel_path": "example.md"})
            if path == "/api/admin/scan":
                return r.fulfill(json={"results": [{"workspace_id": data.folder, "scanned_files": 1}]})
            if path in ("/api/chat/stream", "/api/admin/attachments"):
                errors.append("Unexpected send")
                return r.abort()
            return r.continue_()

        ctx.route("**/*", route)
        ctx.add_init_script("""
        localStorage.setItem("savalet.lang", "%s");
        localStorage.setItem("savalet.theme", "%s");
        localStorage.setItem("savalet.font", "%s");
        window.violations = [];
        document.addEventListener("securitypolicyviolation", e => violations.push(e.violatedDirective));
        """ % (lang, theme, size))
        mini = ctx.new_page()
        mini.set_viewport_size(dict(width=408, height=484))
        mini.add_init_script("""
        window.__SAVALET_WEBVIEW__ = window.__SAVALET_COMPANION__ = true;
        Object.defineProperty(navigator, 'clipboard', { value: { async writeText(value) {
            if (window.rejectCopy) throw new Error('denied');
            window.copied = value;
        } } });
        """)
        page = ctx.new_page()
        for p in (mini, page):
            p.on("pageerror", lambda err: errors.append(str(err)))
            p.on("console", lambda m: errors.append(m.text) if m.type == "error" and
                 "Failed to load resource" not in m.text else None)
            p.set_default_timeout(5500)

        def drop(target, filename):
            transfer = mini.evaluate_handle("""name => {
              const dt = new DataTransfer();
              dt.items.add(new File(['synthetic'], name, {type: 'text/plain'}));
              return dt;
            }""", filename)
            target.dispatch_event("drop", {"dataTransfer": transfer})

        mini.goto(origin)
        expect(mini.locator(".sv-task-toggle")).to_be_visible()
        mini.keyboard.press("Control+2")
        body = mini.locator(".sv-note")
        title = body.locator("input")
        editor = body.locator("textarea")
        submit = body.locator(".sv-mini-primary")
        refresh = body.locator(".sv-note-target .sv-mini-tool")
        blocked = body.locator(".sv-note-blocked")
        copy = blocked.locator("button").first
        skip = body.locator(".sv-note-tail .sv-mini-soft")
        expect(body.locator("select")).to_have_value("inbox")
        editor.fill("Local draft")
        mini.locator(".sv-task-toggle").click()
        data.plugin = "offline"
        drop(mini.locator(".sv-task-popover"), "example.txt")
        expect(blocked).to_be_visible()
        expect(editor).to_have_value("Local draft")
        expect(editor).not_to_be_editable()
        expect(submit).to_be_disabled()
        editor.press("Control+Enter")
        copy.click()
        assert mini.evaluate("window.copied") == "Local draft"
        mini.evaluate("window.rejectCopy = true")
        copy.click()
        expect(body).to_contain_text("Ctrl + C")
        assert editor.evaluate("e => e.value.slice(e.selectionStart,e.selectionEnd)") == "Local draft"
        assert not data.writes and not data.files
        save(mini, "retained")
        data.plugin = "off"
        refresh.click()
        expect(blocked).to_contain_text("Plugins" if en else "打开插件")
        expect(editor).to_have_value("Local draft")
        expect(submit).to_be_disabled()
        editor.press("Control+Enter")
        skip.click()
        expect(body.locator(".sv-mini-discard")).to_be_visible()
        mini.keyboard.press("Escape")
        expect(editor).to_have_value("Local draft")
        save(mini, "disabled")
        assert not data.writes and not data.files
        assert editor.bounding_box()["height"] > 60
        assert not body.evaluate("e => e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1")
        data.plugin = "on"
        data.folder = "replacement"
        refresh.click()
        expect(editor).to_be_editable()
        expect(submit).to_be_disabled()
        data.folder = "inbox"
        refresh.click()
        expect(submit).to_be_enabled()
        title.fill("Unfinished")
        editor.fill("")
        expect(submit).to_be_disabled()
        assert not data.files
        title.fill("")
        expect(title).to_have_value("example")
        assert data.files == ["example.txt"]
        expect(editor).to_have_value("")
        expect(submit).to_be_disabled()
        drop(body, "next.txt")
        editor.fill("Local edit")
        editor.fill("")
        expect(title).to_have_value("example")
        assert data.files == ["example.txt"]
        editor.fill("Local edit")
        submit.click()
        expect(blocked).to_be_visible()
        expect(editor).to_have_value("Local edit")
        expect(submit).to_be_disabled()
        editor.press("Control+Enter")
        assert len(data.writes) == 1
        data.plugin = "on"
        data.fail_write = None
        data.extract = "failed"
        refresh.click()
        expect(submit).to_be_enabled()
        submit.click()
        expect(body.locator(".sv-mini-empty")).to_contain_text("next.txt")
        assert len(data.writes) == 2
        assert data.writes[-1]["content"] == "Local edit" and data.writes[-1]["workspace_id"] == "inbox"
        assert data.files == ["example.txt", "next.txt"]
        data.extract = "success"
        body.locator(".sv-mini-empty button").click()
        expect(editor).to_have_value("sample")
        editor.fill("Keep this")
        skip.click()
        body.locator(".sv-mini-discard").click()
        expect(editor).to_have_value("")
        expect(title).to_have_value("")
        data.fail_write = 503
        editor.fill("Waiting for confirmation")
        submit.click()
        expect(body.locator(".sv-mini-error")).to_contain_text("Save not confirmed" if en else "无法确认保存结果")
        expect(editor).not_to_be_editable()
        expect(submit).to_be_disabled()
        editor.press("Control+Enter")
        assert len(data.writes) == 3
        refresh.click()
        expect(editor).to_be_editable()
        expect(editor).to_have_value("Waiting for confirmation")
        expect(submit).to_be_enabled()
        assert len(data.writes) == 3
        assert not mini.evaluate("violations") and not errors, errors

        page.goto(origin)
        page.wait_for_timeout(680)
        for label in ("Skip", "Skip intro", "跳过"):
            btn = page.get_by_text(label, exact=True).first
            if btn.is_visible():
                btn.click()
        page.keyboard.press("Control+,")
        def settings_tab(label):
            page.locator(".v2-modal-tab").filter(has_text=label).first.click()
        settings_tab("Models & RAG" if en else "模型与 RAG")
        page.locator(".v2-mc-subtab").nth(1).click()
        help_button = page.locator(".mc-index .setting-help")
        help_button.focus()
        help_button.press("Enter")
        tip = page.locator(".setting-help-text")
        expect(tip).to_be_visible()
        for part in (["without an API key", "redacted", "authorized tools", "No chat history", "names and keywords"]
                     if en else ["无需密钥", "脱敏", "已授权工具", "不接收历史对话", "名称和关键词"]):
            expect(tip).to_contain_text(part)
        save(page, "tool-help")
        page.keyboard.press("Escape")
        expect(tip).to_be_hidden()
        settings_tab("Interop" if en else "跨端接入")
        panel = page.locator(".agent-learning")
        summary = panel.locator("summary").first
        box = panel.locator(".agent-learning-history input")
        expect(summary).to_contain_text("1")
        assert len(data.reads) == 1
        summary.click()
        expect(box).to_be_visible()
        page.wait_for_timeout(1860)
        assert len(data.reads) == 3 and data.reads[-1] - data.reads[-2] >= 1.4, data.reads

        def show(visible):
            page.evaluate("""visible => {
                Object.defineProperty(document, "hidden", {value: !visible, configurable:true});
                document.dispatchEvent(new Event("visibilitychange"));
            }""", visible)
        show(False)
        page.wait_for_timeout(1750)
        assert len(data.reads) == 3
        data.hold = True
        show(True)
        page.wait_for_timeout(180)
        assert len(data.held) == 1
        show(False)
        data.hold = False
        data.recent = True
        data.running = False
        show(True)
        expect(box).to_be_checked()
        old, snapshot = data.held.pop()
        old.fulfill(json=snapshot)
        page.wait_for_timeout(260)
        expect(box).to_be_checked()
        if en:
            page.wait_for_timeout(3300)
            assert len(data.reads) == 5
        show(False)
        data.hold = True
        show(True)
        page.wait_for_timeout(200)
        old, snapshot = data.held.pop()
        data.hold = False
        box.click()
        expect(box).not_to_be_checked()
        expect(panel.locator(".agent-learning-history [role=status]")).to_have_text("Saved" if en else "已保存")
        old.fulfill(json=snapshot)
        page.wait_for_timeout(280)
        expect(box).not_to_be_checked()
        assert data.saves == 1
        show(False)
        data.denied = True
        show(True)
        expect(panel.locator(".agent-history-folder")).to_have_count(0)
        expect(box).to_have_count(0)
        data.denied = False
        show(False)
        show(True)
        expect(box).to_be_visible()
        expect(box).not_to_be_checked()
        summary.click()
        n = len(data.reads)
        show(False)
        show(True)
        page.wait_for_timeout(250)
        assert len(data.reads) == n
        assert not page.evaluate("violations") and not errors, errors
        ctx.unroute_all(behavior="wait")
        print("PASS", lang, theme, size, "draft protection, tool help and suspended learning", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--channel", default="msedge")
    parser.add_argument("--screenshots", action="store_true")
    args = parser.parse_args()
    ROOT.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(prefix="recovery-", dir=ROOT) as tmp:
        tempfile.tempdir = tmp
        os.environ.update({key: tmp for key in ("TEMP", "TMP", "TMPDIR")})
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel=args.channel, headless=True)
            try:
                for en in [False, True]:
                    exercise(browser, en, args.screenshots)
            finally:
                browser.close()


if __name__ == "__main__":
    main()
