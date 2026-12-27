"""Run after building app-web-console. No API key, external model or personal data needed."""
import argparse
import json
import os
import re
import runpy
import tempfile
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from types import SimpleNamespace

from playwright.sync_api import expect, sync_playwright

host = runpy.run_path(str(Path(__file__).with_name("background-progress.py")))
fixture, ROOT = host["fixture"], host["ROOT"]
MODEL = "synthetic-local"
MODELS = "/api/admin/models"
SAVE = MODELS + "/embedding"
PROBE = SAVE + "/test"
REVISION_FIELDS = {"mark_weights_changed", "weights_revision", "expected_weights_revision"}


@contextmanager
def model():
    probes = []

    class Vectors(BaseHTTPRequestHandler):
        def do_POST(self):
            assert self.path == "/v1/embeddings"
            assert self.headers.get("Authorization") is None
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            assert body["model"] == MODEL
            probes.append(body["input"])
            payload = b'{"data":[{"index":0,"embedding":[0.1,0.3,0.2]}]}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Vectors) as httpd:
        thread = Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{httpd.server_port}/v1", probes
        finally:
            httpd.shutdown()
            thread.join()


def exercise(browser, en, screenshots):
    lang, theme, font = ("en", "dark", "xl") if en else ("zh", "light", "md")
    errors = []
    state = SimpleNamespace(legacy=False, hold=False, held=[], saves=[], tests=[], fail_save=False, limited=False,
                            fail_refresh=False, stale=False)
    with fixture() as origin, model() as (endpoint, probes), browser.new_context(
        viewport={"width": 1260, "height": 920}, color_scheme=theme, service_workers="block"
    ) as ctx:
        def route(r):
            req = r.request
            if not req.url.startswith(origin + "/"):
                errors.append("Unexpected external request")
                return r.abort()
            path = req.url[len(origin):]
            if path == PROBE:
                data = req.post_data_json
                assert data["base_url"] == endpoint and data["model_id"] == MODEL
                state.tests.append(data)
                if state.legacy or state.hold:
                    # Old and delayed responses must not arm a later save.
                    result = dict(ok=True, dimensions=3, model_id=MODEL, protocol="openai", changes_index=True,
                                  test_token="synthetic", latency_ms=1)
                    if state.hold:
                        state.held.append((r, dict(result, weights_revision="a"*32)))
                        return
                    return r.fulfill(json=result)
            elif path == SAVE:
                state.saves.append(req.post_data_json)
                if state.stale:
                    return r.fulfill(status=409, json={"error": "EMBEDDING_TEST_STALE"})
                if state.fail_save:
                    return r.fulfill(status=503, json={"error": "TEST_SAVE_FAILURE"})
            elif path == MODELS and state.fail_refresh:
                return r.fulfill(status=503, json={"error": "TEST_REFRESH_FAILURE"})
            elif path == "/api/admin/knowledge" and state.limited:
                response = r.fetch()
                return r.fulfill(response=response, json={**response.json(), "can_manage_local": False})
            elif req.method != "GET" and ("scan" in path or "rebuild" in path or "embed" in path):
                errors.append("Unexpected indexing operation")
                return r.abort()
            r.continue_()

        ctx.route("**/*", route)
        ctx.add_init_script("""
        localStorage.setItem("savalet.lang", "%s");
        localStorage.setItem("savalet.theme", "%s");
        localStorage.setItem("savalet.font", "%s");
        window.violations = [];
        document.addEventListener("securitypolicyviolation", e => violations.push(e.violatedDirective));
        """ % (lang, theme, font))
        page = ctx.new_page()
        page.set_default_timeout(6000)
        page.on("pageerror", lambda err: errors.append(str(err)))
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" and
                "Failed to load resource" not in m.text else None)

        def boot():
            assert "content-security-policy" in page.goto(origin).headers
            page.wait_for_timeout(650)
            for label in ("Skip", "Skip intro", "跳过"):
                btn = page.get_by_text(label, exact=True).first
                if btn.is_visible():
                    btn.click()

        def saved():
            snapshot = ctx.request.get(origin + MODELS)
            assert snapshot.ok
            return snapshot.json()["embedding"]

        def open_form():
            page.keyboard.press("Control+,")
            page.locator(".v2-modal-tab").filter(has_text="Models & RAG" if en else "模型与 RAG").first.click()
            tabs.nth(1).click()
            expect(form).to_be_visible()

        def shot(label):
            if screenshots:
                page.wait_for_timeout(160)
                page.screenshot(path=ROOT / f"weights-{lang}-{theme}-{font}-{label}.png")

        def configure():
            service.select_option("custom")
            url.fill(endpoint)
            form.locator(".v2-provider-options input[type=text]").fill("Test service")
            model_input.fill(MODEL)
            expect(mark).to_have_count(0)

        def test_ok():
            probe.click()
            expect(form.locator(".v2-mc-banner.ok")).to_be_visible()
            expect(commit).to_be_enabled()

        def apply():
            with page.expect_response(lambda r: r.url == origin + SAVE and r.request.method == "PUT") as event:
                commit.click()
            return event.value.status

        def basic_save():
            test_ok()
            assert not (state.tests[-1].keys() & REVISION_FIELDS)
            assert apply() == 200
            expect(mark).to_be_visible()
            expect(mark).not_to_be_checked()
            expect(commit).to_be_disabled()
            assert not (state.saves[-1].keys() & REVISION_FIELDS)

        tabs = page.locator(".v2-mc-subtab")
        form = page.locator(".mc-embed-form")
        service = form.locator("select").first
        url = form.locator("input[type=url]")
        model_input = form.locator(".v2-model-directory input").first
        mark = form.locator(".mc-weight-change input")
        warning = form.locator("#mc-weight-impact")
        probe = form.locator(".v2-mc-form-actions .v2-btn-quiet")
        commit = form.locator(".v2-mc-primary")
        error = form.locator(".v2-mc-banner.err")
        dialog = page.locator("dialog.sv-removal")

        boot()
        open_form()
        configure()
        basic_save()
        assert saved()["model_id"] == MODEL and not saved().get("weights_revision")
        assert len(probes) == 1
        test_ok()
        mark.focus()
        mark.press("Space")
        expect(commit).to_be_disabled()
        expect(warning).to_be_visible()
        expect(warning).to_contain_text("Keyword search" if en else "关键词")
        expect(warning).to_contain_text("charge" if en else "收费")
        expect(warning).to_contain_text("manually" if en else "手动")
        if screenshots:
            page.wait_for_timeout(2200)
        shot("mark")
        page.set_viewport_size({"width": 395, "height": 810})
        commit.scroll_into_view_if_needed()
        page.wait_for_timeout(240)
        for area in (form, page.locator(".v2-modal-body")):
            assert not area.evaluate("e => e.scrollWidth > e.clientWidth + 1"), "horizontal overflow"
        shot("narrow")
        page.set_viewport_size({"width": 1260, "height": 920})
        tabs.first.click()
        tabs.nth(1).click()
        expect(mark).to_be_checked()
        page.keyboard.press("Escape")
        expect(dialog).to_be_visible()
        page.keyboard.press("Escape")
        expect(mark).to_be_checked()
        page.keyboard.press("Escape")
        dialog.locator("button").last.click()
        expect(form).to_be_hidden()
        open_form()
        expect(mark).not_to_be_checked()
        assert len(state.saves) == 1

        mark.check()
        url.fill(endpoint + "/other")
        expect(mark).to_have_count(0)
        url.fill(endpoint)
        expect(mark).not_to_be_checked()
        mark.check()
        test_ok()
        form.locator(".v2-provider-options input[type=text]").fill("Test service 2")
        expect(commit).to_be_disabled()
        expect(mark).to_be_checked()
        state.hold = True
        probe.click()
        page.wait_for_timeout(200)
        old, result = state.held.pop()
        state.hold = False
        mark.uncheck()
        old.fulfill(json=result)
        page.wait_for_timeout(220)
        expect(commit).to_be_disabled()
        expect(warning).to_have_count(0)
        mark.check()
        state.legacy = True
        probe.click()
        expect(error).to_contain_text("new revision" if en else "权重版本")
        expect(commit).to_be_disabled()
        state.legacy = False
        test_ok()
        assert state.tests[-1]["mark_weights_changed"] and state.tests[-1]["expected_weights_revision"] is None
        assert "weights_revision" not in state.tests[-1]
        state.fail_save = True
        assert apply() == 503
        expect(error).to_be_visible()
        expect(commit).to_be_disabled()
        expect(mark).to_be_checked()
        assert "weights_revision" not in saved()
        state.fail_save = False

        # An expired token can have an unchanged registry. Explicit refresh must still work.
        test_ok()
        state.stale = True
        assert apply() == 409
        state.stale = False
        error.locator("button").click()
        expect(dialog).to_be_visible()
        page.keyboard.press("Escape")
        expect(mark).to_be_checked()
        state.fail_refresh = True
        error.locator("button").click()
        dialog.locator("button").last.click()
        expect(error).to_contain_text("Refresh failed" if en else "刷新失败")
        expect(mark).to_be_checked()
        expect(form.locator(".v2-provider-options input[type=text]")).to_have_value("Test service 2")
        state.fail_refresh = False
        error.locator("button").click()
        dialog.locator("button").last.click()
        expect(error).to_have_count(0)
        expect(mark).not_to_be_checked()
        expect(form.locator(".v2-provider-options input[type=text]")).to_have_value("Test service")
        mark.check()

        # The local service rotates the revision in a separate request before this save.
        test_ok()
        before_conflict = len(probes)
        headers = {"Origin": origin, "Referer": origin + "/"}
        other = ctx.request.post(origin + PROBE, data=state.tests[-1], headers=headers)
        assert other.ok, other.status
        reply = other.json()
        assert reply["changes_index"] is True
        accepted = ctx.request.put(origin + SAVE, data=dict(state.tests[-1], provider_name="Test service",
                                   weights_revision=reply["weights_revision"], test_token=reply["test_token"]), headers=headers)
        assert accepted.ok, accepted.status
        assert apply() == 409
        expect(error).to_contain_text("Refresh" if en else "刷新")
        expect(commit).to_be_disabled()
        assert saved()["weights_revision"] == reply["weights_revision"]
        assert len(probes) == before_conflict + 1
        error.locator("button").click()
        expect(dialog).to_be_visible()
        dialog.locator("button").last.click()
        expect(mark).not_to_be_checked()
        expect(error).to_have_count(0)
        mark.check()
        test_ok()
        assert state.tests[-1]["expected_weights_revision"] == reply["weights_revision"]
        before_apply = len(probes)
        assert apply() == 200
        expect(mark).not_to_be_checked()
        expect(commit).to_be_disabled()
        chosen = state.saves[-1]
        assert chosen["mark_weights_changed"] and chosen["expected_weights_revision"] == reply["weights_revision"]
        revision = saved()["weights_revision"]
        assert re.fullmatch("[0-9a-f]{32}", revision)
        assert chosen["weights_revision"] == revision != reply["weights_revision"] and chosen["test_token"]
        assert len(probes) == before_apply
        assert not page.evaluate("violations")
        boot()
        open_form()
        expect(mark).not_to_be_checked()
        assert saved()["weights_revision"] == revision
        basic_save()
        assert saved()["weights_revision"] == revision

        # Turn off vector search and restore the same model without rotating its revision again.
        service.select_option("仅关键词检索")
        expect(mark).to_have_count(0)
        assert apply() == 200
        expect(probe).to_have_count(0)
        assert saved()["protocol"] == "disabled"
        configure()
        basic_save()
        assert saved()["weights_revision"] == revision
        assert not page.evaluate("violations")
        state.limited = True
        boot()
        open_form()
        expect(model_input).to_have_value(MODEL)
        expect(mark).to_have_count(0)
        assert all(v == "savalet embedding connectivity test" or v == ["savalet embedding connectivity test"] for v in probes)
        assert not page.evaluate("violations") and not errors, errors
        print("PASS", lang, theme, font, "loopback model tests", len(probes), "no index rebuild", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", default="msedge")
    parser.add_argument("--screenshots", action="store_true")
    args = parser.parse_args()
    ROOT.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(prefix="weights-", dir=ROOT) as tmp:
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
