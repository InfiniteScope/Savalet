"""Two owner windows, real HTTP deletion lock, synthetic Work replies and delayed responses."""
import argparse
import runpy
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

isolated_server = runpy.run_path(str(Path(__file__).with_name("interaction-smoke.py")))["isolated_server"]


def check(browser, lang, theme, width):
    def t(zh, en):
        return en if lang == "en" else zh

    with tempfile.TemporaryDirectory(prefix="savalet-ui-") as home:
        Path(home, "other").mkdir()
        folder = Path(home, "work-fixture")
        folder.mkdir()
        for name in ("alpha.md", "beta.md"):
            (folder / name).write_text("ready", encoding="utf8")
        hold = Path(home, "hold-reply")
        with isolated_server(home) as origin, browser.new_context(
            service_workers="block", color_scheme=theme, viewport={"width": width, "height": 820}
        ) as ctx:
            errors = []
            ctx.route("**/*", lambda r: r.continue_() if r.request.url.startswith(origin + "/") else r.abort())
            ctx.add_init_script(f"""
                localStorage.setItem("savalet.theme", "{theme}");
                localStorage.setItem("savalet.lang", "{lang}");
                localStorage.setItem("savalet.font", "xl");
            """)

            def window():
                p = ctx.new_page()
                p.on("pageerror", lambda error: errors.append(str(error)))
                p.set_default_timeout(6000)
                p.goto(origin)
                p.wait_for_timeout(850)
                for label in ("跳过", "Skip", "Skip intro"):
                    skip = p.get_by_text(label, exact=True).first
                    if skip.is_visible():
                        skip.click()
                expect(p.locator(".v2-composer-input")).to_be_visible()
                return p

            def sidebar(p):
                button = p.locator('button[aria-controls="sv-left-rail"]')
                if button.get_attribute("aria-expanded") == "false":
                    button.click()

            def choose(p, action):
                sidebar(p)
                row = p.locator(".v2-session-row").filter(has_text="Alpine")
                row.hover()
                row.locator(".sv-history-more").press("Enter")
                p.get_by_role("menuitem", name=action, exact=True).press("Enter")

            writer = window()
            writer.locator(".v2-ws-trigger").click()
            writer.get_by_role("option").filter(has_text="Review").click()
            writer.locator(".v2-mode-seg-btn.work").press("Space")
            prompt = writer.locator(".v2-composer-input")
            prompt.fill("Review the Alpine notes")
            prompt.press("Enter")
            answer = "Both files contain ready."
            expect(writer.get_by_text(answer, exact=False).first).to_be_visible()
            sid = writer.evaluate("sessionStorage.getItem('savalet.active_session_id')")
            endpoint = origin + "/api/admin/sessions/" + sid
            page = window()
            sidebar(page)
            row = page.locator(".v2-session-item-btn").filter(has_text="Alpine")
            row.click()
            expect(page.get_by_text(answer, exact=False).first).to_be_visible()
            composer = page.locator(".v2-composer-input")
            composer.fill("Local draft")
            sidebar(page)
            page.locator(".v2-search-input").fill("Alpine")
            choose(page, t("删除", "Delete"))
            page.keyboard.press("Escape")
            confirm = page.locator("dialog.sv-removal button").last
            expect(confirm).not_to_be_visible()

            # One window is generating a real turn. The other must not delete or replay it.
            hold.touch()
            try:
                prompt.fill("Please check again")
                with writer.expect_response(origin + "/api/chat/stream"):
                    prompt.press("Enter")
                choose(page, t("删除", "Delete"))
                with page.expect_response(lambda r: r.request.method == "DELETE" and r.url == endpoint) as result:
                    confirm.press("Enter")
                assert result.value.status == 409
                expect(page.locator(".v2-toast")).to_contain_text(t("处理删除请求", "review the chat"))
                expect(composer).to_have_value("Local draft")
                expect(composer).to_be_editable()
            finally:
                hold.unlink(missing_ok=True)
            expect(writer.get_by_text(answer, exact=False)).to_have_count(2)
            row.locator(".sv-history-recheck").click()
            expect(page.get_by_text(answer, exact=False)).to_have_count(2)
            expect(composer).to_have_value("Local draft")
            expect(page.locator(".sv-history-recheck")).to_have_count(0)

            # The other window archives the chat. Storage deletion must detach the local draft.
            choose(writer, t("归档", "Archive"))
            expect(writer.locator(".v2-toast")).to_contain_text(t("已归档", "Archived"))
            sidebar(page)
            page.locator(".v2-search-input").clear()
            page.locator(".sv-history-archive").click()
            archived = page.locator(".v2-st-archive-row").filter(has_text="Alpine")
            page.route(endpoint, lambda r: r.fulfill(status=409, json={"error": "WORK_TASK_BUSY"}), times=1)
            for attempt in range(2):
                archived.locator(".v2-icon-btn.danger").press("Enter")
                archived.locator(".v2-btn-pill.danger").press("Enter")
                if not attempt:
                    expect(archived.get_by_role("alert")).to_contain_text(t("处理删除请求", "review the chat"))
                    archived.get_by_role("button", name=t("刷新列表", "Refresh list")).press("Enter")
                    expect(archived.get_by_role("alert")).to_have_count(0)
            expect(archived).to_have_count(0)
            page.keyboard.press("Escape")
            expect(page.get_by_text(answer, exact=False)).to_have_count(0)
            expect(composer).to_have_value("Local draft")
            assert page.evaluate("sessionStorage.getItem('savalet.active_session_id')") != sid
            assert page.request.get(endpoint).status == 404

            # After confirmation in an empty chat, an edit and Ctrl+N can beat the DELETE response.
            if width < 800:
                writer.keyboard.press("Escape")
            writer.locator(".v2-mode-seg-btn.work").press("Space")
            prompt.fill("Review more Alpine notes")
            prompt.press("Enter")
            expect(writer.get_by_text(answer, exact=False).first).to_be_visible()
            page.reload()
            sidebar(page)
            row.click()
            expect(page.get_by_text(answer, exact=False).first).to_be_visible()
            sid = page.evaluate("sessionStorage.getItem('savalet.active_session_id')")
            endpoint = origin + "/api/admin/sessions/" + sid
            held = []
            page.route(endpoint, lambda r: held.append(r), times=1)
            choose(page, t("删除", "Delete"))
            with page.expect_request(endpoint):
                confirm.press("Enter")
            if width < 800:
                page.keyboard.press("Escape")
            composer.fill("An independent draft")
            page.keyboard.press("Control+n")
            expect(composer).to_have_value("")
            composer.fill("Keep this too")
            with page.expect_response(endpoint):
                held[0].continue_()
            expect(page.locator(".v2-toast")).to_contain_text(t("对话已删除", "Conversation deleted"))
            expect(composer).to_have_value("Keep this too")
            sidebar(page)
            draft = page.locator(".v2-session-item-btn[data-unsent]").filter(has_text="An independent draft")
            expect(draft).to_be_visible()
            assert draft.get_attribute("data-session") != sid
            draft.click()
            expect(composer).to_have_value("An independent draft")
            assert not page.request.get(origin + "/api/admin/sessions?include_archived=1").json()["sessions"]
            assert not errors, errors
            print("PASS", lang, theme, width, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", default="chromium", choices=["chrome", "msedge", "chromium"])
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=parser.parse_args().channel)
        check(browser, "en", "light", 1280)
        check(browser, "zh", "dark", 390)
        browser.close()
