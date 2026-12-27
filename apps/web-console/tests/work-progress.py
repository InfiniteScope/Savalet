"""Check Work budgets, per-file approval, receipts and resumption against the isolated HTTP service."""
import argparse
import json
import runpy
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

isolated_server = runpy.run_path(str(Path(__file__).with_name("interaction-smoke.py")))["isolated_server"]


def settings(page, origin, t, restarted):
    endpoint = origin + "/api/admin/harness-settings"
    def saved():
        return page.request.get(endpoint).json()["orchestration"]["max_agent_steps"]
    def show():
        page.keyboard.press("Control+,")
        page.locator(".v2-modal-tab-label").filter(has_text=t("编排与预算", "Orchestration")).first.click()
    show()
    slider = page.get_by_role("slider", name=t("Agent 执行步数", "Agent steps"))
    save = page.locator(".v2-harness-actions .primary")
    expect(slider).to_have_value("32" if restarted else "1")
    help_button = page.get_by_role("button", name=t("Agent 执行步数说明", "About Agent steps"))
    help_button.press("Enter")
    tip = page.get_by_role("tooltip")
    expect(tip).to_contain_text("80")
    expect(tip).to_contain_text("2–32")
    assert tip.evaluate("e => e.getBoundingClientRect().right <= innerWidth")
    page.keyboard.press("Escape")
    expect(tip).to_have_count(0)
    if not restarted:
        slider.press("End")
        page.keyboard.press("Escape")
        discard = page.locator("dialog.sv-removal")
        expect(discard).to_be_visible()
        page.keyboard.press("Escape")
        expect(slider).to_have_value("32")
        page.keyboard.press("Escape")
        discard.locator("button").last.click()
        assert saved() == 0
        show()
        expect(slider).to_have_value("1")
        slider.press("ArrowRight")
        expect(slider).to_have_value("2")
        slider.press("End")
        page.route(endpoint, lambda r: r.fulfill(status=500, json={"error": "TEST_SAVE_FAILURE"}), times=1)
        save.click()
        expect(page.get_by_text(t("保存失败", "Could not save orchestration"), exact=False).first).to_be_visible()
        expect(slider).to_have_value("32")
        assert saved() == 0
    else:
        assert saved() == 32
        slider.press("Home")
    save.press("Enter")
    expect(save).to_be_disabled()
    expect(page.locator('[data-settings-draft]')).to_have_count(0)
    assert saved() == (0 if restarted else 32)
    page.keyboard.press("Escape")
    expect(slider).not_to_be_visible()


def check(browser, home, lang, theme, restarted):
    errors, calls, writes, tickets = [], [], [], []
    t = lambda zh, en: zh if lang == "zh" else en
    folder = Path(home, "work-fixture")
    offline = Path(home, "check-offline")
    with isolated_server(home) as origin, browser.new_context(
        color_scheme=theme, viewport={"width": 1360, "height": 890}, service_workers="block"
    ) as ctx:
        def intercept(route):
            req = route.request
            if not req.url.startswith(origin + "/"):
                errors.append("Unexpected external request")
                return route.abort()
            path = urlsplit(req.url).path
            if path == "/api/chat/stream":
                calls.append(req.post_data_json)
            if path == "/api/admin/notes/confirm":
                assert req.post_data_json["workspace_id"] == "ws_review" and "partition_id" not in req.post_data_json
                assert req.post_data_json["approval_id"]
                writes.append(req.post_data_json["rel_path"])
                tickets.append(req.post_data_json["approval_id"])
            if path in ("/api/admin/agents/confirm", "/api/admin/agents/cancel"):
                errors.append("Unexpected terminal action")
                return route.abort()
            route.continue_()
        ctx.route("**/*", intercept)
        page = ctx.new_page()
        page.set_default_timeout(5000)
        page.on("pageerror", lambda err: errors.append(str(err)))
        page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" and
                not any(s in msg.text for s in ("500", "503")) else None)
        page.add_init_script(f"""
          localStorage.setItem('savalet.theme', '{theme}');
          localStorage.setItem('savalet.lang', '{lang}');
          localStorage.setItem('savalet.ui_prefs.v1', JSON.stringify({{notify_on_complete:true}}));
          window.violations = [];
          document.addEventListener("securitypolicyviolation", e => violations.push(e.violatedDirective));
          window.alerts = [];
          window.Notification = class {{
            static permission = "granted";
            constructor(title, data) {{ alerts.push(data.body); }}
          }};
        """)
        assert "content-security-policy" in page.goto(origin).headers
        page.wait_for_timeout(850)
        for skip in ("跳过", "Skip", "Skip intro"):
            button = page.get_by_text(skip, exact=True).first
            if button.is_visible():
                button.click()
        composer = page.locator(".v2-composer-input")
        expect(composer).to_be_visible()
        settings(page, origin, t, restarted)
        page.evaluate("document.hasFocus = () => false")
        bar = page.locator(".work-tasks")
        summary = bar.locator("summary")
        resume = bar.get_by_role("button", name=t("断点续做", "Resume"), exact=True)
        dialog = page.locator("dialog.v2-approval")
        confirm = dialog.get_by_role("button", name=t("确认写入", "Write file"))
        def switch(name):
            page.locator(".v2-ws-trigger").click()
            page.get_by_role("option").filter(has_text=name).click()
            expect(page.locator(".v2-ws-trigger")).to_contain_text(name)
        def permissions(label):
            page.locator(".v2-composer-aside [aria-haspopup=listbox]").click()
            page.get_by_role("option").filter(has_text=label).click()
        def tasks():
            return page.request.get(origin + "/api/admin/work-tasks?session_id=" + calls[-1]["session_id"]).json()["tasks"]
        def interrupted(path, button):
            offline.touch()
            try:
                with page.expect_response(origin + path) as reply:
                    button.press("Enter")
                assert reply.value.status == 503
                result = reply.value.json()
                assert result["error"] == "WORK_CHECK_UNAVAILABLE" and result["cause_code"] == "IPC_NETWORK_ERROR"
                assert "private fixture message" not in str(result)
                expect(bar.locator(".work-task-notice")).to_be_visible()
                assert bar.evaluate("e => e.scrollWidth <= e.clientWidth + 1")
                return result
            finally:
                offline.unlink()
        if not restarted:
            switch("Review")
            page.locator(".v2-mode-seg-btn.work").press("Space")
            composer.fill("/delegate public sample")
            composer.press("Enter")
            expect(composer).to_have_value("/delegate public sample")
            expect(page.get_by_text(t("请在 Savalet TUI", "Use /delegate"), exact=False).first).to_be_visible()
            assert not calls
            composer.fill("Please create alpha.md and beta.md with ready, then report the changes.")
            composer.press("Enter")
            expect(dialog).to_contain_text("alpha.md")
            expect(dialog.locator("footer button").first).to_be_focused()
            assert not list(folder.iterdir()) and not writes
            page.keyboard.press("Escape")
            expect(dialog).not_to_be_visible()
            expect(summary).to_contain_text(t("已暂停", "Paused"))
            summary.press("Enter")
            expect(bar).to_contain_text(t("已取消本次提案", "Proposal cancelled"))
            assert tasks()[0]["reason"] == "CANCELLED" and not list(folder.iterdir())
            resume.click()
            expect(dialog).to_contain_text("alpha.md")
            page.route(origin + "/api/admin/notes/confirm", lambda r: r.fulfill(json={"status": "success"}), times=1)
            confirm.click()
            expect(dialog).to_contain_text(t("未收到匹配的回执", "No matching receipt"))
            assert not list(folder.iterdir())
            dialog.get_by_role("button", name=t("重试确认", "Retry")).press("Enter")
            expect(dialog).not_to_be_visible()
            expect(bar).to_contain_text(t("已保留确认过的修改", "Approved changes are saved"))
            assert writes == ["alpha.md"] and (folder / "alpha.md").read_text().strip() == "ready"
            assert not (folder / "beta.md").exists()
            switch("Other")
            expect(resume).to_be_disabled()
            switch("Review")
            expect(resume).to_be_enabled()
            permissions(t("严格只读", "Read only"))
            expect(resume).to_be_disabled()
            permissions(t("逐次确认", "Ask before writing"))
            expect(resume).to_be_enabled()
            page.set_viewport_size({"width": 420, "height": 820})
            composer.fill("Keep this draft")
            paused, previous = tasks()[0], len(calls)
            user_turns = page.locator(".v2-msg-user").count()
            interrupted("/api/chat/stream", resume)
            expect(bar).to_contain_text(t("未开始续做", "Work did not resume"))
            expect(composer).to_have_value("Keep this draft")
            expect(page.locator(".v2-msg-user")).to_have_count(user_turns)
            expect(resume).to_be_enabled()
            assert tasks()[0] == paused and len(calls) == previous + 1
            assert calls[-1]["work_task_revision"] == paused["resume_revision"]
            assert not page.evaluate("alerts")
            resume.press("Enter")
            expect(dialog).to_contain_text("beta.md")
            expect(bar.locator(".work-task-notice")).to_have_count(0)
            old = tasks()[0]["resume_revision"]
            failed = interrupted("/api/admin/notes/confirm", confirm)
            assert failed["approval_receipt"]["status"] == "failed"
            expect(dialog).not_to_be_visible()
            expect(bar).to_contain_text(t("提案已失效", "proposal expired"))
            expect(page.locator(".v2-prose").last).to_contain_text(t("未执行。未能核对断点，原提案已失效", "proposal expired"))
            if lang == "en":
                expect(page.locator(".v2-prose").last).not_to_contain_text("已写入")
            expect(resume).to_be_enabled()
            fresh = tasks()[0]
            assert fresh["stage"] == "paused" and fresh["resume_revision"] != old
            assert not (folder / "beta.md").exists() and writes == ["alpha.md", "beta.md"]
            resume.press("Enter")
            expect(dialog).to_contain_text("beta.md")
            assert calls[-1]["work_task_revision"] == fresh["resume_revision"]
            assert dialog.evaluate("e => e.getBoundingClientRect().right <= innerWidth")
            confirm.click()
            expect(dialog).not_to_be_visible()
            expect(summary).to_contain_text(t("2 个文件", "2 files"))
            expect(summary).to_contain_text(t("已暂停", "Paused"))
            assert writes == ["alpha.md", "beta.md", "beta.md"] and tasks()[0]["reason"] == "CONTINUE"
            assert tickets[1] != tickets[2]
            assert calls[1]["work_task_id"] == calls[2]["work_task_id"] == tasks()[0]["id"]
            assert not page.evaluate("alerts")
        else:
            page.get_by_role("button", name="Please create alpha.md").first.click()
            expect(summary).to_contain_text(t("已暂停", "Paused"))
            session = page.evaluate("sessionStorage.getItem('savalet.active_session_id')")
            assert session
            # Simulate a directory-scoped TUI task inside a multi-root partition.
            def multi_root(route):
                response = route.fetch()
                data = response.json()
                partition = next(row for row in data["partitions"] if row["name"] == "Review")
                partition["roots"].append({**partition["roots"][0], "workspace_id": "ws_sibling"})
                route.fulfill(response=response, json=data)
            page.route(origin + "/api/admin/knowledge", multi_root)
            page.reload()
            summary.press("Enter")
            expect(bar).to_contain_text("/workspace")
            expect(resume).to_be_disabled()
            assert not calls
            page.unroute(origin + "/api/admin/knowledge", multi_root)
            page.route(origin + "/api/admin/work-tasks?session_id=" + session,
                       lambda r: r.fulfill(status=500, json={"error": "TEST_FAILURE"}), times=1)
            page.reload()
            expect(bar.get_by_role("alert")).to_be_visible()
            bar.get_by_role("button", name=t("重试", "Retry")).click()
            expect(summary).to_contain_text(t("已暂停", "Paused"))
            page.set_viewport_size({"width": 420, "height": 820})
            page.evaluate("document.hasFocus = () => false")
            summary.press("Enter")
            expect(resume).to_be_enabled()
            composer.fill("Keep this draft")
            resume.press("Space")
            expect(summary).to_contain_text(t("已完成", "Done"))
            expect(summary).to_contain_text(t("文件已回读", "Files checked"))
            expect(composer).to_have_value("Keep this draft")
            expect(resume).to_have_count(0)
            assert not writes and calls[-1]["work_task_id"] == tasks()[0]["id"]
            assert len(page.evaluate("alerts")) == 1
            rollback = bar.get_by_role("button", name=t("回滚", "Roll back"), exact=True)
            confirm_rollback = bar.get_by_role("button", name=t("确认回滚", "Confirm rollback"))
            rollback.click()
            confirm_rollback.press("Escape")
            expect(summary).to_be_focused()
            rollback.click()
            bar.get_by_role("button", name=t("取消", "Cancel"), exact=True).click()
            assert tasks()[0]["stage"] == "completed"
            before = tasks()[0]
            rollback.click()
            interrupted("/api/admin/work-tasks/rollback", confirm_rollback)
            expect(bar).to_contain_text(t("未开始回滚", "Rollback did not start"))
            expect(confirm_rollback).to_have_count(0)
            assert tasks()[0] == before and (folder / "alpha.md").read_text().strip() == "ready"
            page.route(origin + "/api/admin/work-tasks/rollback",
                       lambda r: r.fulfill(status=503, json={"error": "IPC_TIMEOUT"}), times=1)
            rollback.click()
            confirm_rollback.click()
            expect(bar.get_by_role("alert")).to_contain_text(t("未能完成回滚", "Rollback incomplete"))
            rollback.click()
            confirm_rollback.click()
            expect(summary).to_contain_text(t("已回滚", "Rolled back"))
            assert not (folder / "alpha.md").exists() and len(list(folder.glob("*.savalet-bak.*"))) == 2
            restore = bar.get_by_role("button", name=t("恢复并续做", "Restore and resume"))
            expect(restore).to_be_disabled()
            permissions(t("自动写入", "Automatic writes"))
            rolled_back = tasks()[0]
            interrupted("/api/chat/stream", restore)
            expect(bar).to_contain_text(t("未开始续做", "Work did not resume"))
            expect(restore).to_be_enabled()
            assert tasks()[0] == rolled_back and not (folder / "alpha.md").exists()
            expect(composer).to_have_value("Keep this draft")
            restore.click()
            expect(summary).to_contain_text(t("已完成", "Done"))
            assert calls[-1]["permission_mode"] == "auto_write" and not writes
            assert len(page.evaluate("alerts")) == 2
            permissions(t("逐次确认", "Ask before writing"))
            # A saved terminal proposal may be visible in a shared chat. Even a
            # synthetic live copy must not offer file actions or invoke the bridge.
            proposal = {"call_id": "a", "tool_name": "agent.delegate", "approval_id": "external"}
            payload = {"answer": {"text": "External consultation", "warnings": ["APPROVAL_REQUIRED", "WORK_INCOMPLETE"],
                                  "trace": [{**proposal, "status": "pending_approval"}]}, "approvals": [proposal]}
            page.route(origin + "/api/chat/stream", lambda r: r.fulfill(content_type="text/event-stream",
                       body="event: done\ndata: " + json.dumps(payload) + "\n\n"), times=1)
            composer.fill("Show previous request")
            composer.press("Enter")
            warnings = page.locator(".v2-warning-strip").last
            expect(warnings).to_contain_text(t("原终端", "original terminal"))
            expect(warnings).to_contain_text(t("尚有要求未完成", "Some requirements remain open"))
            expect(dialog).not_to_be_visible()
            assert len(page.evaluate("alerts")) == 2 and not writes
            for path in ("/api/chat/stream", "/api/admin/agents/confirm", "/api/admin/agents/cancel"):
                res = page.request.post(origin + path, headers={"Origin": origin}, data={
                    "agent_bridge": True, "interaction_mode": "work", "permission_mode": "read_only", "message": "Public test",
                    "session_id": session, "approval_id": "external",
                })
                assert res.status == 403, (path, res.status)
        partition = tasks()[0]["partition_id"]
        assert all("workspace_id" not in call and call["partition_id"] == partition
                   and "agent_bridge" not in call for call in calls)
        assert bar.evaluate("e => e.scrollWidth <= e.clientWidth + 1")
        assert all((folder / name).read_text().strip() == "ready" for name in ["alpha.md", "beta.md"])
        assert not page.evaluate("violations") and not errors, errors
        print("PASS", lang, theme, "restart" if restarted else "approval", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", default="chromium", choices=["chrome", "msedge", "chromium"])
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=parser.parse_args().channel)
        for language in ("zh", "en"):
            for mode in ("light", "dark"):
                with tempfile.TemporaryDirectory(prefix="savalet-ui-") as directory:
                    for name in ("work-fixture", "other"):
                        Path(directory, name).mkdir()
                    for restart in (False, True):
                        check(browser, directory, language, mode, restart)
        browser.close()
