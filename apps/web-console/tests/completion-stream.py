"""After building the console, check completion alerts with an isolated service and synthetic SSE."""
import argparse
import json
import runpy
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

isolated_server = runpy.run_path(str(Path(__file__).with_name("interaction-smoke.py")))["isolated_server"]


def exercise(browser, desktop, lang, theme):
    errors, deliveries, streams = [], [], []
    native_value, fail_native_write = None, False
    native_style, tests = "system", []
    with tempfile.TemporaryDirectory(prefix="savalet-ui-") as home, isolated_server(home) as origin, browser.new_context(
        color_scheme=theme, viewport={"width": 1260 if desktop else 820, "height": 798}, service_workers="block"
    ) as ctx:
        def route(r):
            nonlocal native_value, native_style
            req = r.request
            if not req.url.startswith(origin + "/"):
                errors.append("Unexpected external request")
                return r.abort()
            path = req.url[len(origin):]
            if path == "/health":
                res = r.fetch()
                data = res.json()
                data.update(desktop_host=desktop, llm={**data.get("llm", {}), "configured": True})
                return r.fulfill(response=res, json=data)
            if path == "/api/admin/desktop/window/test-attention":
                assert desktop and req.method == "POST" and not req.post_data
                tests.append(native_style)
                return r.fulfill(json=dict(ok=True, delivery="popup" if native_style == "popup" else "sent"))
            if path == "/api/admin/desktop/window/attention":
                assert desktop and req.method == "POST" and not req.post_data
                deliveries.append(path)
                return r.fulfill(json=dict(ok=True, delivery="sent"))
            if path == "/api/admin/desktop/window/state":
                return r.fulfill(json=dict(maximized=False))
            if path == "/api/admin/desktop/update/auto":
                return r.fulfill(json=dict(version="0.0.0", mode="manual", phase="idle", can_download=False,
                                           next=None, installable=False, issue=None, received=0, total=None))
            if path == "/api/admin/desktop/shell":
                command = req.post_data_json
                if command.get("action") == "preferences":
                    if "notification_style" in command:
                        assert set(command) == {"action", "notification_style"}
                        assert command["notification_style"] in ("system", "popup")
                        if not fail_native_write:
                            native_style = command["notification_style"]
                    else:
                        assert set(command) == {"action", "notify_on_complete"}
                        assert isinstance(command["notify_on_complete"], bool)
                        if not fail_native_write:
                            native_value = command["notify_on_complete"]
                return r.fulfill(json=dict(notify_on_complete=native_value, notification_style=native_style, close_mode="ask",
                                           tray_available=True, hotkey="space", hotkey_active=True,
                                           companion_enabled=False, companion_visible=False, expanded=False,
                                           english=lang == "en", dark=theme == "dark", mac=False, asking=False))
            if path == "/api/chat/stream":
                streams.append(r)
                return
            return r.continue_()

        ctx.route("**/*", route)
        page = ctx.new_page()
        page.set_default_timeout(6000)
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("console", lambda message: errors.append(message.text) if message.type == "error" else None)
        page.add_init_script("""
          localStorage.setItem("savalet.lang", "%s");
          localStorage.setItem("savalet.theme", "%s");
          window.__SAVALET_WEBVIEW__ = %s;
          window.alerts = [];
          window.violations = [];
          document.addEventListener("securitypolicyviolation", e => violations.push(e.violatedDirective));
          window.Notification = class {
            static permission = "granted";
            constructor(title, data) { alerts.push([title, data.body]); }
          };
          window.realWrite = Storage.prototype.setItem;
          Storage.prototype.setItem = function(key, value) {
            if (key === "savalet.ui_prefs.v1" && window.failSave) throw new Error("simulated storage failure");
            return realWrite.call(this, key, value);
          };
        """ % (lang, theme, json.dumps(desktop)))

        def visit():
            page.goto(origin)
            page.wait_for_timeout(850)
            for name in ("跳过", "Skip", "Skip intro"):
                skip = page.get_by_text(name, exact=True).first
                if skip.is_visible():
                    skip.click()
            expect(page.locator(".v2-composer-input")).to_be_visible()

        def change(was_on, fail=False):
            nonlocal fail_native_write
            fail_native_write = fail
            page.keyboard.press("Control+,")
            switch = page.locator('[data-setting="notify"]').get_by_role("switch")
            expect(switch).to_be_checked(checked=was_on)
            page.evaluate("fail => window.failSave = fail", fail)
            switch.click()
            expect(switch).to_be_checked(checked=was_on if fail else not was_on)
            if fail:
                expect(page.locator('[data-setting="notify"] [role="status"]')).to_contain_text(
                    "保存失败" if lang == "zh" else "Could not save")
            page.keyboard.press("Escape")
            expect(switch).not_to_be_visible()

        def start(number):
            composer = page.locator(".v2-composer-input")
            composer.fill("Synthetic question " + str(number))
            with page.expect_request(origin + "/api/chat/stream"):
                composer.press("Enter")
            for _ in range(60):
                if streams:
                    return streams.pop()
                page.wait_for_timeout(50)
            raise AssertionError("missing stream")

        def finish(r, result, count, focus=False):
            # A webview may stay visible while the native window is in the tray.
            page.evaluate("flag => {document.hasFocus = () => flag}", focus)
            assert not page.evaluate("document.hidden")
            if result == "error":
                body = 'event: error\ndata: {"reason_code":"TEST_ERROR"}\n\n'
            else:
                frame = "event: done\ndata: " + json.dumps({"answer": {"text": result}}) + "\n\n"
                body = frame * 2
            r.fulfill(status=200, content_type="text/event-stream", body=body)
            if result != "error":
                expect(page.get_by_text(result, exact=True).first).to_be_visible()
            page.wait_for_timeout(200)
            assert len(deliveries) == (count if desktop else 0)
            browser_alerts = page.evaluate("window.alerts")
            assert len(browser_alerts) == (0 if desktop else count)
            assert all(title == "Savalet" and "private" not in body for title, body in browser_alerts)

        visit()
        if desktop:
            # Until the native shell has its first preference, preserve a previous same-origin choice.
            page.evaluate('localStorage.setItem("savalet.ui_prefs.v1", JSON.stringify({notify_on_complete:true}))')
            visit()
            change(True)
            assert native_value is False
        change(False, fail=True)
        change(False)
        visit()
        if desktop:
            page.set_viewport_size({"width": 760, "height": 690})
            page.keyboard.press("Control+,")
            row = page.locator('[data-setting="notify"]')
            popup = row.get_by_role("button", name="Savalet 浮窗" if lang == "zh" else "Savalet popup")
            test = row.get_by_role("button", name="发送测试提醒" if lang == "zh" else "Send test alert")
            status = row.get_by_role("status")
            expect(popup).to_have_attribute("aria-pressed", "false")
            test.click()
            expect(status).to_contain_text("Windows")
            fail_native_write = True
            popup.click()
            expect(status).to_contain_text("保存失败" if lang == "zh" else "Could not save")
            expect(popup).to_have_attribute("aria-pressed", "false")
            fail_native_write = False
            popup.press("Space")
            expect(popup).to_have_attribute("aria-pressed", "true")
            expect(status).to_contain_text("已保存" if lang == "zh" else "saved")
            assert native_value is True and native_style == "popup"
            test.click()
            expect(status).to_contain_text("右下角" if lang == "zh" else "bottom right")
            assert tests == ["system", "popup"]
            assert row.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
            page.keyboard.press("Escape")
            page.set_viewport_size({"width": 1260, "height": 798})
            visit()
            page.keyboard.press("Control+,")
            expect(popup).to_have_attribute("aria-pressed", "true")
            page.keyboard.press("Escape")
        pending = start(1)
        change(True)
        finish(pending, "private-one", 0)
        pending = start(2)
        change(False)
        finish(pending, "private-two", 1, focus=desktop)
        if not desktop:
            finish(start(3), "private-three", 1, focus=True)
        finish(start(4), "error", 1)
        if desktop:
            assert native_value is True
            # Packaged builds use a fresh random port on every launch. No origin storage survives.
            previous = origin
            with tempfile.TemporaryDirectory(prefix="savalet-ui-relaunch-") as second, isolated_server(second) as origin:
                assert previous != origin
                visit()
                assert not page.evaluate('localStorage.getItem("savalet.ui_prefs.v1")')
                page.keyboard.press("Control+,")
                expect(popup).to_have_attribute("aria-pressed", "true")
                row.get_by_role("button", name="系统通知" if lang == "zh" else "System notification").click()
                expect(popup).to_have_attribute("aria-pressed", "false")
                page.keyboard.press("Escape")
                finish(start(5), "private-after-relaunch", 2)
                change(True)
                assert native_value is False
        assert not page.evaluate("violations")
        assert not errors, errors


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", default="chromium", choices=["chrome", "msedge", "chromium"])
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel=parser.parse_args().channel)
        for native in (True, False):
            for language, color in (("zh", "light"), ("en", "dark")):
                exercise(browser, native, language, color)
                print("PASS", "desktop" if native else "browser", language, color, flush=True)
        browser.close()
