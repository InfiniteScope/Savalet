"""Exercise desktop phone pairing in an isolated home. Only allow loopback listeners."""
import argparse
import hashlib
import json
import runpy
import ssl
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPSConnection
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

isolated_server = runpy.run_path(str(Path(__file__).with_name("interaction-smoke.py")))["isolated_server"]


def check_loopback(browser):
    """Real desktop owner and HTTPS service. Replace only the network picker and clipboard."""
    with tempfile.TemporaryDirectory(prefix="savalet-ui-") as home, isolated_server(home) as origin, \
            browser.new_context(viewport={"width": 1360, "height": 900}, service_workers="block") as ctx:
        path = origin + "/api/admin/mobile-pairing"
        errors = []

        def intercept(route):
            req = route.request
            if not req.url.startswith(origin + "/"):
                errors.append("Unexpected external request")
                return route.abort()
            if req.url == path and req.method == "POST" and req.post_data_json.get("host", "127.0.0.1") != "127.0.0.1":
                errors.append("Only loopback allowed")
                return route.abort()
            route.continue_()

        ctx.route("**/*", intercept)
        page = ctx.new_page()
        page.set_default_timeout(9000)
        page.on("pageerror", lambda error: errors.append(str(error)))
        # Preserve real browser same-origin headers and HttpOnly cookies.
        page.add_init_script("""localStorage.setItem('savalet.lang','en');
            Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{window.copied=value}}});
            const parse=Response.prototype.json;
            Response.prototype.json=async function(...args) {
              const body=await parse.apply(this,args);
              if(this.url===location.origin+'/api/admin/mobile-pairing' && this.ok) body.hosts=['127.0.0.1'];
              return body;
            };""")
        assert "content-security-policy" in page.goto(origin).headers
        page.wait_for_timeout(950)
        for text in ["Skip", "Skip intro"]:
            skip = page.get_by_text(text, exact=True).first
            if skip.is_visible():
                skip.click()
        page.locator("button.v2-footer-settings-btn").click()
        page.locator(".v2-modal-tab").filter(has_text="Interop").first.click()
        page.locator(".v2-interop-mode-card").filter(has_text="Pair a phone").click()
        panel = page.locator(".sv-phone")
        button = lambda text: panel.get_by_role("button", name=text, exact=True)
        expect(panel.get_by_role("combobox")).to_have_value("127.0.0.1")
        button("Start sharing").click()
        expect(panel.get_by_role("img")).to_be_visible()
        button("Copy key").click()
        expect(button("Key copied")).to_be_visible()
        address, pin, code = page.evaluate("window.copied").split("|")
        assert address.startswith("https://127.0.0.1:")
        expect(panel.locator(".sv-phone-active")).to_contain_text(address + " · " + pin[:8] + "…" + pin[-8:])
        assert code not in page.locator("body").text_content()
        port = int(address.split(":")[-1])
        pem = ssl.get_server_certificate(("127.0.0.1", port), timeout=5)
        assert hashlib.sha256(ssl.PEM_cert_to_DER_cert(pem)).hexdigest() == pin
        tls = ssl.create_default_context(cadata=pem)

        def peer(endpoint, payload, token=None):
            conn = HTTPSConnection("127.0.0.1", port, context=tls, timeout=10)
            headers = {"content-type": "application/json"}
            if token:
                headers["authorization"] = "Bearer " + token
            try:
                conn.request("POST", "/api/mobile/" + endpoint, json.dumps(payload), headers)
                response = conn.getresponse()
                return response.status, json.loads(response.read())
            finally:
                conn.close()

        with ThreadPoolExecutor(max_workers=1) as executor:
            request = executor.submit(peer, "pair", dict(code=code, deviceName="Test phone"))
            expect(panel).to_contain_text("Test phone")
            panel.get_by_role("checkbox").first.check()
            button("Approve pairing").click()
            status, grant = request.result()
            assert status == 200 and grant["access"] == "append" and not grant["chat"]
        token = grant["token"]
        note = dict(id="a", createdAt="2026-01-01T01:00:00.000Z", text="Synthetic loopback note")
        assert peer("sync", dict(cursor=0, changes=[note]), token)[0] == 200
        panel.locator("summary").click()
        expect(panel.locator("article")).to_contain_text(note["text"])
        for action in ["Revoke", "Stop sharing"]:
            button(action).click()
            page.locator("dialog.sv-removal").get_by_role("button").last.click()
            expect(button(action)).to_have_count(0)
            if action == "Revoke":
                assert peer("sync", dict(cursor=0, changes=[]), token)[0] == 401
        expect(button("Start sharing")).to_be_visible()
        assert not errors, errors
        print("PASS loopback pairing, note, revoke, stop", flush=True)


def check(browser, lang, theme, width):
    t = lambda zh, en: zh if lang == "zh" else en
    errors, reads, writes, held, note_reads = [], [], [], [], []
    local = True
    state = dict(hosts=[], running=False, devices=[], chatTarget=None)
    target = "Example model · host.invalid"
    expires = int(time.time() * 1000) + 300000
    notes = [dict(id="a", createdAt="2026-01-01T01:00:00Z", text="<img src=x> " + "a" * 200)]
    with tempfile.TemporaryDirectory(prefix="savalet-ui-") as home, isolated_server(home) as origin, \
            browser.new_context(color_scheme=theme, viewport={"width": width, "height": 880}, service_workers="block") as ctx:
        path = origin + "/api/admin/mobile-pairing"

        def intercept(route):
            req = route.request
            if not req.url.startswith(origin + "/"):
                errors.append("Unexpected external request")
                return route.abort()
            if req.url == path + "?notes=1":
                assert local and req.method == "GET"
                note_reads.append(req)
                return route.fulfill(json={**state, "notes": notes})
            if req.url == path:
                assert local
                if req.method == "GET":
                    reads.append(req)
                    return route.fulfill(json=state)
                assert req.method == "POST"
                writes.append(req.post_data_json)
                held.append(route)
                return
            if not local and req.url == origin + "/api/admin/knowledge":
                response = route.fetch()
                return route.fulfill(response=response, json={**response.json(), "can_manage_local": False})
            route.continue_()

        ctx.route("**/*", intercept)
        page = ctx.new_page()
        page.set_default_timeout(6500)
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" and "403" not in msg.text
                and not ("409" in msg.text and msg.location.get("url") == path) else None)
        page.add_init_script(f"localStorage.setItem('savalet.theme','{theme}');localStorage.setItem('savalet.lang','{lang}');"
                             "window.violations=[];document.addEventListener('securitypolicyviolation',e=>violations.push(e.violatedDirective));"
                             "Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{"
                             "if (window.failCopy) throw new Error('denied');window.copied=value;}}});"
                             "document.execCommand=()=>{throw new Error('unsupported')};")
        panel = page.locator(".sv-phone")
        phone_tab = page.locator(".v2-interop-mode-card").filter(has_text=t("手机配对", "Pair a phone"))
        dialog = page.locator("dialog.sv-removal")
        button = lambda zh, en: panel.get_by_role("button", name=t(zh, en), exact=True)
        qr = panel.get_by_role("img")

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

        def verify():
            expect(panel).to_be_visible()
            assert panel.evaluate("p=>p.scrollWidth<=p.clientWidth+1 && p.closest('.v2-interop').scrollWidth<=p.closest('.v2-interop').clientWidth+1")
            assert "fake-invitation" not in page.evaluate("JSON.stringify([localStorage,sessionStorage])+document.body.textContent")
            assert not page.evaluate("violations") and not errors, errors

        def send(control, payload):
            if state["running"]:
                payload["sessionId"] = state["sessionId"]
            with page.expect_request(lambda req: req.url == path and req.method == "POST"):
                control.press("Enter")
            assert writes[-1] == payload and len(held) == 1, writes

        def ack(error=None):
            route = held.pop()
            if error:
                route.fulfill(status=409, json={"error": error})
            else:
                route.fulfill(json=state)

        load()
        assert not reads
        if width > 600:
            search = page.locator(".v2-modal-search-input")
            search.fill(t("二维码", "QR code"))
            expect(page.locator(".v2-option-link").first).to_contain_text(t("手机配对", "Pair a phone"))
            search.press("Enter")
        else:
            phone_tab.press("Enter")
        expect(panel).to_contain_text(t("未找到可用地址", "No usable address"))
        verify()
        state["hosts"] = ["192.0.2.11", "192.0.2.12"]
        button("刷新地址", "Refresh addresses").click()
        addresses = panel.get_by_role("combobox")
        expect(addresses).to_have_value(state["hosts"][0])
        addresses.select_option(state["hosts"][1])
        start = button("开启共享", "Start sharing")
        payload = dict(action="start", host=state["hosts"][1])
        send(start, payload)
        expect(start).to_be_disabled()
        start.evaluate("b=>b.click()")
        ack("MOBILE_START_FAILED")
        expect(panel.get_by_role("alert")).to_be_visible()
        button("重新获取状态", "Reload status").click()
        expect(addresses).to_have_value(state["hosts"][1])
        send(start, payload)
        state.update(running=True, sessionId="one", origin="https://192.0.2.12:1234",
                     invitation="fake-invitation", expiresAt=expires, qr=dict(size=17, path="M4 4h9v9h-9z"))
        ack()
        expect(qr).to_be_visible()
        assert qr.evaluate("e=>getComputedStyle(e).backgroundColor") == "rgb(255, 255, 255)"
        assert not note_reads
        verify()
        page.evaluate("window.failCopy=true")
        copy = button("复制密钥", "Copy key")
        copy.click()
        expect(panel.get_by_role("alert")).to_be_visible()
        expect(page.locator("textarea.v2-sr-copy-buffer")).to_have_count(0)
        page.evaluate("window.failCopy=false")
        copy.click()
        expect(button("已复制密钥", "Key copied")).to_be_visible()
        assert page.evaluate("window.copied") == state["invitation"]
        send(button("刷新邀请", "New invitation"), dict(action="refresh"))
        state.update(expiresAt=expires + 1000, invitation="fake-invitation-2")
        ack()
        expect(copy).to_be_visible()
        page.keyboard.press("Escape")
        expect(panel).to_have_count(0)
        assert writes[-1]["action"] == "refresh"
        if width > 600:
            before = len(reads)
            page.wait_for_timeout(2200)
            assert len(reads) == before
        show()
        phone_tab.click()
        expect(qr).to_be_visible()
        state.update(pending=dict(id="first", name="Example phone A"))
        deny = button("拒绝", "Deny")
        expect(deny).to_be_visible()
        expect(qr).to_have_count(0)
        append, chat = panel.get_by_role("checkbox").nth(0), panel.get_by_role("checkbox").nth(1)
        expect(append).not_to_be_checked()
        expect(chat).to_be_disabled()
        send(deny, dict(action="deny", id="first"))
        state.update(chatTarget=target, pending=dict(id="second", name="Example phone B"))
        ack()
        expect(chat).to_be_enabled()
        append.check()
        chat.check()
        verify()
        state.update(chatTarget="Changed model")
        expect(panel).to_contain_text("Changed model")
        expect(chat).not_to_be_checked()
        expect(append).not_to_be_checked()
        approve = button("批准配对", "Approve pairing")
        send(approve, dict(action="approve", id="second", access="read", chat=False))
        state.update(chatTarget=target, pending=dict(id="third", name="Example phone C"))
        ack("MOBILE_STALE")
        expect(panel.get_by_role("alert")).to_be_visible()
        button("重新获取状态", "Reload status").click()
        expect(panel).to_contain_text("Example phone C")
        append.check()
        chat.check()
        send(approve, dict(action="approve", id="third", access="append", chat=True, chatTarget=target))
        state["devices"] = [dict(**state.pop("pending"), expiresAt=expires, access="append", chat=True)]
        state.pop("invitation")
        state.pop("qr")
        ack()
        expect(panel).to_contain_text(t("允许对话", "Chat enabled"))
        assert not note_reads
        panel.locator("summary").click()
        expect(panel.locator("article")).to_contain_text(notes[0]["text"])
        expect(panel.locator("article img")).to_have_count(0)
        button("复制笔记", "Copy note").click()
        assert page.evaluate("window.copied") == notes[0]["text"]
        verify()
        notes.clear()
        button("刷新笔记", "Refresh notes").click()
        expect(panel).to_contain_text(t("暂无笔记", "No notes yet"))
        assert len(note_reads) == 2
        revoke = button("撤销授权", "Revoke")
        revoke.click()
        dialog.get_by_role("button").first.click()
        expect(dialog).to_have_count(0)
        revoke.click()
        send(dialog.get_by_role("button").last, dict(action="revoke", id="third"))
        state["devices"].clear()
        ack()
        expect(revoke).to_have_count(0)
        stop = button("停止共享", "Stop sharing")
        stop.click()
        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        stop.click()
        state.update(sessionId="two")
        expect(dialog).to_have_count(0)
        expect(panel.locator("details[open]")).to_have_count(0)
        stop.click()
        send(dialog.get_by_role("button").last, dict(action="stop"))
        state.update(running=False, sessionId=None)
        ack()
        expect(start).to_be_visible()
        expect(panel.locator("details")).to_have_count(0)
        verify()
        before = len(reads)
        if width < 600:
            page.wait_for_timeout(2200)
            assert len(reads) == before
        page.locator(".v2-interop-mode-card").nth(1).click()
        expect(page.locator(".v2-ctxpack-actions")).to_be_visible()
        local = False
        load()
        expect(phone_tab).to_have_count(0)
        assert len(reads) == before
        assert not page.evaluate("violations") and not errors, errors
        print("PASS", lang, theme, width, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", default="chromium", choices=["chrome", "msedge", "chromium"])
    parser.add_argument("--loopback-only", action="store_true")
    args = parser.parse_args()
    with sync_playwright() as driver:
        browser = driver.chromium.launch(channel=args.channel)
        check_loopback(browser)
        if not args.loopback_only:
            for language, mode, size in [("zh", "light", 1360), ("en", "dark", 390), ("zh", "dark", 390), ("en", "light", 1360)]:
                check(browser, language, mode, size)
        browser.close()
