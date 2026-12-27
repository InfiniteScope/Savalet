"""Run after a WebUI build. Uses synthetic tasks and a local isolated HTTP service."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

from playwright.sync_api import expect, sync_playwright


HOST = Path(__file__).with_name("interaction-host.mjs").resolve()
ROOT = HOST.parents[3] / "artifacts" / "tests" / "ring32"
TASKS = "/api/admin/background-tasks"
PANEL = ".sv-task-popover"
BUTTON = ".sv-task-toggle"


@contextmanager
def fixture(public=False, slow_reply=False):
    with tempfile.TemporaryDirectory(prefix="savalet-ui-") as home:
        if public:
            Path(home, "atlas-fixture.json").write_text('{"public":true}', encoding="utf8")
        else:
            Path(home, "work-fixture").mkdir()
            Path(home, "other").mkdir()
        env = {k: v for k, v in os.environ.items() if k.upper() in {"SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "SYSTEMDRIVE"}}
        env.update({k: home for k in ("USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "PATH", "SAVALET_HOME")})
        if slow_reply:
            env["SAVALET_UI_SLOW_REPLY"] = "1"
        with subprocess.Popen([shutil.which("node"), HOST], cwd=home, env=env, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, text=True) as proc:
            try:
                origin = proc.stdout.readline().strip().rstrip("/")
                assert origin.startswith("http://127.0.0.1:"), origin
                yield origin
            finally:
                try:
                    proc.communicate(timeout=10)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
                    raise


def row(key, kind, state="running", completed=None, total=None, unit="files", **fields):
    if completed is not None:
        fields.update(progress=dict(done=completed, total=total, unit=unit))
    return dict(id=key, kind=kind, state=state, **fields)


def snapshot(tasks, **extra):
    return dict(tasks=tasks, observed_at=datetime.now(timezone.utc).isoformat(), **extra)


def sample():
    return [
        row("a", "embedding", completed=12, total=42, current_progress=dict(done=481, total=722, unit="chunks")),
        row("b", "agent_learning", completed=164, total=270, unit="messages"),
        row("c", "work"),
        row("d", "translation", "queued"),
        row("e", "import", "completed", 2, 2),
        row("f", "indexing", "failed", issue="incomplete_vectors"),
    ]


def check_layout(page):
    offenders = page.locator(PANEL + ", " + PANEL + " *").evaluate_all("""els => els.filter(el =>
       el.clientWidth && el.scrollWidth > el.clientWidth + 2).map(el=>el.className)""")
    assert not offenders, offenders
    box = page.locator(PANEL).bounding_box()
    assert box["x"] >= 0 and box["y"] >= 0 and box["x"] + box["width"] <= page.viewport_size["width"] + 1, box
    assert box["y"] + box["height"] <= page.viewport_size["height"] + 1, box
    for el in page.locator(".v2-topbar button, .sv-mini-row button").all():
        if el.is_visible():
            b = el.bounding_box()
            assert b["x"] >= 0 and b["x"] + b["width"] <= page.viewport_size["width"] + 1, b
    for el in page.locator(".v2-topbar button, .sv-mini-card > header button, .sv-task-popover > header button").all():
        if el.is_visible():
            assert el.evaluate("""e => {
                const b = e.getBoundingClientRect();
                return e.contains(document.elementFromPoint(b.x+b.width/2, b.y+b.height/2));
            }"""), el.get_attribute("title")


def exercise(browser, lang, theme, size, width, desktop, capture=False, live=False, guest=False):
    en = lang == "en"
    tag = f"{lang}-{theme}-{size}-{width}"
    errors, calls, held, native_calls, update_calls = [], [], [], [], []
    fail_expand = False
    mode = "live" if live else "data"
    current = snapshot([])
    shell = dict(companion_enabled=True, companion_visible=True, expanded=False, hotkey="space",
                 hotkey_active=True, mac=False, dark=theme == "dark", font_scale=size, english=en, tray_available=True,
                 close_mode="ask", asking=False, notify_on_complete=False)
    updater = dict(version="0.0.0", mode="manual", phase="idle", can_download=True, next=None, installable=True,
                   issue=None, received=0, total=None)
    with fixture(guest, live) as origin, browser.new_context(
        viewport={"width": width, "height": 790}, color_scheme=theme, service_workers="block",
        reduced_motion="reduce" if en else "no-preference"
    ) as ctx:
        def route(r):
            req = r.request
            if not req.url.startswith(origin + "/"):
                errors.append("unexpected external request")
                return r.abort()
            path = req.url[len(origin):]
            if path == TASKS:
                assert req.method == "GET" and not req.post_data
                calls.append((time.monotonic(), req.frame.page))
                if mode == "live":
                    return r.continue_()
                if mode == "hold":
                    held.append(r)
                    return
                if mode == "invalid":
                    return r.fulfill(json={"tasks": "not an array"})
                if mode in ("403", "404"):
                    return r.fulfill(status=int(mode), json={"error": "PRIVATE_ERROR_TEXT_NEVER_DISPLAY"})
                return r.fulfill(json=current)
            if path == "/health" and desktop:
                response = r.fetch()
                return r.fulfill(response=response, json={**response.json(), "desktop_host": True})
            if path == "/api/admin/desktop/window/state":
                return r.fulfill(json=dict(maximized=False))
            if path.startswith("/api/admin/desktop/update/"):
                update_calls.append(req.frame.page)
                return r.fulfill(json=updater)
            if path == "/api/admin/desktop/downloads":
                return r.fulfill(json=dict(builds={}))
            if path == "/api/admin/desktop/capture":
                return r.fulfill(json=dict(file_name="example.txt", text="Captured file", warnings=[]))
            if path == "/api/admin/desktop/shell":
                cmd = req.post_data_json
                native_calls.append(cmd["action"])
                if cmd["action"] == "expand" and fail_expand:
                    return r.fulfill(status=503, json={"error": "OFFLINE"})
                if cmd["action"] in ("expand", "collapse", "hide"):
                    shell["expanded"] = cmd["action"] == "expand"
                    shell["companion_visible"] = cmd["action"] != "hide"
                return r.fulfill(json=shell)
            return r.continue_()

        ctx.route("**/*", route)

        def open_page(companion=False):
            page = ctx.new_page()
            if companion:
                page.set_viewport_size(dict(width=68, height=44))
            page.set_default_timeout(7000)
            page.on("pageerror", lambda err: errors.append(str(err)))
            page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" and
                    "Failed to load resource" not in msg.text else None)
            page.add_init_script("""
            localStorage.setItem("savalet.lang", "%s");
            localStorage.setItem("savalet.theme", "%s");
            localStorage.setItem("savalet.font", "%s");
            window.__SAVALET_WEBVIEW__ = %s;
            window.__SAVALET_COMPANION__ = %s;
            window.violations = [];
            document.addEventListener("securitypolicyviolation", e => violations.push(e.violatedDirective));
            """ % (lang, theme, size, json.dumps(desktop), json.dumps(companion)))
            if companion:
                page.add_init_script("""
                const activity = new BroadcastChannel("savalet:background-tasks");
                window.received = [];
                activity.onmessage = e => received.push(e.data);
                """)
            page.goto(origin)
            page.wait_for_timeout(600)
            for word in ("跳过", "Skip", "Skip intro"):
                skip = page.get_by_text(word, exact=True).first
                if skip.is_visible():
                    skip.click()
            return page

        def save(page, suffix):
            if capture:
                page.wait_for_timeout(380)
                page.screenshot(path=ROOT / f"{tag}-{suffix}.png")

        page = open_page()
        if guest:
            expect(page.locator(BUTTON)).to_have_count(0)
            assert not calls
            assert ctx.request.get(origin + TASKS).status in [401, 403, 404]
            assert not page.evaluate("violations"), errors
            assert not errors, errors
            ctx.unroute_all(behavior="wait")
            print("PASS public visitor isolation", flush=True)
            return

        trigger = page.locator(BUTTON)
        panel = page.locator(PANEL)
        close = panel.locator("header button").last
        refresh = panel.locator(".sv-task-refresh")
        expect(trigger).to_be_visible()
        if live:
            page.wait_for_timeout(16000)
            assert len(calls) == 2, calls
            interval = calls[1][0] - calls[0][0]
            assert interval >= 14.5, interval
        trigger.focus()
        page.keyboard.press("Enter")
        expect(panel).to_be_visible()
        expect(close).to_be_focused()
        page.keyboard.press("Shift+Tab")
        expect(refresh).to_be_focused()
        page.keyboard.press("Tab")
        expect(close).to_be_focused()
        if live:
            expect(panel.locator("footer")).to_be_visible()
            expect(panel.locator(".sv-task-idle")).to_be_visible()
            assert ctx.request.get(origin + TASKS).ok
            page.keyboard.press("Escape")
            composer = page.locator(".v2-composer-input")
            composer.fill("Synthetic UI task 147")
            started = time.monotonic()
            with page.expect_request(origin + "/api/chat/stream"):
                composer.press("Enter")
            expect(trigger.locator(".sv-task-ring.is-moving")).to_be_attached()
            appeared = time.monotonic() - started
            print(f"Idle interval {interval:.2f}s. Visible {appeared:.2f}s after Enter.", flush=True)
            trigger.click()
            expect(panel).to_contain_text("生成回复")
            expect(panel).to_contain_text("进行中")
            save(page, "active")
            data = ctx.request.get(origin + TASKS).json()
            assert "Synthetic UI task 147" not in json.dumps(data)
            assert any(task["kind"] == "chat" and task["state"] == "running" for task in data["tasks"]), data
            expect(panel).to_contain_text("已完成", timeout=8500)
            expect(panel.locator(".sv-task-idle")).to_be_visible()
            expect(trigger.locator(".sv-task-done")).to_be_attached()
            expect(trigger.locator(".sv-task-arc")).to_have_attribute("stroke-dasharray", "100 100")
            expect(page.get_by_text("Local synthetic response", exact=True).first).to_be_visible()
            save(page, "completed")
            expect(trigger.locator(".sv-task-ring.is-idle")).to_be_attached(timeout=5500)
            assert calls and not page.evaluate("violations") and not errors, errors
            ctx.unroute_all(behavior="wait")
            print("PASS authenticated live aggregate", panel.inner_text(), flush=True)
            return
        expect(panel).to_contain_text("No tasks running" if en else "暂无进行中的任务")
        page.keyboard.press("Escape")
        expect(panel).to_be_hidden()
        expect(trigger).to_be_focused()
        # Settings dismisses the task popover. Escape should return to the
        # surviving trigger, or to the original field if it is still mounted.
        modal = page.locator(".v2-modal-backdrop")
        # The first open goes through the loading dialog. Repeat with the
        # settings module cached, then check a control that stays connected.
        for origin_control in (trigger, trigger, page.locator(".v2-composer-input")):
            origin_control.focus()
            if origin_control is trigger:
                page.keyboard.press("Enter")
                expect(close).to_be_focused()
            page.keyboard.press("Control+,")
            expect(modal).to_be_focused()
            expect(panel).to_be_hidden()
            page.keyboard.press("Escape")
            expect(modal).to_be_hidden()
            expect(origin_control).to_be_focused()
        current = snapshot(sample())
        trigger.click()
        expect(panel.locator("li")).to_have_count(6)
        expect(panel).to_contain_text("481 / 722")
        expect(trigger.locator(".sv-task-ring.is-moving")).to_be_attached()
        expect(trigger.locator("text")).to_have_text("4")
        if en:
            assert not re.search("[一-龥]", panel.inner_text()), panel.inner_text()
            assert trigger.locator(".sv-task-arc").evaluate("e=>getComputedStyle(e).animationName") == "none"
        check_layout(page)
        save(page, "main")
        start_time = datetime.now(timezone.utc).isoformat()
        current = snapshot([row("warm", "tool_catalog", completed=32, total=128, unit="items", started_at=start_time)])
        refresh.click()
        expect(panel).to_contain_text("Preparing tool catalog" if en else "准备工具目录")
        expect(trigger.locator(".sv-task-arc")).to_have_attribute("stroke-dasharray", "25 100")
        check_layout(page)
        save(page, "catalog")
        current = snapshot([row("warm", "tool_catalog", "completed", 128, 128, "items",
                                started_at=start_time, finished_at=datetime.now(timezone.utc).isoformat())])
        refresh.click()
        expect(trigger.locator(".sv-task-done")).to_have_count(1)
        expect(trigger).to_have_attribute("title", re.compile("Completed" if en else "已完成"))
        expect(trigger.locator(".sv-task-arc")).to_have_attribute("stroke-dasharray", "100 100")
        check_layout(page)
        save(page, "complete-check")
        current = snapshot([row("a", "embedding", "failed", 5, 5, issue="incomplete_vectors"),
                            row("b", "indexing", "failed", 6, 6, issue="failed_files"),
                            row("c", "import", "completed", 2, 3),
                            row("d", "work", "failed")])
        refresh.click()
        expect(panel.locator("li")).to_have_count(4)
        expect(panel.locator(".sv-task-title .is-partial")).to_have_text(
            ["Partial", "Incomplete", "Incomplete"] if en else ["部分完成", "未全部完成", "未全部完成"])
        expect(panel.locator(".sv-task-title .is-failed")).to_have_text("Failed" if en else "失败")
        expect(trigger.locator(".sv-task-done")).to_have_count(0)
        check_layout(page)
        if desktop:
            save(page, "partial")
        page.locator(".v2-composer-input").click()
        expect(panel).to_be_hidden()
        current = snapshot([row("chunk", "embedding", completed=0, total=1,
                                current_progress=dict(done=40, total=100, unit="chunks"))])
        trigger.click()
        expect(trigger.locator(".sv-task-arc")).to_have_attribute("stroke-dasharray", "40 100")
        expect(trigger.locator(".sv-task-done")).to_have_count(0)
        if desktop:
            save(page, "single")
        current = snapshot([row("active", "migration", completed=2, total=8), row("queued", "import", "queued", 0, 2)])
        refresh.click()
        expect(trigger.locator(".sv-task-arc")).to_have_attribute("stroke-dasharray", "20 100")
        current = snapshot([row("a", "indexing", "completed", 10, 10),
                            row("b", "indexing", "queued", 0, 2)])
        refresh.click()
        expect(trigger).to_have_attribute("title", re.compile("Queued" if en else "排队中"))
        expect(panel.locator("li strong").first).to_contain_text(" · 2")
        expect(panel.locator("li strong").last).to_contain_text(" · 1")
        current = snapshot([row("a", "translation"), row("b", "translation", "running", 4096, 65536, unit="bytes")])
        refresh.click()
        expect(panel).to_contain_text("Installing translation pack" if en else "安装离线翻译包")
        expect(panel).to_contain_text("4 / 64 KiB")
        mode = "invalid"
        refresh.click()
        expect(panel).to_contain_text("last snapshot" if en else "上次读取")
        expect(panel.locator("li")).to_have_count(2)
        expect(trigger.locator(".sv-task-ring.is-idle")).to_be_attached()
        mode = "data"
        current = snapshot([], unavailable=["agent_learning", "agent_review", "indexing", "embedding"])
        panel.locator(".sv-task-notice button").click()
        expect(panel).to_contain_text("Unavailable" if en else "暂时无法读取")
        expect(refresh).to_be_focused()
        expect(panel.locator(".sv-task-idle")).to_have_count(0)
        check_layout(page)
        mode = "data"
        current = snapshot([row("a", "profile")])
        refresh.click()
        expect(panel.locator("li")).to_have_count(1)
        mode = "403"
        refresh.click()
        expect(panel).to_contain_text("local owner" if en else "仅本机主人")
        expect(panel.locator("li")).to_have_count(0)
        assert "PRIVATE_ERROR" not in panel.inner_text()
        mode = "404"
        refresh.click()
        expect(panel).to_contain_text("Update the local" if en else "请更新本地")
        mode = "data"
        if desktop and en:
            current = snapshot([row(str(i), "chat") for i in range(123)])
            refresh.click()
            expect(panel.locator(".sv-task-total")).to_have_text("123")
            for narrow in (320, 280):
                page.set_viewport_size(dict(width=narrow, height=360))
                check_layout(page)
                assert panel.locator(".sv-task-total").evaluate(
                    "e => e.clientHeight <= parseFloat(getComputedStyle(e).lineHeight)+3")
            page.set_viewport_size(dict(width=width, height=790))
        current = snapshot([row(str(i), "chat") for i in range(30)])
        refresh.click()
        expect(panel.locator("li")).to_have_count(30)
        check_layout(page)
        scroll = panel.locator(".sv-task-scroll")
        scroll.focus()
        page.keyboard.press("End")
        expect(panel.locator("li").last).to_be_in_viewport()
        # Long lists must label stale results even if the top notice is off
        # screen. Losing a row cannot displace the scroll region's focus.
        mode = "invalid"
        page.evaluate("window.dispatchEvent(new Event('online'))")
        stale_footer = panel.locator("footer.has-warning")
        expect(stale_footer).to_be_in_viewport()
        expect(stale_footer).to_contain_text("Stale snapshot" if en else "服务状态已过期")
        expect(scroll).to_be_focused()
        page.keyboard.press("Home")
        page.keyboard.press("Tab")
        expect(panel.locator(".sv-task-notice button")).to_be_focused()
        mode = "data"
        current = snapshot([row("one", "work")])
        page.evaluate("window.dispatchEvent(new Event('online'))")
        expect(panel.locator(".sv-task-notice")).to_have_count(0)
        expect(refresh).to_be_focused()
        page.keyboard.press("Escape")
        expect(trigger).to_be_focused()

        if desktop and not en:
            # Keep a read outstanding across close/reopen. Suspending the
            # window must cancel it, and the stale result must be discarded.
            mode = "hold"
            trigger.click()
            expect(refresh).to_be_disabled()
            refresh.focus()
            page.keyboard.press("Enter")
            page.keyboard.press("Escape")
            expect(trigger).to_be_focused()
            trigger.click()
            expect(refresh).to_be_disabled()
            page.wait_for_timeout(100)
            assert len(held) == 1, len(held)

            def visibility(hidden):
                page.evaluate("""hidden => {
                    Object.defineProperty(document, 'hidden', {value: hidden, configurable: true});
                    document.dispatchEvent(new Event('visibilitychange'));
                }""", hidden)

            visibility(True)
            n = len(calls)
            page.wait_for_timeout(2750)
            assert len(calls) == n
            mode = "data"
            current = snapshot([row("fresh", "backup")])
            visibility(False)
            expect(panel).to_contain_text("备份数据")
            held.pop().fulfill(json=snapshot([row("expired", "import")]))
            page.wait_for_timeout(2600)
            expect(panel).to_contain_text("备份数据")
            assert 1 <= len(calls) - n <= 2
            if len(calls) - n == 2:
                assert calls[-1][0] - calls[-2][0] >= 2
            page.keyboard.press("Escape")
            expect(trigger).to_be_focused()

        if desktop:
            current = snapshot(sample())
            mini = open_page(True)
            pill = mini.locator(".sv-pill")
            button = mini.locator(BUTTON)
            expect(button).to_be_visible()
            expect(button.locator(".sv-task-ring.is-moving")).to_be_attached()
            save(mini, "pill")
            mini.mouse.move(12, 20)
            mini.mouse.down()
            mini.mouse.move(24, 20)
            mini.mouse.up()
            mini.wait_for_timeout(120)
            assert "drag" in native_calls and not shell["expanded"], native_calls
            fail_expand = True
            button.click()
            expect(button).to_have_attribute("title", re.compile("Retry" if en else "重试"))
            assert not shell["expanded"]
            fail_expand = False
            button.click()
            mini.set_viewport_size(dict(width=408, height=484))
            mini_panel = mini.locator(PANEL)
            expect(mini_panel).to_be_visible()
            check_layout(mini)
            save(mini, "mini")
            current = snapshot(sample(), unavailable=["profile"])
            mini_refresh = mini_panel.locator(".sv-task-refresh")
            mini_refresh.click()
            retry = mini_panel.locator(".sv-task-notice button")
            expect(retry).to_be_visible()
            expect(mini_panel.locator("footer")).to_contain_text("Partial status" if en else "状态不完整")
            retry.focus()
            current = snapshot(sample())
            mini.evaluate("window.dispatchEvent(new Event('online'))")
            expect(retry).to_have_count(0)
            expect(mini_refresh).to_be_focused()
            mini.keyboard.press("Escape")
            expect(mini_panel).to_be_hidden()
            expect(button).to_be_focused()
            assert shell["expanded"]
            # Clicking a heading must not send Escape to the shell instead.
            button.click()
            mini_panel.locator("h2").click()
            mini.keyboard.press("Escape")
            expect(mini_panel).to_be_hidden()
            expect(button).to_be_focused()
            assert shell["expanded"]
            text = mini.locator(".sv-quick textarea")
            text.fill("synthetic draft")
            button.click()
            mini.get_by_role("button", name="Hide" if en else "隐藏悬浮窗", exact=True).click()
            confirm = mini.locator("dialog.sv-removal")
            expect(mini_panel).to_be_hidden()
            expect(confirm.locator("button").first).to_be_focused()
            mini.keyboard.press("Tab")
            expect(confirm.locator("button").last).to_be_focused()
            mini.keyboard.press("Escape")
            expect(confirm).to_be_hidden()
            expect(text).to_have_value("synthetic draft")
            assert shell["expanded"]
            button.click()
            mini_panel.locator("header button").last.click()
            expect(text).to_have_value("synthetic draft")
            mini.keyboard.press("Control+2")
            notes = mini.locator(".sv-note textarea")
            notes.fill("test note")
            button.click()
            mini.keyboard.press("Escape")
            expect(notes).to_have_value("test note")
            mini.keyboard.press("Control+1")
            expect(text).to_have_value("synthetic draft")
            mini.keyboard.press("Escape")
            expect(pill).to_be_visible()
            mini.set_viewport_size(dict(width=68, height=44))
            pill.click(position=dict(x=14, y=12))
            mini.set_viewport_size(dict(width=408, height=484))
            expect(text).to_have_value("synthetic draft")
            expect(mini_panel).to_be_hidden()
            assert all(p == page for p in update_calls)
            # The two windows run on the same isolated origin. Only the
            # existing updater in the main window may request a status.
            updater.update(phase="downloading", received=65536, total=524288, next="0.2.9", notes="PRIVATE_NOTES")
            page.reload()
            expect(trigger).to_be_visible()
            button.click()
            expect(mini_panel).to_contain_text("64 / 512 KiB")
            assert "PRIVATE_NOTES" not in mini_panel.inner_text()
            messages = mini.evaluate("received.filter(m => m.phase === 'downloading')")
            assert messages and all(set(m) == {"type", "phase", "received", "total"} for m in messages), messages
            # Service snapshots and native downloads have independent health.
            # A failed read cannot animate old jobs or hide the live download.
            for failure in ("invalid", "404"):
                mode = failure
                if not panel.is_visible():
                    trigger.click()
                else:
                    refresh.click()
                mini_panel.locator(".sv-task-refresh").click()
                for view, control in [(panel, trigger), (mini_panel, button)]:
                    expect(view.locator(".sv-task-notice")).to_be_visible()
                    expect(view.locator(".sv-task-total")).to_have_text("1")
                    expect(view).to_contain_text("64 / 512 KiB")
                    expect(control.locator(".sv-task-arc")).to_have_attribute("stroke-dasharray", "12.5 100")
                    if failure == "404":
                        expect(view.locator("li")).to_have_count(1)
            mode = "403"
            refresh.click()
            mini_panel.locator(".sv-task-refresh").click()
            for view in [panel, mini_panel]:
                expect(view.locator("li")).to_have_count(0)
            mode = "data"
            refresh.click()
            mini_panel.locator(".sv-task-refresh").click()
            expect(mini_panel).to_contain_text("64 / 512 KiB")
            expect(panel).to_contain_text("64 / 512 KiB")
            updater.update(phase="idle", received=0, total=None, next=None)
            expect(mini_panel).not_to_contain_text("64 / 512 KiB")
            assert update_calls and all(p == page for p in update_calls)
            # Dropping a file while the panel is open must dismiss the panel
            # and preserve the existing note and quick-chat drafts.
            transfer = mini.evaluate_handle("""() => {
                const dt = new DataTransfer();
                dt.items.add(new File(['synthetic'], 'example.txt', {type: 'text/plain'}));
                return dt;
            }""")
            mini_panel.dispatch_event("drop", {"dataTransfer": transfer})
            expect(mini_panel).to_be_hidden()
            expect(notes).to_have_value("test note")
            expect(mini.locator(".sv-mini-tabs button").last).to_contain_text("1")
            mini.keyboard.press("Control+1")
            expect(text).to_have_value("synthetic draft")
            mini.evaluate("""state => window.dispatchEvent(new CustomEvent('savalet:shell',
                {detail: {action: 'changed', state: {...state, companion_visible: false}}}))""", shell)
            expect(button).to_have_count(0)
            mini.evaluate("""state => window.dispatchEvent(new CustomEvent('savalet:shell',
                {detail: {action: 'changed', state}}))""", shell)
            expect(button).to_be_visible()
            expect(text).to_have_value("synthetic draft")
            assert not mini.evaluate("violations")
        assert not page.evaluate("violations")
        assert not errors, errors
        ctx.unroute_all(behavior="wait")
        print("PASS", tag, "requests", len(calls), "shell actions", len(native_calls), flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--channel", default="msedge")
    parser.add_argument("--screenshots", action="store_true")
    parser.add_argument("--live", action="store_true")
    opts = parser.parse_args()
    ROOT.mkdir(exist_ok=True, parents=True)
    # Keep the host, browser profile and browser scratch data inside the checkout.
    with tempfile.TemporaryDirectory(prefix="browser-", dir=ROOT) as tmp:
        tempfile.tempdir = tmp
        os.environ.update({key: tmp for key in ("TEMP", "TMP", "TMPDIR")})
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(channel=opts.channel, headless=True)
            try:
                if opts.live:
                    exercise(browser, "zh", "light", "md", 1260, False, capture=opts.screenshots, live=True)
                    return
                for settings in [("zh", "light", "md", 1340, True), ("en", "dark", "xl", 390, True),
                                 ("zh", "dark", "lg", 820, False), ("en", "light", "sm", 360, False)]:
                    exercise(browser, *settings, capture=opts.screenshots)
                exercise(browser, "en", "light", "md", 1200, False, guest=True)
            finally:
                browser.close()


if __name__ == "__main__":
    main()
