"""Check settings localization after a WebUI build. Run with --channel msedge for Edge."""
import argparse
import runpy
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

isolated_server = runpy.run_path(str(Path(__file__).with_name("interaction-smoke.py")))["isolated_server"]


def check(page, lang):
    body = page.locator(".v2-modal-body")
    tab = page.locator(".v2-modal-tab-label")
    en = lang == "en"

    def verify(label):
        expect(body).to_be_visible()
        assert body.evaluate("el => el.scrollWidth <= el.clientWidth + 1"), label
        if en:
            # Structured metadata and the actual Markdown export must match their source.
            remnants = page.locator(".v2-modal-card").evaluate(r"""root => {
                const strings = [];
                for (const el of root.querySelectorAll("*")) {
                    if (el.closest(".log-meta-pre, .v2-ctxpack pre")) continue;
                    for (const text of el.childNodes) if (text.nodeType === 3) strings.push(text.textContent);
                    for (const attr of ["placeholder", "title", "aria-label", "aria-valuetext"])
                        strings.push(el.getAttribute(attr));
                }
                return strings.filter(text => text && /\p{Script=Han}/u.test(text));
            }""")
            assert not remnants, (label, remnants)

    expect(tab).to_have_count(13)
    for i, title in enumerate(tab.all_text_contents()):
        tab.nth(i).click()
        if i == 3:
            items = body.locator(".v2-mc-subtab")
            expect(items).to_have_count(5)
            for j in range(5):
                items.nth(j).click()
                if j == 1:
                    expect(body.locator(".mc-index .ghost-btn")).to_be_enabled()
                if j == 3:
                    body.locator(".v2-rag-collapse-btn").click()
                    expect(body).to_contain_text("MinerU")
                if j == 4:
                    body.locator(".v2-rt-toolbar-actions .v2-btn-quiet").last.click()
                    expect(body.locator(".v2-rt-params-card")).to_be_visible()
                    body.locator(".v2-rt-input").fill("synthetic query")
                    body.locator(".v2-rt-input").press("Enter")
                    expect(body.locator(".v2-rt-results-wrap")).to_be_visible()
                verify((title, j))
        elif i == 4:
            body.locator(".v2-harness-preview-toggle button").press("Enter")
            expect(body.locator(".v2-code-block")).to_contain_text("preferences" if en else "偏好")
        elif i == 5:
            expect(body).to_contain_text("Reasoning effort" if en else "推理深度")
        elif i == 6:
            expect(body.locator(".v2-plug-toggle").first).to_be_visible()
            for toggle in body.locator(".v2-plug-toggle").all():
                toggle.click()
        elif i == 7:
            body.locator(".v2-interop-mode-card").first.click()
            learning = body.locator(".agent-learning")
            learning.locator("summary").first.click()
            expect(learning.locator(".agent-learning-client").first).to_be_visible()
            verify("Local history")
            learning.locator(".agent-learning-modes button").last.click()
            verify("New prompts")
            learning.locator("summary").first.click()
            body.locator(".v2-agent-expand").click()
            body.locator(".v2-wizard-agent-card").filter(has_text="Codex").first.click()
            body.locator(".v2-wizard-controls .v2-btn-row button").first.click()
            expect(body.locator(".v2-wizard-preview")).to_be_visible()
            verify("Client preview")
            body.locator(".v2-interop-mode-card").nth(1).click()
            expect(body.locator(".v2-ctxpack-actions")).to_be_visible()
            verify("Export brief")
            body.locator(".v2-interop-mode-card").nth(2).click()
            for method in body.locator(".v2-interop-tabs").first.locator("button").all():
                method.click()
                verify("Manual setup")
        elif i == 9:
            expect(body.locator(".v2-st-detail-row").first).to_be_visible()
            body.locator(".v2-notes-actions button").nth(1).click()
            pills = body.locator(".v2-transfer .v2-seg-pill")
            expect(pills).to_have_count(3)
            for pill in pills.all():
                pill.click()
                verify("Transfer")
        elif i == 10:
            expect(body.locator(".log-card").first).to_be_visible()
            verify("Diagnostic messages")
            body.locator('input[type="search"]').fill("no-matching-event")
            expect(body.locator(".drawer-empty")).to_be_visible()
        elif i == 11:
            expect(body.locator(".sv-help-title").first).to_be_visible()
            for topic in body.locator(".sv-help-title").all():
                if topic.get_attribute("aria-expanded") != "true":
                    topic.press("Enter")
                verify("Help")
        verify(title)
        for width in (700, 420):
            page.set_viewport_size({"width": width, "height": 790})
            verify((title, width))
        page.set_viewport_size({"width": 1360, "height": 900})
    search = page.locator(".v2-modal-search-input")
    search.fill("Local history" if en else "本机记录")
    expect(page.locator(".v2-option-link").first).to_contain_text("Local clients" if en else "本机接入")
    search.press("Enter")
    expect(body.locator(".agent-learning")).to_be_visible()


def exercise(browser, theme):
    errors = []
    with tempfile.TemporaryDirectory(prefix="savalet-ui-") as home, browser.new_context(
            color_scheme=theme, viewport={"width": 1360, "height": 900}, service_workers="block") as context:
        Path(home, "data").mkdir()
        with isolated_server(home) as origin:
            registry = context.request.get(origin + "/api/admin/models").json()

            def intercept(route):
                url = route.request.url
                if not url.startswith(origin + "/"):
                    errors.append("Unexpected external request")
                    return route.abort()
                if url == origin + "/api/admin/models/embedding/status":
                    return route.fulfill(json=dict(updated_at=registry["embedding"]["updated_at"],
                                                   applied=True, mode="disabled", workspaces=[]))
                route.continue_()

            context.route("**/*", intercept)
            page = context.new_page()
            page.set_default_timeout(6000)
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
            page.add_init_script("window.violations=[];document.addEventListener('securitypolicyviolation',e=>violations.push(e.violatedDirective));")
            assert "content-security-policy" in page.goto(origin).headers
            page.wait_for_timeout(950)
            for label in ("跳过", "Skip", "Skip intro"):
                button = page.get_by_text(label, exact=True).first
                if button.is_visible():
                    button.click()
            page.locator("button.v2-footer-settings-btn").click()
            for language in ("en", "zh"):
                page.locator(".v2-modal-tab-label").nth(1).click()
                large = (theme == "dark") == (language == "en")
                page.locator('[data-setting="font"]').get_by_role("button", name="125%" if large else "100%").click()
                expect(page.locator("html")).to_have_attribute("data-font", "xl" if large else "md")
                page.locator('[data-setting="language"] button').nth(int(language == "en")).click()
                expect(page.locator("html")).to_have_attribute("lang", "en" if language == "en" else "zh-CN")
                check(page, language)
                assert not page.evaluate("window.violations")
            assert not errors, errors


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", default="chromium", choices=["chrome", "msedge", "chromium"])
    with sync_playwright() as driver:
        browser = driver.chromium.launch(channel=parser.parse_args().channel)
        for theme in ("light", "dark"):
            exercise(browser, theme)
            print("PASS", theme, "English and Chinese settings", flush=True)
        browser.close()
