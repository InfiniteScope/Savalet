"""Exercise the real PWA and in-memory peer on an isolated loopback port."""
import argparse
import json
import os
import subprocess
import shutil
import tempfile
from contextlib import contextmanager
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[3]
TESTS = ROOT / "artifacts" / "tests"
TESTS.mkdir(parents=True, exist_ok=True)


@contextmanager
def peer(home, port="0"):
    env = {key: os.environ[key] for key in ("SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE") if key in os.environ}
    env.update({k: home for k in ("USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR")})
    args = [shutil.which("node"), ROOT / "apps/mobile-peer/server.ts", "--memory", "--port", port]
    with subprocess.Popen(args, cwd=home, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          text=True, encoding="utf-8") as server:
        def command(line):
            server.stdin.write(line + "\n")
            server.stdin.flush()
            return server.stdout.readline().strip()
        try:
            origin = server.stdout.readline().strip().split(" ")[-1]
            assert origin.startswith("http://127.0.0.1:")
            code = server.stdout.readline().strip().split()[-1]
            for _ in range(3):
                server.stdout.readline()
            yield origin, code, command
        finally:
            server.communicate("quit\n", timeout=10)


def check_layout(page):
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert page.evaluate("!sheet.open || sheet.scrollWidth <= innerWidth")


def run(browser, origin, code, command, screenshots):
    errors = []
    def phone(locale, scheme, width):
        profile = browser.new_context(locale=locale, color_scheme=scheme, viewport={"width": width, "height": 812},
                                      is_mobile=True, has_touch=True)
        page = profile.new_page()
        page.set_default_timeout(5000)
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("console", lambda line: errors.append(line.text) if "Content Security Policy" in line.text else None)
        page.goto(origin)
        expect(page.locator("#shelf")).to_be_visible()
        expect(page.locator("#connection")).to_have_text("可离线使用" if locale == "zh-CN" else "Offline ready")
        assert page.evaluate("() => !!navigator.serviceWorker.controller")
        check_layout(page)
        return page

    def photo(page, name):
        if screenshots:
            page.screenshot(path=TESTS / ("mobile-alpha-" + name + ".png"))

    a = phone("zh-CN", "light", 390)
    expect(a.locator("#title")).to_have_text("资料")
    photo(a, "first")
    a.context.set_offline(True)
    a.reload()
    a.tap("#empty-action")
    a.fill("#text", "摘录 A\n离线片段 · 雨后的河岸有一圈涟漪。\n<script>42</script>")
    a.once("dialog", lambda dialog: dialog.dismiss())
    a.keyboard.press("Escape")
    expect(a.locator("#text")).to_have_value("摘录 A\n离线片段 · 雨后的河岸有一圈涟漪。\n<script>42</script>")
    check_layout(a)
    a.tap("#confirm")
    expect(a.locator("#notice")).to_have_text("已保存到本机")
    a.tap("#add")
    a.fill("#text", "仅本机")
    a.once("dialog", lambda dialog: dialog.accept())
    a.tap("#cancel")
    expect(a.locator("#sheet")).not_to_be_visible()
    a.tap("#add")
    a.fill("#text", "仅本机")
    a.tap("#confirm")
    expect(a.locator("#notes li")).to_have_count(2)
    a.fill("#query", "不存在")
    expect(a.locator("#empty-title")).to_have_text("没有匹配的记录")
    a.tap("#empty-action")
    a.fill("#query", "离线 Ａ")
    expect(a.locator("#notes li")).to_have_count(1)
    a.locator(".preview").focus()
    a.keyboard.press("Enter")
    expect(a.locator("#content")).to_contain_text("<script>42</script>")
    assert not a.locator("#content script").count()
    a.tap("#confirm")
    expect(a.locator("#sheet-notice")).to_have_text("已收藏到本机")
    a.keyboard.press("Escape")
    a.reload()
    a.tap('[data-tab="favorites"]')
    expect(a.locator("#notes li")).to_have_count(1)
    a.tap('[data-tab="library"]')
    photo(a, "library")
    # Simulate one failed local write. The bookmark must stay set and retry must work.
    a.evaluate("""() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function () {
        IDBObjectStore.prototype.put = put;
        throw new DOMException("quota", "QuotaExceededError");
      };
    }""")
    a.locator('[aria-pressed="true"]').click()
    expect(a.locator("#notice")).to_contain_text("存储失败")
    expect(a.locator('[aria-pressed="true"]')).to_have_count(1)
    a.locator('[aria-pressed="true"]').click()
    expect(a.locator("#notice")).to_have_text("已取消收藏")
    a.tap('[data-tab="sync"]')
    a.tap("#connect")
    a.fill("#code", "a" * 24)
    a.tap("#confirm")
    expect(a.locator("#sheet-notice")).to_contain_text("连接失败")
    a.context.set_offline(False)
    a.tap("#confirm")
    expect(a.locator("#sheet-notice")).to_contain_text("配对码")
    a.fill("#code", code)
    a.tap("#confirm")
    expect(a.locator("#notice")).to_contain_text("配对成功")
    assert json.loads(command("list")) == []
    a.reload()
    a.tap('[data-tab="sync"]')
    a.tap("#choose")
    a.locator("#options label").filter(has_text="摘录").click()
    a.tap("#cancel")
    assert json.loads(command("list")) == []
    a.tap("#choose")
    a.locator("#options label").filter(has_text="摘录").click()
    a.context.set_offline(True)
    a.tap("#confirm")
    expect(a.locator("#sheet-notice")).to_contain_text("未确认")
    a.context.set_offline(False)
    a.tap("#confirm")
    expect(a.locator("#notice")).to_contain_text("已发送 1 条")
    assert len(json.loads(command("list"))) == 1
    a.tap("#receive")
    expect(a.locator("#notice")).to_contain_text("没有新增")
    phone_id = json.loads(command("devices"))[0]["id"]
    for index in range(25):
        assert command(f"add Sample-{index}").startswith("Added ")
    b = phone("en-US", "dark", 320)
    b.tap('[data-tab="chat"]')
    expect(b.locator("#chat-help")).to_contain_text("Android app")
    expect(b.locator("#message")).to_be_hidden()
    check_layout(b)
    b.tap("#chat-connect")
    b.tap("#connect")
    b.fill("#code", code)
    b.tap("#confirm")
    expect(b.locator("#sheet-notice")).to_contain_text("fresh code")
    b.fill("#code", command("code").split()[-1])
    b.tap("#confirm")
    expect(b.locator("#notice")).to_contain_text("Paired")
    b.tap("#receive")
    expect(b.locator("#notice")).to_contain_text("received 26")
    check_layout(b)
    photo(b, "sync")
    b.tap('[data-tab="library"]')
    b.fill("#query", "摘录")
    expect(b.locator("#notes li")).to_have_count(1)
    b.fill("#query", "仅本机")
    expect(b.locator("#empty-title")).to_have_text("No matches")
    b.set_viewport_size({"width": 1152, "height": 780})
    b.tap('[data-tab="sync"]')
    b.tap("#disconnect")
    b.keyboard.press("Escape")
    expect(b.locator("#paired")).to_be_visible()
    b.tap("#disconnect")
    b.tap("#confirm")
    expect(b.locator("#notice")).to_contain_text("revoked")
    b.tap('[data-tab="library"]')
    expect(b.locator("#notes li")).to_have_count(0)
    check_layout(b)
    a.tap("#receive")
    expect(a.locator("#notice")).to_contain_text("接收 25 条")
    a.tap('[data-tab="library"]')
    a.locator(".preview").first.click()
    other = a.context.new_page()
    other.goto(origin)
    other.click('[data-tab="sync"]')
    assert command("revoke " + phone_id) == "Revoked"
    other.click("#receive")
    expect(other.locator("#notice")).to_contain_text("授权已失效")
    a.bring_to_front()
    expect(a.locator("#sheet")).not_to_be_visible()
    expect(a.locator("#notes li")).to_have_count(2)
    a.reload()
    expect(a.locator("#notes li")).to_have_count(2)
    a.emulate_media(color_scheme="dark")
    a.set_viewport_size({"width": 1024, "height": 768})
    check_layout(a)
    b.emulate_media(color_scheme="light")
    b.set_viewport_size({"width": 375, "height": 720})
    check_layout(b)
    assert a.evaluate("""async () => (await Promise.all((await caches.keys()).map(async name =>
      (await (await caches.open(name)).keys()).map(r => r.url)))).flat().every(u => !u.includes("/api/"))""")
    assert not errors, errors
    print("Passed: offline reload, capture, search, bookmarks, local failure/retry, pairing, "
          "manual upload, two clients, pagination, revocation, CSP, narrow and wide layouts.")
    return a


def restart(page, origin, code, command):
    # A fresh library on the previous origin is a different destination.
    page.reload()
    expect(page.locator("#notes li")).to_have_count(2)
    page.click('[data-tab="sync"]')
    page.click("#connect")
    page.fill("#code", code)
    page.click("#confirm")
    expect(page.locator("#choose")).to_contain_text("1")
    page.click("#choose")
    expect(page.locator("#options label")).to_have_count(1)
    expect(page.locator("#options label")).to_contain_text("仅本机")
    page.click("#cancel")
    for index in range(201):
        assert command(f"add Entry-{index}").startswith("Added ")
    page.click("#receive")
    expect(page.locator("#notice")).to_contain_text("接收 200 条")
    expect(page.locator("#receive")).to_have_text("继续接收")
    page.reload()
    page.click('[data-tab="sync"]')
    page.click("#receive")
    expect(page.locator("#notice")).to_contain_text("接收 1 条")
    page.click('[data-tab="library"]')
    expect(page.locator("#notes li")).to_have_count(40)
    page.click("#load-more")
    expect(page.locator("#notes li")).to_have_count(80)
    page.click('[data-tab="sync"]')
    page.context.set_offline(True)
    page.click("#forget")
    page.click("#confirm")
    expect(page.locator("#notice")).to_contain_text("已清除本机配对")
    page.click('[data-tab="library"]')
    expect(page.locator("#notes li")).to_have_count(2)
    assert len(json.loads(command("devices"))) == 1
    print("Passed: peer restart, different library, 201-note resume, offline forget.")


def notification_failures(browser, origin, code, command):
    # A broadcast is optional. No notification error can undo a committed
    # note, bookmark or pairing, or turn a successful sync into a retry.
    assert command("add Shared").startswith("Added ")
    cases = {
        "missing": "window.BroadcastChannel = undefined",
        "blocked": """window.BroadcastChannel = class {
          constructor() { throw new DOMException("blocked", "SecurityError"); }
        }""",
        "closed": """BroadcastChannel.prototype.postMessage = () => {
          throw new DOMException("closed", "InvalidStateError");
        }""",
    }
    for index, (name, script) in enumerate(cases.items()):
        context = browser.new_context(locale="en-US", viewport={"width": 390, "height": 812},
                                      is_mobile=True, has_touch=True)
        errors = []
        try:
            context.add_init_script(script)
            page = context.new_page()
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.set_default_timeout(5000)
            page.goto(origin)
            expect(page.locator("#connection")).to_have_text("Offline ready")
            context.set_offline(True)
            page.tap("#empty-action")
            page.fill("#text", "One local note")
            page.tap("#confirm")
            expect(page.locator("#notice")).to_have_text("Saved on this device")
            expect(page.locator("#sheet")).to_be_hidden()
            page.locator("[aria-pressed=false]").click()
            expect(page.locator("#notice")).to_have_text("Bookmarked on this device")
            page.reload()
            expect(page.locator("#notes li")).to_have_count(1)
            expect(page.locator("#notes [aria-pressed=true]")).to_have_count(1)
            context.set_offline(False)
            page.tap('[data-tab="sync"]')
            page.tap("#connect")
            page.fill("#code", code if index == 0 else command("code").split()[-1])
            page.tap("#confirm")
            expect(page.locator("#notice")).to_contain_text("Paired")
            assert len(json.loads(command("devices"))) == 1
            page.reload()
            page.tap('[data-tab="sync"]')
            page.tap("#receive")
            expect(page.locator("#notice")).to_contain_text("received 1")
            page.tap("#receive")
            expect(page.locator("#notice")).to_contain_text("No new notes")
            page.tap("#disconnect")
            page.tap("#confirm")
            expect(page.locator("#notice")).to_contain_text("revoked")
            assert json.loads(command("devices")) == []
            page.reload()
            expect(page.locator("#notes li")).to_have_count(1)
            expect(page.locator(".preview")).to_contain_text("One local note")
            assert not errors, (name, errors)
        finally:
            context.close()
    print("Passed: missing, blocked and failed cross-tab notifications after local commits.")


def native_failures(browser, origin):
    """Simulate native bridge failures without exposing the phone's system key."""
    context = browser.new_context(locale="en-US", viewport={"width": 390, "height": 844},
                                  is_mobile=True, has_touch=True)
    try:
        context.add_init_script("""window.__TAURI_INTERNALS__ = { invoke: async (_, args) => {
          if (args.action === "pair") return {status: 200, data: {
            token: "a".repeat(43), libraryId: "test-library", deviceId: "test-device",
            scope: "mobile-demo", access: "append"
          }};
          if (args.action === "forget") return {status: 200, data: {ok: true}};
          if (args.body.changes.length) return {status: 503, data: {error: "unavailable"}};
          if (args.body.cursor) return {status: 503, data: {error: "vault_unavailable"}};
          return {status: 200, data: {cursor: 1, hasMore: false, changes: [
            {id: "shared", text: "Downloaded", createdAt: "2026-01-01T00:00:00.000Z"}
          ]}};
        }}""")
        page = context.new_page()
        page.set_default_timeout(5000)
        page.goto(origin)
        page.tap("#empty-action")
        page.fill("#text", "Local note")
        page.tap("#confirm")
        page.tap('[data-tab="sync"]')
        page.tap("#connect")
        page.fill("#code", "https://127.0.0.1:8789|" + "a" * 64 + "|" + "b" * 24)
        page.tap("#confirm")
        page.tap("#receive")
        expect(page.locator("#notice")).to_contain_text("received 1")
        page.tap('[data-tab="chat"]')
        expect(page.locator("#chat-help")).to_contain_text("Chat access is off")
        page.tap("#chat-connect")
        page.tap("#choose")
        page.tap("#options label")
        page.tap("#confirm")
        expect(page.locator("#sheet-notice")).to_contain_text("Delivery unconfirmed")
        page.tap("#cancel")
        page.tap("#receive")
        expect(page.locator("#notice")).to_contain_text("Could not read the credential")
        page.reload()
        expect(page.locator("#notes li")).to_have_count(2)
        page.tap('[data-tab="sync"]')
        page.tap("#forget")
        page.tap("#confirm")
        expect(page.locator("#connect")).to_be_visible()
        page.tap('[data-tab="library"]')
        expect(page.locator("#notes li")).to_have_count(1)
        expect(page.locator("#notes li")).to_contain_text("Local note")
        print("Passed: missing receipt, locked vault, retained downloads, explicit local forget.")
    finally:
        context.close()


def native_chat(browser, origin, screenshots):
    """Real browser UI and storage, simulated Android camera, grants and desktop model."""
    context = browser.new_context(locale="zh-CN", color_scheme="light", viewport={"width": 390, "height": 844},
                                  is_mobile=True, has_touch=True)
    errors = []
    try:
        context.add_init_script("""window.calls = [];
        window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
          if (command !== "mobile_request") throw Error("unexpected command");
          calls.push(args);
          if (args.action === "scan") {
            if (window.scanError) return {status: 400, data: {error: window.scanError}};
            return {status: 200, data: {invitation: window.scanValue || "https://192.168.0.4:8443|" + "a".repeat(64) + "|" + "b".repeat(24)}};
          }
          if (args.action === "pair") return {status: 200, data: {
            token: (window.grant || "a").repeat(43), libraryId: "test", deviceId: "phone",
            scope: "mobile-demo", access: "read", chat: !window.deny, chatTarget: "Demo · local.test"
          }};
          if (args.action === "forget" || args.action === "revoke") return {status: 200, data: {ok: true}};
          if (args.action === "chat") {
            if (window.chatError) return {status: 403, data: {error: window.chatError}};
            if (window.delay) await new Promise(resolve => { window.finish = resolve; });
            return {status: 200, data: {text: "Reply: " + args.body.message}};
          }
          throw Error("unexpected action");
        }}""")
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.set_default_timeout(5000)
        page.goto(origin)
        page.tap("#empty-action")
        page.fill("#text", "Private note")
        page.tap("#confirm")
        page.tap('[data-tab="chat"]')
        page.tap("#chat-connect")
        for code, expected in [("cancelled", "取消扫码"), ("camera_unavailable", "相机权限")]:
            page.evaluate("e => window.scanError=e", code)
            page.tap("#scan")
            expect(page.locator("#sheet-notice")).to_contain_text(expected)
            expect(page.locator("#confirm")).to_be_disabled()
        page.evaluate("window.scanError=''; window.scanValue='https://example.com'")
        page.tap("#scan")
        expect(page.locator("#sheet-notice")).to_contain_text("完整粘贴")
        expect(page.locator("#confirm")).to_be_disabled()
        assert page.url == origin + "/"
        page.evaluate("window.scanValue=''")
        page.tap("#scan")
        expect(page.locator("#target")).to_contain_text("https://192.168.0.4:8443")
        expect(page.locator("#target")).to_contain_text("aaaaaaaa…aaaaaaaa")
        assert page.evaluate("calls.every(c => c.action==='scan' && !c.handle && !Object.keys(c.body).length)")
        check_layout(page)
        if screenshots:
            page.screenshot(path=TESTS / "mobile-alpha-scan.png")
        page.tap("#confirm")
        expect(page.locator("#chat-target")).to_contain_text("Demo · local.test")
        expect(page.locator("#chat-send")).to_be_disabled()
        page.fill("#message", "x" * 4001)
        expect(page.locator("#chat-status")).to_contain_text("4000")
        expect(page.locator("#chat-send")).to_be_disabled()
        page.fill("#message", "Hello <script>42</script>")
        for code, expected in [("chat_disabled", "未授权对话"), ("chat_target_changed", "已更改"),
                               ("model_unavailable", "模型暂不可用"), ("busy", "正忙")]:
            page.evaluate("e => window.chatError=e", code)
            page.tap("#chat-send")
            expect(page.locator("#chat-status")).to_contain_text(expected)
            expect(page.locator("#chat-send")).to_have_text("重试")
            expect(page.locator("#message")).to_have_value("Hello <script>42</script>")
        page.evaluate("window.chatError=''")
        page.evaluate("""() => {
          const put = IDBObjectStore.prototype.put;
          IDBObjectStore.prototype.put = function(...args) {
            IDBObjectStore.prototype.put = put;
            throw new DOMException("quota", "QuotaExceededError");
          };
        }""")
        page.tap("#chat-send")
        expect(page.locator("#chat-status")).to_contain_text("重试保存")
        expect(page.locator("#messages .assistant")).to_have_count(0)
        request_count = page.evaluate("calls.length")
        page.tap("#chat-send")
        expect(page.locator("#messages .assistant")).to_have_count(1)
        assert page.evaluate("calls.length") == request_count
        assert not page.locator("#messages script").count()
        expect(page.locator("#message")).to_have_value("")
        page.fill("#message", "再说一点")
        page.keyboard.press("Control+Enter")
        expect(page.locator("#messages .assistant")).to_have_count(2)
        assert page.evaluate("calls.at(-1)") == {
            "action": "chat", "handle": "a"*43, "body": {"message": "再说一点", "history": [
                {"role": "user", "content": "Hello <script>42</script>"},
                {"role": "assistant", "content": "Reply: Hello <script>42</script>"}]}}
        if screenshots:
            page.screenshot(path=TESTS / "mobile-alpha-chat.png")
        page.reload()
        page.tap('[data-tab="chat"]')
        expect(page.locator("#messages .assistant")).to_have_count(2)
        page.emulate_media(color_scheme="dark")
        page.set_viewport_size({"width": 320, "height": 480})
        check_layout(page)
        page.tap("#new-chat")
        page.fill("#message", "Another topic")
        page.tap("#chat-send")
        expect(page.locator("#messages .assistant")).to_have_count(1)
        assert page.evaluate("calls.at(-1).body.history") == []
        page.select_option("#history", index=2)
        expect(page.locator("#messages .assistant")).to_have_count(2)
        page.tap("#delete-chat")
        page.keyboard.press("Escape")
        expect(page.locator("#messages .assistant")).to_have_count(2)
        page.tap("#delete-chat")
        page.tap("#confirm")
        expect(page.locator("#notice")).to_contain_text("已删除")
        expect(page.locator("#history option")).to_have_count(2)
        page.select_option("#history", index=1)
        page.evaluate("window.delay=true")
        page.fill("#message", "Pending")
        page.tap("#chat-send")
        page.wait_for_function("!!window.finish")
        expect(page.locator("#chat-send")).to_be_disabled()
        page.tap('[data-tab="sync"]')
        page.tap("#forget")
        page.tap("#confirm")
        page.evaluate("window.deny=true; window.grant='b'")
        page.tap("#connect")
        page.fill("#code", "https://127.0.0.1:8789|" + "a"*64 + "|" + "b"*24)
        page.tap("#confirm")
        page.evaluate("window.finish()")
        page.tap('[data-tab="chat"]')
        expect(page.locator("#chat-help")).to_contain_text("未授权对话")
        expect(page.locator("#message")).to_be_hidden()
        expect(page.locator("#messages")).to_have_text("")
        page.tap("#chat-connect")
        page.tap("#disconnect")
        page.tap("#confirm")
        page.evaluate("window.deny=false; window.delay=false; window.grant='c'")
        page.tap("#connect")
        page.tap("#scan")
        page.tap("#confirm")
        page.tap('[data-tab="chat"]')
        expect(page.locator("#message")).to_have_value("")
        expect(page.locator("#history option")).to_have_count(1)
        page.fill("#message", "Fresh start")
        page.tap("#chat-send")
        expect(page.locator("#messages .assistant")).to_have_count(1)
        assert page.evaluate("calls.at(-1).body.history") == []
        page.tap('[data-tab="library"]')
        expect(page.locator("#notes li")).to_have_count(1)
        assert not errors, errors
        print("Passed: simulated camera and model, QR validation and approval, chat grant, retry, "
              "history, clear, late response, revoke and re-pair in a real browser.")
    finally:
        context.close()


def native_routes(browser, origin, screenshots):
    """Exercise route disclosure, permission and a lost second acknowledgement."""
    context = browser.new_context(locale="zh-CN", viewport={"width": 360, "height": 740},
                                  is_mobile=True, has_touch=True)
    errors = []
    try:
        context.add_init_script("""window.calls = [];
        window.__TAURI_INTERNALS__ = {invoke: async (_, args) => {
          calls.push(args);
          if (args.action === "scan") return {status: 200, data: {invitation: window.scanValue}};
          if (args.action === "pair") {
            if (window.pairError) return {status: 503, data: {error: window.pairError}};
            return {status: 200, data: {token: "a".repeat(43), libraryId: "test", deviceId: "alpha",
              scope: "mobile-demo", access: "append", chat: true, chatTarget: "Model",
              transport: "relay", confirmRequired: true}};
          }
          if (args.action === "confirm") {
            window.saved = await new Promise(resolve => {
              const db = indexedDB.open("savalet-mobile-alpha", 1);
              db.onsuccess = () => {
                const read = db.result.transaction("settings").objectStore("settings").get("peer");
                read.onsuccess = () => { db.result.close(); resolve(read.result); };
              };
            });
            if (window.expire) return {status: 401, data: {error: "unauthorized"}};
            if (!window.retry) return {status: 503, data: {error: "delivery_unknown"}};
            return {status: 200, data: {ok: true, transport: "direct"}};
          }
          if (args.action === "sync") return {status: 200, data: {cursor: 0, hasMore: false, changes: [], transport: "relay"}};
          if (args.action === "revoke") return {status: 200, data: {ok: true}};
          throw Error("Unexpected action");
        }}""")
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.set_default_timeout(5000)
        page.goto(origin)
        page.tap("#empty-action")
        page.fill("#text", "Keep me")
        page.tap("#confirm")
        page.tap('[data-tab="chat"]')
        page.tap("#chat-connect")
        hosts = ["https://172.18.0.2:8789", "https://192.168.0.4:8789"]
        pin, code, relay = "c"*64, "d"*24, "e"*24
        direct = "|".join(["sv3", ",".join(hosts), pin, code, ""])
        official = direct + relay
        custom = official + "|tunnel.example.org"
        for value, error, detail in [
                ("|".join([hosts[0], pin, code]), "unavailable", "旧版"),
                (direct, "unavailable", "5G"),
                (official, "relay_unavailable", "中继连接失败"),
                (official, "delivery_unknown", "未保存凭据"),
                (official, "certificate_mismatch", "电脑证书")]:
            page.fill("#code", value)
            page.evaluate("code => window.pairError = code", error)
            page.tap("#confirm")
            expect(page.locator("#sheet-notice")).to_contain_text(detail)
            expect(page.locator("#sheet")).to_be_visible()
        expect(page.locator("#target")).to_contain_text("savalet.infinitescope.site")
        expect(page.locator("#relay-consent")).to_be_hidden()
        page.evaluate("code => { window.scanValue = code; window.pairError = ''; }", custom)
        page.tap("#scan")
        expect(page.locator("#target")).to_contain_text("直连优先")
        expect(page.locator("#target")).not_to_contain_text(hosts[0])
        expect(page.locator("#relay-details")).to_contain_text("双方 IP")
        expect(page.locator("#relay-host")).to_contain_text("tunnel.example.org")
        expect(page.locator("#confirm")).to_be_disabled()
        assert page.evaluate("calls.at(-1).action") == "scan"
        check_layout(page)
        if screenshots:
            page.screenshot(path=TESTS / "mobile-alpha-relay.png")
        page.check("#trust-relay")
        page.fill("#code", custom + ".test")
        expect(page.locator("#trust-relay")).not_to_be_checked()
        expect(page.locator("#confirm")).to_be_disabled()
        page.check("#trust-relay")
        page.tap("#confirm")
        expect(page.locator("#notice")).to_contain_text("未收到确认回执")
        expect(page.locator("#paired")).to_be_hidden()
        expect(page.locator("#pair-status")).to_have_text("等待确认配对")
        assert page.evaluate("calls.at(-2).body") == {
            "origin": hosts[0], "origins": hosts, "deviceName": "我的手机", "pin": pin, "code": code,
            "relayId": relay, "relayHost": "tunnel.example.org.test"}
        assert page.evaluate("calls.at(-1)") == {"action": "confirm", "handle": "a"*43, "body": {}}
        stored = page.evaluate("window.saved")
        assert stored["confirmRequired"] and not any(key in stored for key in ("pin", "code", "relayId", "origins"))
        page.tap('[data-tab="chat"]')
        expect(page.locator("#chat-help")).to_contain_text("重试确认")
        expect(page.locator("#message")).to_be_hidden()
        page.reload()
        expect(page.locator("#reconfirm")).to_be_visible()
        expect(page.locator("#receive")).to_be_hidden()
        assert not page.evaluate("calls.length")
        page.evaluate("window.retry=true")
        page.tap("#reconfirm")
        expect(page.locator("#notice")).to_contain_text("配对成功")
        expect(page.locator("#peer-address")).to_contain_text("直连")
        assert page.evaluate("calls.map(c => c.action)") == ["confirm"]
        page.tap("#receive")
        expect(page.locator("#peer-address")).to_contain_text("加密中继 tunnel.example.org.test")
        page.tap("#disconnect")
        page.tap("#confirm")
        expect(page.locator("#connect")).to_be_visible()
        page.evaluate("window.expire=true")
        page.tap("#connect")
        page.fill("#code", official)
        page.tap("#confirm")
        expect(page.locator("#notice")).to_contain_text("授权已失效")
        expect(page.locator("#reconfirm")).to_be_hidden()
        page.tap('[data-tab="library"]')
        expect(page.locator("#notes li")).to_contain_text("Keep me")
        page.evaluate("window.expire=false")
        page.tap('[data-tab="chat"]')
        page.tap("#chat-connect")
        page.fill("#code", official)
        page.tap("#confirm")
        expect(page.locator("#notice")).to_contain_text("配对成功")
        expect(page.locator("#message")).to_be_visible()
        assert page.evaluate("calls.slice(-2).map(c => c.action)") == ["pair", "confirm"]
        assert not errors, errors
        print("Passed: auto-route UI, custom relay consent, confirmed storage before handshake, "
              "manual recovery after restart, transport change, expiry and local note retention.")
    finally:
        context.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--channel", default="msedge")
    parser.add_argument("--screenshots", action="store_true")
    flags = parser.parse_args()
    with tempfile.TemporaryDirectory(dir=TESTS, prefix="mobile-") as home:
        tempfile.tempdir = home
        os.environ.update({key: home for key in ("TEMP", "TMP", "TMPDIR")})
        with sync_playwright() as pw:
            engine = pw.chromium.launch(channel=flags.channel)
            try:
                with peer(home) as args:
                    page = run(engine, *args, flags.screenshots)
                with peer(home, args[0].rsplit(":", 1)[1]) as fresh:
                    restart(page, *fresh)
                with peer(home) as isolated:
                    notification_failures(engine, *isolated)
                    native_failures(engine, isolated[0])
                    native_chat(engine, isolated[0], flags.screenshots)
                    native_routes(engine, isolated[0], flags.screenshots)
            finally:
                engine.close()
