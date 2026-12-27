"""Exercise the local MCP check against an isolated WebUI with synthetic diagnostics."""
import argparse
import runpy
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

isolated_server = runpy.run_path(str(Path(__file__).with_name("interaction-smoke.py")))["isolated_server"]


def check(browser, lang, theme, width):
    t = lambda zh, en: zh if lang == "zh" else en
    errors, requests, scans = [], [], []
    local = True
    with tempfile.TemporaryDirectory(prefix="savalet-ui-") as home, isolated_server(home) as origin, \
            browser.new_context(color_scheme=theme, viewport={"width": width, "height": 880}, service_workers="block") as ctx:
        doctor = origin + "/api/admin/agents/doctor"
        detect = origin + "/api/admin/agents/detect"
        apply = origin + "/api/admin/agents/apply"
        config = Path(home, ".codex", "config.toml")
        config.parent.mkdir(exist_ok=True)
        config.write_text("# synthetic\n", encoding="utf8")

        def intercept(route):
            req = route.request
            if not req.url.startswith(origin + "/"):
                errors.append("Unexpected external request")
                return route.abort()
            if req.url == doctor:
                assert req.method == "POST" and req.post_data_json == {}
                requests.append(route)
                return
            if req.url.startswith(detect):
                scans.append(req.url)
            if not local and req.url == origin + "/api/admin/knowledge":
                response = route.fetch()
                return route.fulfill(response=response, json={**response.json(), "can_manage_local": False})
            route.continue_()

        ctx.route("**/*", intercept)
        page = ctx.new_page()
        page.set_default_timeout(6500)
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" and "403" not in msg.text
                and not ("409" in msg.text and msg.location.get("url") == apply) else None)
        page.add_init_script(f"localStorage.setItem('savalet.theme','{theme}');localStorage.setItem('savalet.lang','{lang}');"
                             "window.violations=[];document.addEventListener('securitypolicyviolation',e=>violations.push(e.violatedDirective));")

        def show():
            if width < 600:
                page.keyboard.press("Control+,")
                page.locator("button.v2-modal-jump").click()
            else:
                page.locator("button.v2-footer-settings-btn").click()
            page.locator(".v2-modal-tab").filter(has_text=t("跨端接入", "Interop")).first.click()
            expect(page.locator(".v2-interop-mode-grid")).to_be_visible()

        def load():
            assert "content-security-policy" in page.goto(origin).headers
            page.wait_for_timeout(950)
            for text in ["跳过", "Skip", "Skip intro"]:
                skip = page.get_by_text(text, exact=True).first
                if skip.is_visible():
                    skip.click()
            show()

        load()
        button = page.locator('button[aria-describedby="local-mcp-status"]')
        status = page.locator("#local-mcp-status")
        scan = page.get_by_role("button", name=t("重新扫描", "Scan again"), exact=True)
        idle = t("尚未检查", "not checked")
        expect(status).to_contain_text(idle)
        expect(button).to_have_accessible_name(t("MCP 自检", "Check MCP"))
        assert not requests

        def start(count):
            with page.expect_request(doctor):
                button.press("Enter")
            expect(button).to_be_disabled()
            expect(status).to_contain_text(t("正在检查", "Checking"))
            button.evaluate("b=>b.click()")
            assert len(requests) == count

        start(1)
        expect(scan).to_be_enabled()
        before = len(scans)
        with page.expect_request(detect):
            scan.click()
        expect(scan).to_be_enabled()
        assert len(scans) == before + 1 and len(requests) == 1
        requests[-1].fulfill(json=dict(ok=False, stage="brief", code="SQLITE_UNAVAILABLE", duration_ms=12, detail="private"))
        expect(status).to_contain_text(t("简报检索失败", "Brief retrieval failed"))
        expect(status).to_contain_text("SQLITE_UNAVAILABLE")
        expect(button).to_have_accessible_name(t("重试 MCP 自检", "Retry MCP check"))
        assert "private" not in status.inner_text()
        for node in [button, scan, status]:
            assert node.evaluate("""e => e.scrollWidth <= e.clientWidth + 1 &&
                e.getBoundingClientRect().right <= innerWidth + 1 && e.getBoundingClientRect().left >= -1""")

        start(2)
        requests[-1].fulfill(status=403, json=dict(error="private"))
        expect(status).to_contain_text(t("本机主人", "local owner"))
        assert "private" not in status.inner_text()
        start(3)
        requests[-1].fulfill(json=dict(ok=True, stage="ready", code="OK", warning="SCOPE_REDUCED", duration_ms=97))
        expect(status).to_have_attribute("data-state", "partial")
        expect(status).to_contain_text(t("部分配置的范围不可用", "some configured scopes are unavailable"))
        expect(status).to_contain_text(t("重新连接", "reconnect"))
        assert status.evaluate("e => e.scrollWidth <= e.clientWidth + 1")
        expect(button).to_be_enabled()
        with page.expect_request(doctor):
            button.click()
        requests[-1].fulfill(json=dict(ok=True, stage="ready", code="OK", duration_ms=154))
        expect(status).to_contain_text(t("自检通过", "check passed"))
        expect(status).to_contain_text("154 ms")
        expect(status).to_contain_text(t("仅检查新进程", "Only a new process"))
        expect(status).to_contain_text(t("重新连接", "reconnect"))
        expect(status).to_have_attribute("data-state", "passed")
        start(5)
        page.keyboard.press("Escape")
        expect(button).to_have_count(0)
        show()
        expect(status).to_contain_text(idle)
        requests[-1].fulfill(json=dict(ok=True, stage="ready", code="OK", duration_ms=45))
        expect(status).to_contain_text(idle)

        # Exercise the installation API in this isolated home. Keep the
        # external client stopped and delay only the independent doctor.
        wizard = page.locator(".v2-wizard-card")
        pick = lambda zh, en: wizard.get_by_role("button", name=t(zh, en), exact=True)
        read = pick("只读偏好", "Read-only preferences")
        remove = pick("断开偏好", "Disconnect preferences")
        preview = pick("预览变更", "Preview changes")
        client = wizard.locator(".v2-wizard-agent-card").filter(has_text="Codex")
        result = wizard.locator(".v2-wizard-result")
        warning = wizard.get_by_text(t("旧连接可能沿用原授权", "Existing connections may keep"))

        def choose(tab, reducing=False):
            tab.click()
            expect(scan).to_be_enabled()
            if not client.count():
                wizard.locator(".v2-agent-expand").click()
            client.click()
            if reducing:
                expect(warning).to_be_visible()
            else:
                expect(warning).to_have_count(0)
            preview.click()
            expect(wizard.locator(".v2-wizard-preview")).to_be_visible()

        choose(read)
        remove.press("Enter")
        assert config.read_text(encoding="utf8") == "# synthetic\n"
        choose(pick("偏好建议", "Preference suggestions"))
        connect = pick("确认开启偏好建议", "Enable suggestions")
        config.write_text("# changed\n", encoding="utf8")
        with page.expect_response(apply) as attempt:
            connect.click()
        assert attempt.value.status == 409
        expect(wizard.locator('[role="alert"]')).to_be_visible()
        assert config.read_text(encoding="utf8") == "# changed\n"
        preview.click()
        expect(connect).to_be_enabled()
        start(6)
        connect.click()
        expect(result).to_contain_text(t("重新连接 Savalet MCP", "Reconnect Savalet MCP"))
        assert "--feedback-client=" in config.read_text(encoding="utf8")
        expect(status).to_contain_text(idle)
        requests[-1].fulfill(json=dict(ok=True, stage="ready", code="OK", duration_ms=59))
        expect(status).to_contain_text(idle)
        choose(read, reducing=True)
        pick("一键接入", "Connect").press("Enter")
        expect(result).to_contain_text(t("重新连接 Savalet MCP", "Reconnect Savalet MCP"))
        assert "--preferences-only" in config.read_text(encoding="utf8")
        assert "--feedback-client=" not in config.read_text(encoding="utf8")
        page.keyboard.press("Escape")
        show()
        remove.click()
        client.click()
        expect(warning).to_be_visible()
        preview.click()
        pick("断开所选服务", "Disconnect selected services").press("Enter")
        expect(result).to_contain_text(t("确认已移除", "verify the removed services"))
        assert config.read_text(encoding="utf8").strip() == "# changed"
        for node in [result, status]:
            assert node.evaluate("e => e.scrollWidth <= e.clientWidth + 1")
        assert not page.evaluate("violations")
        local = False
        load()
        expect(button).to_have_count(0)
        expect(scan).to_have_count(0)
        assert len(requests) == 6
        assert not page.evaluate("violations") and not errors, errors
        print("PASS", lang, theme, width, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", default="chromium", choices=["chrome", "msedge", "chromium"])
    with sync_playwright() as driver:
        browser = driver.chromium.launch(channel=parser.parse_args().channel)
        for language, mode, size in [("zh","light",1360), ("en","dark",390), ("zh","dark",390), ("en","light",1360)]:
            check(browser, language, mode, size)
        browser.close()
