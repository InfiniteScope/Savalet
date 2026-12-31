"""Exercise desktop phone pairing in an isolated home. Only allow loopback listeners."""
import argparse
import hashlib
import json
import runpy
import ssl
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.client import HTTPSConnection
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

isolated_server = runpy.run_path(str(Path(__file__).with_name("interaction-smoke.py")))["isolated_server"]


@contextmanager
def knowledge_fixture():
    with tempfile.TemporaryDirectory(prefix="savalet-ui-") as home:
        folders, files, evidence = [], [], []
        for name in ["Studio", "Archive"]:
            path = Path(home, name)
            path.mkdir()
            workspace = "ws_" + name.lower()
            visibility = "ws:" + name.lower()
            doc = "d_" + name.lower()
            version = "1" * 64
            folders.append(dict(id=workspace, visibility=visibility, name=name, path=str(path), allow_owner_write=False))
            files.append(dict(workspace_id=workspace, visibility=visibility, rel_path="sample.md", doc_id=doc,
                              mime="text/markdown", file_id="f_" + doc, content_hash=version, size_bytes=256,
                              processing_depth="deep-index", index_state="indexed", indexed_at=None, source_updated_at=None))
            evidence.append(dict(evidence_id="ev_" + doc, doc_id=doc, source_id=workspace, source_type="note",
                                 title="sample.md", text=name + " sample", content_version=version, visibility=visibility,
                                 locator=dict(workspace_id=workspace, path="sample.md", start_line=1, end_line=1)))
        fixture = dict(workspaces=folders, ipc=dict(files=files, evidences=evidence))
        Path(home, "atlas-fixture.json").write_text(json.dumps(fixture), encoding="utf8")
        with isolated_server(home) as origin:
            yield origin


def check_loopback(browser):
    """Real desktop owner and HTTPS service. Replace only the network picker and clipboard."""
    with knowledge_fixture() as origin, \
            browser.new_context(viewport={"width": 1360, "height": 900}, service_workers="block") as ctx:
        path = origin + "/api/admin/mobile-pairing"
        errors = []

        def intercept(route):
            req = route.request
            if not req.url.startswith(origin + "/"):
                errors.append("Unexpected external request")
                return route.abort()
            if req.url == path and req.method == "POST" and req.post_data_json.get("action") == "start" and \
                    req.post_data_json not in [dict(action="start", host="127.0.0.1", relay=False),
                                               dict(action="start", host="127.0.0.1", relay=False, remember=True)]:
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
        panel.locator(".sv-phone-network summary").click()
        expect(panel.get_by_role("combobox")).to_have_value("auto")
        panel.get_by_role("combobox").select_option("127.0.0.1")
        button("Start sharing · Once").click()
        expect(panel.get_by_role("img")).to_be_visible()
        button("Copy key").click()
        expect(button("Key copied")).to_be_visible()
        address, pin, code = page.evaluate("window.copied").split("|")
        assert address.startswith("https://127.0.0.1:")
        expect(panel.locator(".sv-phone-pin")).to_contain_text(address + " · Fingerprint " + pin[:8] + "…" + pin[-8:])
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
            library = panel.locator(".sv-phone-library")
            expect(library.locator("summary")).to_contain_text("Off")
            library.locator("summary").press("Enter")
            studio = library.get_by_role("checkbox", name="Studio")
            archive = library.get_by_role("checkbox", name="Archive")
            expect(studio).not_to_be_checked()
            expect(archive).not_to_be_checked()
            studio.check()
            button("Approve pairing").click()
            status, grant = request.result()
            assert status == 200 and grant["access"] == "append" and not grant["chat"]
        token = grant["token"]
        expect(panel).to_contain_text("Approved, waiting for the phone")
        note = dict(id="a", createdAt="2026-01-01T01:00:00.000Z", text="Synthetic loopback note")
        assert peer("sync", dict(cursor=0, changes=[note]), token)[0] == 200
        expect(panel).to_contain_text("Confirmed by phone")
        expect(panel).to_contain_text("Last contact")
        expect(library.locator("summary")).to_contain_text("1 selected")
        status, scope = peer("knowledge", dict(op="list"), token)
        assert status == 200 and [ws["name"] for ws in scope["workspaces"]] == ["Studio"], scope
        handle = scope["workspaces"][0]["id"]
        read = dict(op="read", workspaceId=handle, docId="d_studio")
        assert peer("knowledge", read, token)[1]["text"] == "Studio sample"
        library.locator("summary").click()
        expect(studio).to_be_checked()
        expect(archive).not_to_be_checked()
        button("Clear selection").click()
        expect(library).to_contain_text("Unsaved")
        assert peer("knowledge", read, token)[0] == 200
        button("Save access").click()
        expect(library).to_contain_text("Device access saved")
        assert peer("knowledge", read, token)[0] == 403
        # Public cached feed entries require a separate, revocable grant.
        feed = panel.get_by_role("checkbox", name="Discovery feed", exact=True)
        assert peer("digest", {}, token)[0] == 403
        feed.check()
        assert peer("digest", {}, token)[0] == 403
        button("Save access").click()
        expect(library).to_contain_text("Device access saved")
        assert peer("digest", {"query": "private"}, token)[0] == 400
        status, snapshot = peer("digest", {}, token)
        assert status == 200 and snapshot["items"] == []
        assert peer("digest", {}, token)[0] == 429
        feed.uncheck()
        button("Save access").click()
        expect(library).to_contain_text("Device access saved")
        assert peer("digest", {}, token)[0] == 403
        # Grant the profile independently after the library has been revoked.
        # Use only the throw-away owner and this loopback pairing.
        check_profile = lambda body: peer("profile", body, token)
        query = dict(op="list", status="draft")
        assert check_profile(query)[0] == 403
        access = panel.get_by_role("checkbox", name="Personal profile", exact=True)
        access.check()
        expect(library).to_contain_text("Unsaved")
        assert check_profile(query)[0] == 403
        button("Save access").click()
        expect(library).to_contain_text("Device access saved")
        assert peer("knowledge", read, token)[0] == 403
        assert check_profile(query) == (200, dict(active=0, drafts=0, entries=[]))
        suggestion = dict(op="propose", category="interest", value="I like street photography.")
        assert check_profile(suggestion) == (200, {"ok": True})
        draft, = check_profile(query)[1]["entries"]
        assert draft["value"] == suggestion["value"] and draft["status"] == "draft"
        assert "evidence" not in draft and not check_profile(dict(op="list"))[1]["entries"]
        assert check_profile(dict(op="withdraw", id=draft["id"], version=draft["version"]))[0] == 200
        assert not check_profile(query)[1]["entries"]
        access.uncheck()
        button("Save access").click()
        expect(library).to_contain_text("Device access saved")
        assert check_profile(suggestion)[0] == 403
        assert peer("sync", dict(cursor=0, changes=[]), token)[0] == 200
        panel.locator("details.sv-phone-device > summary").click()
        expect(panel.locator("article")).to_contain_text(note["text"])
        for action in ["Revoke", "Stop sharing"]:
            button(action).click()
            page.locator("dialog.sv-removal").get_by_role("button").last.click()
            expect(button(action)).to_have_count(0)
            if action == "Revoke":
                assert peer("sync", dict(cursor=0, changes=[]), token)[0] == 401
        expect(button("Start sharing · Once")).to_be_visible()
        panel.locator(".sv-phone-network summary").click()
        panel.get_by_role("combobox").select_option("127.0.0.1")
        button("Enable & remember devices").click()
        expect(panel.get_by_role("img")).to_be_visible()
        for step in ["Pause connections", "Resume connections", "Pause connections", "Forget all devices"]:
            button(step).click()
            if step != "Resume connections":
                page.locator("dialog.sv-removal").get_by_role("button").last.click()
            expect(button(step)).to_have_count(0)
        expect(button("Enable & remember devices")).to_be_visible()
        assert not errors, errors
        print("PASS loopback pairing, scoped library, profile access and withdrawal, note, revoke, stop", flush=True)


def check(browser, lang, theme, width):
    t = lambda zh, en: zh if lang == "zh" else en
    errors, reads, writes, held, note_reads = [], [], [], [], []
    local = True
    state = dict(hosts=[], running=False, devices=[], chatTarget=None, relayAvailable=False)
    target = "Example model · host.invalid"
    expires = int(time.time() * 1000) + 300000
    notes = [dict(id="a", createdAt="2026-01-01T01:00:00Z", text="<img src=x> " + "a" * 200)]
    transfers = []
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
                return route.fulfill(json={**state, "notes": notes, "transfers": transfers})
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
        expect(panel).to_contain_text(t("未找到可用地址", "No local address"))
        relay = panel.get_by_role("checkbox")
        expect(relay).to_be_disabled()
        expect(relay).not_to_be_checked()
        expect(panel.get_by_role("link")).to_have_attribute("href", "https://github.com/InfiniteScope/Savalet/blob/main/docs/mobile-relay.md")
        start = button("开启共享", "Start sharing")
        expect(start).to_be_disabled()
        verify()
        state["hosts"] = ["192.0.2.11", "192.0.2.12"]
        advanced = panel.locator(".sv-phone-network summary")
        advanced.click()
        button("刷新地址", "Refresh addresses").click()
        addresses = panel.get_by_role("combobox")
        expect(addresses).to_have_value("auto")
        expect(start).to_be_enabled()
        addresses.select_option(state["hosts"][1])
        send(start, dict(action="start", host=state["hosts"][1], relay=False))
        expect(start).to_be_disabled()
        start.evaluate("b=>b.click()")
        ack("MOBILE_START_FAILED")
        expect(panel.get_by_role("alert")).to_be_visible()
        button("重新获取状态", "Reload status").click()
        expect(addresses).to_have_count(0)
        send(start, dict(action="start", host="auto", relay=False))
        origin1 = "https://192.0.2.11:1234"
        pin = "aa" * 32
        invite = f"sv3|{origin1},https://192.0.2.12:5678|{pin}|fake-invitation|"
        state.update(running=True, sessionId="one", origin=origin1,
                     invitation=invite, expiresAt=expires, qr=dict(size=17, path="M4 4h9v9h-9z"))
        ack()
        expect(qr).to_be_visible()
        expect(panel).to_contain_text(t("等待手机扫码", "Waiting for a scan"))
        expect(panel.locator(".sv-phone-pin")).to_contain_text(t("仅直连", "Direct only"))
        expect(panel.locator(".sv-phone-pin")).to_contain_text("aaaaaaaa…aaaaaaaa")
        assert qr.evaluate("e=>getComputedStyle(e).backgroundColor") == "rgb(255, 255, 255)"
        assert qr.evaluate("e=>e.clientWidth % e.viewBox.baseVal.width === 0")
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
        folders = [dict(id=str(i), name="Book " + str(i)) for i in range(8)]
        folders[1]["writable"] = True
        folders.append(dict(id="long", name="A" * 160))
        state.update(pending=dict(id="first", name="Example phone A"), knowledgeWorkspaces=folders)
        deny = button("拒绝", "Deny")
        expect(deny).to_be_visible()
        expect(qr).to_have_count(0)
        append, chat = panel.get_by_role("checkbox").nth(0), panel.get_by_role("checkbox").nth(1)
        expect(append).not_to_be_checked()
        expect(chat).to_be_disabled()
        tool = panel.get_by_role("checkbox", name=t("Agent 工具", "Agent tools"), exact=True)
        profile = panel.get_by_role("checkbox", name=t("用户画像", "Personal profile"), exact=True)
        upload = panel.get_by_role("checkbox", name=t("手机入库", "Library submissions"), exact=True)
        expect(tool).to_be_disabled()
        expect(profile).not_to_be_checked()
        expect(upload).to_be_disabled()
        send(deny, dict(action="deny", id="first"))
        state.update(chatTarget=target, pending=dict(id="second", name="Example phone B"))
        ack()
        expect(chat).to_be_enabled()
        quick = panel.get_by_role("button", name=t("选中全部现有目录并开启知识库对话", "Select current folders and enable library chat"))
        quick.click()
        expect(chat).to_be_checked()
        expect(panel.get_by_role("checkbox", name=t("手机对话默认检索这些目录", "Search these folders by default"))).to_be_checked()
        expect(append).not_to_be_checked()
        expect(profile).not_to_be_checked()
        expect(tool).not_to_be_checked()
        expect(upload).not_to_be_checked()
        expect(panel.locator(".sv-phone-library summary")).to_contain_text(str(len(folders)))
        verify()
        append.check()
        chat.check()
        tool.check()
        chat.uncheck()
        expect(tool).not_to_be_checked()
        chat.check()
        profile.check()
        verify()
        state.update(chatTarget="Changed model")
        expect(panel).to_contain_text("Changed model")
        expect(chat).not_to_be_checked()
        expect(profile).not_to_be_checked()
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
        library = panel.locator(".sv-phone-library")
        library.locator("summary").click()
        verify()
        query = library.get_by_role("searchbox")
        query.fill("not found")
        expect(library).to_contain_text(t("没有匹配", "No matching"))
        query.fill("Book 1")
        book = library.get_by_role("checkbox", name="Book 1")
        book.press("Space")
        expect(library).to_contain_text(t("所选模型", "selected chat model"))
        tool.check()
        profile.check()
        upload.check()
        permissions = dict(agent=True, profile=True, upload=True)
        send(approve, dict(action="approve", id="third", access="append", chat=True, chatTarget=target, knowledgeIds=["1"], **permissions))
        state["devices"] = [dict(**state.pop("pending"), expiresAt=expires, access="append", chat=True, knowledgeIds=["1"], **permissions)]
        state.pop("invitation")
        state.pop("qr")
        ack()
        expect(panel).to_contain_text(t("允许对话", "Chat enabled"))
        expect(panel).to_contain_text(t("等待手机确认", "waiting for the phone"))
        expect(panel).not_to_contain_text(t("手机已确认", "Confirmed by phone"))
        state["devices"][0].update(confirmed=True, lastSeenAt=expires - 300000, transport="direct")
        expect(panel).to_contain_text(t("手机已确认", "Confirmed by phone"))
        expect(panel).to_contain_text(t("上次通信", "Last contact"))
        assert not note_reads
        library.locator("summary").click()
        expect(book).to_be_checked()
        expect(tool).to_be_checked()
        expect(profile).to_be_checked()
        expect(upload).to_be_checked()
        book.uncheck()
        expect(upload).not_to_be_checked()
        expect(upload).to_be_disabled()
        page.locator(".v2-interop-mode-card").nth(1).click()
        expect(dialog).to_contain_text(t("未保存", "unsaved changes"))
        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        expect(book).not_to_be_checked()
        button("取消", "Cancel").click()
        expect(book).to_be_checked()
        expect(upload).to_be_checked()
        book.uncheck()
        save = button("保存授权", "Save access")
        send(save, dict(action="knowledge", id="third", knowledgeIds=[], agent=True, profile=True, upload=False))
        expect(save).to_be_disabled()
        ack("MOBILE_KNOWLEDGE_CHANGED")
        expect(panel.get_by_role("alert")).to_contain_text(t("目录范围已变化", "folder selection changed"))
        button("重新获取状态", "Reload status").click()
        library.locator("summary").click()
        expect(book).to_be_checked()
        book.uncheck()
        tool.uncheck()
        profile.uncheck()
        send(save, dict(action="knowledge", id="third", knowledgeIds=[], agent=False, profile=False, upload=False))
        state["devices"][0].update(knowledgeIds=[], agent=False, profile=False, upload=False)
        ack()
        expect(library).to_contain_text(t("已保存设备授权", "Device access saved"))
        expect(library.locator("summary")).to_contain_text(t("关闭", "Off"))
        panel.locator("details.sv-phone-device > summary").click()
        expect(panel.locator("article")).to_contain_text(notes[0]["text"])
        expect(panel.locator("article img")).to_have_count(0)
        button("复制笔记", "Copy note").click()
        assert page.evaluate("window.copied") == notes[0]["text"]
        verify()
        notes.clear()
        button("刷新笔记", "Refresh notes").click()
        expect(panel).to_contain_text(t("暂无笔记", "No notes yet"))
        assert len(note_reads) == 2
        state["devices"][0].update(knowledgeIds=["1"], upload=True)
        state["transferCount"] = 1
        transfer = dict(id="proposal", deviceId="third", deviceName="Phone", folder="Book 1", title="Mobile-sample.md",
                        text="<img src=x>\n" + "x" * 760, mode="create", createdAt=expires - 2000)
        transfers.append(transfer)
        review = panel.locator(".sv-phone-review")
        expect(review).to_be_visible()
        assert len(note_reads) == 2
        review.locator("summary").click()
        expect(review.locator("p")).to_contain_text(transfer["text"])
        expect(review.locator("img")).to_have_count(0)
        verify()
        submit = button("确认新增文件", "Approve new file")
        send(submit, dict(action="resolve_upload", id="proposal", allow=True))
        expect(submit).to_be_disabled()
        state["transferCount"] = 0
        transfers.clear()
        ack()
        expect(panel).to_contain_text(t("已写入知识库", "Saved to the library"))
        state["transferCount"] = 1
        transfers.append(dict(**{**transfer, "id": "revise", "mode": "update"}))
        review.locator("summary").click()
        send(button("确认替换全文", "Approve replacement"), dict(action="resolve_upload", id="revise", allow=True))
        state["transferCount"] = 0
        transfers.clear()
        ack("MOBILE_UPLOAD_CONFLICT")
        expect(panel.get_by_role("alert")).to_contain_text(t("未覆盖", "Nothing was overwritten"))
        state["transferCount"] = 1
        transfers.append(transfer)
        button("重新获取状态", "Reload status").click()
        review.locator("summary").click()
        send(button("拒绝入库", "Decline"), dict(action="resolve_upload", id="proposal", allow=False))
        state["transferCount"] = 0
        transfers.clear()
        ack()
        expect(panel).to_contain_text(t("已拒绝入库", "Submission declined"))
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
        expect(panel.locator(".sv-phone-notes")).to_have_count(0)
        state.update(hosts=[], relayAvailable=True, relayHost="relay.invalid")
        advanced.click()
        button("刷新地址", "Refresh addresses").click()
        expect(relay).to_be_enabled()
        expect(relay).not_to_be_checked()
        expect(start).to_be_disabled()
        expect(panel).to_contain_text("relay.invalid")
        expect(panel).to_contain_text(t("随机会话标识", "random session ID"))
        relay.check()
        send(start, dict(action="start", host="auto", relay=True))
        ack("MOBILE_RELAY_UNAVAILABLE")
        expect(panel.get_by_role("alert")).to_contain_text(t("中继暂不可用", "relay is unavailable"))
        button("重新获取状态", "Reload status").click()
        expect(relay).not_to_be_checked()
        relay.check()
        send(start, dict(action="start", host="auto", relay=True))
        state.update(running=True, sessionId="three", origin="https://127.0.0.1:1234", relayState="connecting",
                     invitation=f"sv3|https://127.0.0.1:1234|{pin}|fake-invitation|{'r'*24}|relay.invalid",
                     qr=dict(size=17, path="M4 4h9v9h-9z"))
        ack()
        expect(panel).to_contain_text(t("正在连接中继", "Connecting this computer to the relay"))
        expect(panel.locator(".sv-phone-pin")).to_contain_text(t("经 relay.invalid 加密中继", "Encrypted relay via relay.invalid"))
        expect(panel).not_to_contain_text("127.0.0.1")
        expect(panel.locator(".sv-phone-pin")).to_contain_text("aaaaaaaa…aaaaaaaa")
        state["relayState"] = "online"
        expect(panel).to_contain_text(t("电脑已连接中继", "computer is connected to the relay"))
        expect(panel).not_to_contain_text(t("手机已确认", "Confirmed by phone"))
        state["relayState"] = "retrying"
        expect(panel).to_contain_text(t("中继不可达", "Relay unreachable"))
        expect(panel).to_contain_text(t("优先尝试直连", "Direct connections take priority"))
        verify()
        state["relayState"] = "expired"
        expect(panel).to_contain_text(t("中继授权已到期", "Relay access expired"))
        expect(panel.get_by_role("img")).to_have_count(0)
        verify()
        stop.click()
        send(dialog.get_by_role("button").last, dict(action="stop"))
        state.update(running=False, sessionId=None, relayState="off")
        ack()
        expect(relay).not_to_be_checked()
        expect(start).to_be_disabled()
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
