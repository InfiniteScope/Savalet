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
        page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" and "403" not in msg.text else None)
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
        with page.expect_request(doctor):
            button.click()
        requests[-1].fulfill(json=dict(ok=True, stage="ready", code="OK", duration_ms=154))
        expect(status).to_contain_text(t("自检通过", "check passed"))
        expect(status).to_contain_text("154 ms")
        start(4)
        page.keyboard.press("Escape")
        expect(button).to_have_count(0)
        show()
        expect(status).to_contain_text(idle)
        requests[-1].fulfill(json=dict(ok=True, stage="ready", code="OK", duration_ms=45))
        expect(status).to_contain_text(idle)
        assert not page.evaluate("violations")
        local = False
        load()
        expect(button).to_have_count(0)
        expect(scan).to_have_count(0)
        assert len(requests) == 4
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
