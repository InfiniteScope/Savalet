"""Exercise the folder-import policy against an isolated server and mock daemon."""
import argparse
from pathlib import Path
import runpy
import tempfile

from playwright.sync_api import sync_playwright, expect

smoke = runpy.run_path(str(Path(__file__).with_name("interaction-smoke.py")))


def check(browser, lang, theme, width):
    en = lang == "en"
    with tempfile.TemporaryDirectory(prefix="savalet-ui-") as home, smoke["isolated_server"](home) as origin:
        folder = Path(home) / "Research"
        folder.mkdir()
        paper = folder / "paper.md"
        paper.write_text("# Sample", encoding="utf8")
        errors = []
        requests = []
        context = browser.new_context(viewport={"width": width, "height": 850}, color_scheme=theme)
        page = context.new_page()
        page.set_default_timeout(5000)
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("console", lambda event: errors.append(event.text) if event.type == "error" and "503" not in event.text else None)
        page.add_init_script(f"localStorage.setItem('savalet.theme','{theme}');localStorage.setItem('savalet.lang','{lang}');"
                             "window.violations=[];document.addEventListener('securitypolicyviolation',e=>violations.push(e.violatedDirective));")

        def intercept(route):
            if route.request.method == "POST":
                requests.append(route.request.post_data_json)
                if len(requests) == 1:
                    return route.fulfill(status=503, json={"error": "WORKSPACE_REGISTER_FAILED"})
            route.continue_()

        page.route("**/api/admin/partitions", intercept)
        assert "content-security-policy" in page.goto(origin).headers
        page.locator(".gs-dialog .gs-skip").click()
        panel = page.locator("#sv-tab-knowledge")
        def open_panel():
            toggle = page.locator('button[aria-controls="sv-right-rail"]')
            expect(toggle).to_be_visible()
            if toggle.get_attribute("aria-expanded") == "false":
                toggle.click()
            panel.click()

        open_panel()
        preview = page.locator(".korg-import-card")
        deferred = preview.locator('input[value="on_demand"]')
        confirm = preview.locator('button[type="submit"]')

        def prepare(path):
            if not page.locator("#manual-dir-path").is_visible():
                page.locator(".korg-controls").get_by_role("button", name="Paste Path" if en else "粘贴路径").click()
            page.locator("#manual-dir-path").fill(str(path))
            page.locator("#manual-dir-path").press("Enter")
            expect(preview).to_be_visible()
            expect(preview.locator('input[value="skip_large"]')).to_be_checked()
            deferred.press("Space")
            expect(deferred).to_be_checked()
            expect(preview.locator(".import-write-check input")).not_to_be_checked()
            assert preview.evaluate("node => node.scrollWidth <= node.clientWidth + 1")
            expect(confirm).to_have_text("Register folder" if en else "确认登记目录")

        prepare(folder)
        preview.locator(".korg-import-close").click()
        expect(preview).not_to_be_visible()
        assert not requests
        prepare(folder)
        confirm.press("Enter")
        expect(preview.locator('[role="alert"]')).to_be_visible()
        expect(deferred).to_be_checked()
        confirm.click()
        expect(preview).not_to_be_visible()
        assert len(requests) == 2
        assert all(r["embedding_policy"] == "on_demand" and not r["allow_owner_write"]
                   and not r["confirm_large_file_embedding"] for r in requests)
        label = "Read on demand" if en else "按需读取"
        card = page.locator(".korg-open").filter(has_text="Research")
        expect(card).to_contain_text(label)
        assert not page.evaluate("violations")
        page.reload()
        open_panel()
        expect(card).to_contain_text(label)
        card.press("Enter")
        page.locator(".sv-folder-access .korg-rag-toggle").click()
        expect(page.locator(".sv-folder-source")).to_contain_text("default_depth")
        expect(page.locator(".sv-folder-source")).to_contain_text("metadata")
        profile = page.request.get(origin + "/api/admin/knowledge").json()
        registered = next(p for p in profile["partitions"] if p["name"] == "Research")
        assert registered["roots"][0]["default_depth"] == "catalog-only"
        assert not registered["roots"][0]["allow_owner_write"]
        assert paper.read_text(encoding="utf8") == "# Sample"
        assert not page.evaluate("violations") and not errors, errors
        context.close()
        print(lang, theme, width, "passed", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--channel")
    args = parser.parse_args()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=args.channel)
        for lang, theme, width in [("zh", "light", 1440), ("en", "dark", 420),
                                   ("zh", "dark", 420), ("en", "light", 1440)]:
            check(browser, lang, theme, width)
        browser.close()
