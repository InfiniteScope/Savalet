"""Review synthetic verifier scripts through the isolated workbench, HTTP approval and Node runner."""
import argparse
import runpy
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

isolated_server = runpy.run_path(str(Path(__file__).with_name("interaction-smoke.py")))["isolated_server"]


def check(browser, home, lang, theme):
    t = lambda zh, en: zh if lang == "zh" else en
    project = Path(home, "work-fixture")
    project.mkdir()
    Path(home, "other").mkdir()
    marker, script = project / "ran.txt", project / "verify.mjs"
    source = "// 核对🧪\r\nimport { appendFileSync } from 'node:fs';\r\nappendFileSync('ran.txt', '1');\r\n"
    script.write_bytes(("// sample\n" * 40 + source).encode())
    errors, submits, cancels = [], [], []
    with isolated_server(home) as origin, browser.new_context(
        color_scheme=theme, viewport={"width": 1360, "height": 890}, service_workers="block"
    ) as ctx:
        def intercept(route):
            req = route.request
            if not req.url.startswith(origin + "/"):
                errors.append("Unexpected external request")
                return route.abort()
            path = urlsplit(req.url).path
            if path == "/api/admin/verifier/confirm":
                args = req.post_data_json
                assert args["workspace_id"] == "ws_review" and args["rel_path"] == "verify.mjs"
                assert not {"script_preview", "script_preview_complete", "expected_sha256"}.intersection(args)
                submits.append(args["approval_id"])
                if len(submits) == 1:
                    response = route.fetch()
                    assert response.json()["approval_receipt"]["status"] == "success"
                    # Lost receipt after the real operation. Retrying must not run it twice.
                    return route.fulfill(json={**response.json(), "approval_receipt": None})
            if path == "/api/admin/approvals/cancel":
                cancels.append(req.post_data_json["approval_id"])
            route.continue_()
        ctx.route("**/*", intercept)
        page = ctx.new_page()
        page.set_default_timeout(6000)
        page.on("pageerror", lambda err: errors.append(str(err)))
        page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
        page.add_init_script(f"""
            localStorage.setItem('savalet.theme', '{theme}');
            localStorage.setItem('savalet.lang', '{lang}');
            window.violations = [];
            document.addEventListener("securitypolicyviolation", e => violations.push(e.violatedDirective));
        """)
        assert "content-security-policy" in page.goto(origin).headers
        page.wait_for_timeout(750)
        for skip in ("跳过", "Skip", "Skip intro"):
            button = page.get_by_text(skip, exact=True).first
            if button.is_visible():
                button.click()
        page.locator(".v2-ws-trigger").click()
        page.get_by_role("option").filter(has_text="Review").click()
        page.locator(".v2-mode-seg-btn.work").press("Space")
        composer = page.locator(".v2-composer-input")
        dialog = page.locator("dialog.v2-approval")
        run = dialog.get_by_role("button", name=t("确认运行验证", "Run"), exact=True)
        acknowledge = dialog.get_by_role("checkbox")
        preview = dialog.locator("pre")

        def propose(label, partial=True):
            composer.fill("Please run verify.mjs in this workspace. " + label)
            composer.press("Enter")
            expect(dialog).to_contain_text("node --no-warnings verify.mjs")
            expect(dialog).to_contain_text(t("系统用户权限", "OS privileges"))
            expect(dialog.locator("footer button").first).to_be_focused()
            if partial:
                expect(dialog).to_contain_text(t("无法核实", "unverifiable"))
                expect(acknowledge).not_to_be_checked()
                expect(run).to_be_disabled()
            else:
                expect(run).to_be_enabled()
                expect(acknowledge).to_have_count(0)
            assert dialog.evaluate("e => e.getBoundingClientRect().right <= innerWidth && e.scrollWidth <= e.clientWidth + 1")

        propose("Long file")
        expect(preview).not_to_contain_text("appendFileSync")
        acknowledge.press("Space")
        expect(run).to_be_enabled()
        page.keyboard.press("Escape")
        expect(dialog).not_to_be_visible()
        assert len(cancels) == 1 and not submits and not marker.exists()
        page.set_viewport_size({"width": 420, "height": 820})
        script.write_bytes(("// sk-abcdefghijklmnopqrstuv\n" + source).encode())
        propose("Redacted file")
        expect(preview).to_contain_text("<redacted-secret>")
        expect(preview).not_to_contain_text("sk-abc")
        acknowledge.click()
        run.press("Enter")
        expect(dialog).to_contain_text(t("未收到匹配的回执", "No matching receipt"))
        dialog.get_by_role("button", name=t("重试确认", "Retry")).click()
        expect(dialog).not_to_be_visible()
        assert len(submits) == 2 and submits[0] == submits[1] and marker.read_text() == "1"

        script.write_bytes(source.encode())
        propose("Short script", partial=False)
        expect(preview).to_contain_text("核对🧪")
        run.click()
        expect(dialog).not_to_be_visible()
        assert len(submits) == 3 and submits[2] != submits[1] and marker.read_text() == "11"

        # Keep the real proposal binding but simulate an old or inconsistent stream.
        for field, replacement in [('"script_preview_complete"', '"legacy"'), ('"script_preview":"', '"script_preview":"edited'),
                                   ('"script_preview"', '"missing_preview"')]:
            def rewrite(route):
                response = route.fetch()
                assert field in response.text()
                route.fulfill(response=response, body=response.text().replace(field, replacement))
            page.route(origin + "/api/chat/stream", rewrite, times=1)
            propose("Check missing or altered preview")
            if replacement == '"missing_preview"':
                expect(preview).to_contain_text(t("暂无预览", "Preview unavailable"))
                acknowledge.check()
            page.keyboard.press("Escape")
            expect(dialog).not_to_be_visible()
        assert len(cancels) == 4 and len(submits) == 3 and marker.read_text() == "11"
        assert not page.evaluate("violations") and not errors, errors
        page.set_viewport_size({"width": 1360, "height": 890})
        page.reload()
        expect(composer).to_be_visible()
        expect(dialog).not_to_be_visible()
        page.locator(".v2-ws-trigger").click()
        page.get_by_role("option").filter(has_text="Review").click()
        page.locator(".v2-mode-seg-btn.work").press("Space")
        script.write_bytes(("// " + "x" * 2400 + "\n" + source).encode())
        propose("After reload")
        expect(preview).not_to_contain_text("appendFileSync")
        page.keyboard.press("Escape")
        expect(dialog).not_to_be_visible()
        (project / "Cargo.toml").write_text("[workspace]\n")
        composer.fill("Run cargo test in this workspace.")
        composer.press("Enter")
        expect(dialog).to_contain_text("cargo test")
        expect(dialog).to_contain_text(t("仅预览 Cargo.toml", "Only Cargo.toml is shown"))
        expect(preview).to_contain_text("[workspace]")
        expect(run).to_be_enabled()
        page.keyboard.press("Escape")
        expect(dialog).not_to_be_visible()
        assert len(cancels) == 6 and len(submits) == 3 and marker.read_text() == "11"
        assert not page.evaluate("violations") and not errors, errors
        print("PASS", lang, theme, "verifier preview", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", default="chromium", choices=["chrome", "msedge", "chromium"])
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=parser.parse_args().channel)
        for language in ("zh", "en"):
            for mode in ("light", "dark"):
                with tempfile.TemporaryDirectory(prefix="savalet-ui-") as directory:
                    check(browser, directory, language, mode)
        browser.close()
