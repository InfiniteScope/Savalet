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
            page.screenshot(path=TESTS / ("mobile-alpha-" + name + ".png"), animations="disabled")

    a = phone("zh-CN", "light", 390)
    expect(a.locator("#title")).to_have_text("笔记")
    photo(a, "first")
    a.context.set_offline(True)
    a.reload()
    a.tap("#empty-action")
    a.fill("#text", "摘录 A\n离线片段 · 雨后的河岸有一圈涟漪。 #摄影\n<script>42</script>")
    a.once("dialog", lambda dialog: dialog.dismiss())
    a.keyboard.press("Escape")
    expect(a.locator("#text")).to_have_value("摘录 A\n离线片段 · 雨后的河岸有一圈涟漪。 #摄影\n<script>42</script>")
    check_layout(a)
    a.tap("#confirm")
    expect(a.locator("#notice")).to_have_text("已保存到本机")
    a.tap("#add")
    a.fill("#text", "仅本机")
    a.once("dialog", lambda dialog: dialog.accept())
    a.tap("#cancel")
    expect(a.locator("#sheet")).not_to_be_visible()
    a.tap("#add")
    a.fill("#text", "仅本机\n试试偏振镜 #摄影")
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
    a.tap("#revisit summary")
    expect(a.locator("#related-notes button")).to_have_count(1)
    expect(a.locator("#related-notes button")).to_contain_text("#摄影")
    check_layout(a)
    if screenshots:
        a.wait_for_timeout(200)
    photo(a, "revisit")
    a.tap("#related-notes button")
    expect(a.locator("#sheet-title")).to_be_focused()
    expect(a.locator("#content")).to_contain_text("试试偏振镜")
    a.tap("#return-note")
    expect(a.locator("#content")).to_contain_text("雨后的河岸")
    expect(a.locator("#related-notes button")).to_have_count(0)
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
    a.locator('#notes [aria-pressed="true"]').click()
    expect(a.locator("#notice")).to_contain_text("存储失败")
    expect(a.locator('#notes [aria-pressed="true"]')).to_have_count(1)
    a.locator('#notes [aria-pressed="true"]').click()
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
            page.locator("#notes [aria-pressed=false]").click()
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
        # Denied PC chat does not prevent querying the phone's own notes.
        expect(page.locator("#chat-target")).to_contain_text("Search notes and downloads privately")
        expect(page.locator("#chat-route")).to_be_hidden()
        page.tap('[data-tab="sync"]')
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


def native_background_expiry(browser, origin):
    """A delayed Discover response must invalidate its own grant and no other."""
    with browser.new_context(locale="en-US", viewport={"width": 390, "height": 844},
                             is_mobile=True, has_touch=True) as context:
        context.add_init_script("""
          let generation = 0;
          window.__TAURI_INTERNALS__ = {invoke: async (_, {action, handle}) => {
            const ok = data => ({status: 200, data});
            if (action === "share") return ok({});
            if (action === "pair") return ok({token: String(++generation).repeat(43),
              libraryId: "library", deviceId: "device", scope: "mobile-demo", access: "read",
              capabilities: {digest: true}});
            if (action === "sync") return ok({cursor: 1, hasMore: false, changes: [
              {id: "download", text: "Downloaded " + handle[0], createdAt: "2026-01-01T00:00:00.000Z"}
            ]});
            if (action === "digest") return new Promise(resolve => {
              document.body.dataset.pendingDigest = handle[0];
              window.expire = () => {
                delete document.body.dataset.pendingDigest;
                delete window.expire;
                resolve({status: 401, data: {error: "unauthorized"}});
              };
            });
            if (action === "forget") return ok({ok: true});
            throw Error("Unexpected action " + action);
          }};
        """)
        errors = []
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.set_default_timeout(5000)
        page.goto(origin)
        page.tap("#empty-action")
        page.fill("#text", "Keep this note")
        page.tap("#confirm")

        def pair():
            page.tap("#connect")
            page.fill("#code", "https://127.0.0.1:8789|" + "a" * 64 + "|" + "b" * 24)
            page.tap("#confirm")
            expect(page.locator("#paired")).to_be_visible()

        for view in ("discover", "reader", "compose", "new pairing"):
            page.tap('[data-tab="sync"]')
            pair()
            page.tap("#receive")
            expect(page.locator("#notice")).to_contain_text("received 1")
            page.tap('[data-tab="library"]')
            expect(page.locator("body[data-pending-digest]")).to_have_count(1)
            if view == "discover":
                page.tap("#insight-open")
            elif view == "reader":
                page.locator("#notes .preview").filter(has_text="Downloaded").tap()
                expect(page.locator("#content")).to_contain_text("Downloaded")
            elif view == "compose":
                page.tap("#add")
                page.fill("#text", "Unsaved draft")
            else:
                page.tap('[data-tab="sync"]')
                page.tap("#forget")
                page.tap("#confirm")
                pair()
            page.evaluate("window.expire()")
            if view == "new pairing":
                page.tap("#receive")
                expect(page.locator("#notice")).to_contain_text("received 1")
                page.tap('[data-tab="library"]')
                expect(page.locator("#notes")).to_contain_text("Downloaded 5")
                break
            if view == "compose":
                expect(page.locator("#sheet-notice")).to_contain_text("Access expired")
                expect(page.locator("#text")).to_have_value("Unsaved draft")
                page.once("dialog", lambda dialog: dialog.accept())
                page.tap("#cancel")
            else:
                expect(page.locator("#notice")).to_contain_text("Access expired")
            expect(page.locator("dialog[open]")).to_have_count(0)
            expect(page.locator("#content")).to_be_empty()
            expect(page.locator("#notes li")).to_have_count(1)
            expect(page.locator("#notes")).to_contain_text("Keep this note")
        assert not errors, errors
        print("Passed: background expiry, reader cleanup, draft retention and late 401 after re-pair.")


def native_chat(browser, origin, screenshots):
    """Real browser UI and storage, simulated Android camera, grants and desktop model."""
    context = browser.new_context(locale="zh-CN", color_scheme="light", viewport={"width": 390, "height": 844},
                                  is_mobile=True, has_touch=True)
    errors = []
    try:
        context.add_init_script("""window.calls = [];
        window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
          if (command !== "mobile_request") throw Error("unexpected command");
          if (args.action === "share") {
            if (args.handle || Object.keys(args.body).length) throw Error("unexpected share credentials");
            return { status: 200, data: window.share || {} };
          }
          if (args.action === "share_ack") {
            if (!window.share || args.body.id !== window.share.id) throw Error("wrong share");
            window.share = null;
            return { status: 200, data: {} };
          }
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
        page.evaluate("""() => { window.share = {id:"capture-1", text:"https://b23.tv/abc #photo"};
            window.dispatchEvent(new MessageEvent("message", {data:"savalet-share"})); }""")
        expect(page.locator("#share-source")).to_contain_text("哔哩哔哩")
        expect(page.locator("#text")).to_have_value("https://b23.tv/abc #photo")
        page.on("dialog", lambda d: d.accept())
        page.tap("#cancel")
        page.wait_for_function("window.share === null")
        page.tap("#empty-action")
        page.fill("#text", "Private note")
        page.tap("#confirm")
        page.tap('[data-tab="chat"]')
        expect(page.locator("#chat-target")).to_contain_text("仅查本机")
        page.tap("#pc-access")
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
        assert page.evaluate("calls.every(c => ['scan','deliver_revocations'].includes(c.action) && !c.handle && !Object.keys(c.body).length)")
        check_layout(page)
        if screenshots:
            page.screenshot(path=TESTS / "mobile-alpha-scan.png")
        page.tap("#confirm")
        expect(page.locator("#chat-target")).to_contain_text("Demo · local.test")
        expect(page.locator("#connection")).to_have_text("已配对")
        page.tap('[data-tab="knowledge"]')
        expect(page.locator("#kb-help")).to_contain_text("更新电脑端")
        assert not page.evaluate("calls.some(c=>c.action==='knowledge')")
        page.tap('[data-tab="chat"]')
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
        expect(page.locator("#chat-target")).to_contain_text("仅查本机")
        expect(page.locator("#chat-route")).to_be_hidden()
        expect(page.locator("#messages")).not_to_contain_text("Pending")
        page.tap("#pc-access")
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
          if (args.action === "share") {
            if (args.handle || Object.keys(args.body).length) throw Error("unexpected share credentials");
            return { status: 200, data: window.share || {} };
          }
          if (args.action === "share_ack") {
            if (!window.share || args.body.id !== window.share.id) throw Error("wrong share");
            window.share = null;
            return { status: 200, data: {} };
          }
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
        page.tap("#pc-access")
        hosts = ["https://172.18.0.2:8789", "https://192.168.0.4:8789"]
        pin, code, relay = "c"*64, "d"*24, "e"*24
        direct = "|".join(["sv3", ",".join(hosts), pin, code, ""])
        official = direct + relay
        custom = official + "|tunnel.example.org"
        for value, error, detail in [
                ("|".join([hosts[0], pin, code]), "unavailable", "旧版"),
                (direct, "unavailable", "跨网络"),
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
        expect(page.locator("#connection")).to_have_text("等待确认配对")
        assert page.evaluate("calls.at(-2).body") == {
            "origin": hosts[0], "origins": hosts, "deviceName": "我的手机", "pin": pin, "code": code,
            "relayId": relay, "relayHost": "tunnel.example.org.test"}
        assert page.evaluate("calls.at(-1)") == {"action": "confirm", "handle": "a"*43, "body": {}}
        stored = page.evaluate("window.saved")
        assert stored["confirmRequired"] and not any(key in stored for key in ("pin", "code", "relayId", "origins"))
        page.tap('[data-tab="chat"]')
        expect(page.locator("#pc-access")).to_contain_text("重试确认")
        expect(page.locator("#chat-target")).to_contain_text("仅查本机")
        expect(page.locator("#chat-route")).to_be_hidden()
        page.reload()
        expect(page.locator("#reconfirm")).to_be_visible()
        expect(page.locator("#receive")).to_be_hidden()
        assert not page.evaluate("calls.filter(c=>c.action!=='deliver_revocations').length")
        page.evaluate("window.retry=true")
        page.tap("#reconfirm")
        expect(page.locator("#notice")).to_contain_text("配对成功")
        expect(page.locator("#peer-address")).to_contain_text("直连")
        assert page.evaluate("calls.map(c => c.action).filter(a=>a!=='deliver_revocations')") == ["confirm"]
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
        page.tap("#pc-access")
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


def native_library(browser, origin, screenshots):
    """The browser runs production scripts. Only the Android invoke/event boundary is simulated."""
    context = browser.new_context(locale="en-US", viewport={"width": 320, "height": 690},
                                  is_mobile=True, has_touch=True, color_scheme="dark")
    errors = []
    try:
        context.add_init_script(r"""
        window.calls = [];
        const article = {workspaceId:"space", docId:"paper", title:"Listening to a quiet room",
          path:"Research/Acoustics/Listening.md", readable:true, version:"v1"};
        window.__TAURI_INTERNALS__ = {invoke: async (_, args) => {
          const {action, body, requestId} = args;
          const ok = data => ({status:200, data});
          const error = (status, error) => ({status, data:{error}});
          if (args.action === "share") {
            if (args.handle || Object.keys(args.body).length) throw Error("unexpected share credentials");
            return { status: 200, data: window.share || {} };
          }
          if (args.action === "share_ack") {
            if (!window.share || args.body.id !== window.share.id) throw Error("wrong share");
            window.share = null;
            return { status: 200, data: {} };
          }
          calls.push(args);
          if (action === "pair") return ok({token:"x".repeat(43), libraryId:"demo", deviceId:"phone",
            scope:"mobile-demo", access:"read", chat:true, chatTarget:"Test model", confirmRequired:true});
          if (action === "confirm") return ok({ok:true, capabilities:{stream:true, knowledge:false}});
          if (action === "knowledge") {
            if (window.denied) return error(403, "knowledge_disabled");
            if (window.unreachable) return error(503, "unavailable");
            if (body.op === "list") return ok({workspaces:[{id:"space",name:"Acoustics"}]});
            if (body.op === "files") return body.cursor
              ? ok({items:[{...article,docId:"chart",title:"Chart.pdf",path:"Chart.pdf",pdf:"ready",readable:false},
                {...article,docId:"indexing",title:"Exhibit",readable:false}]})
              : ok({items:[article], next:"page2"});
            if (body.op === "pdf") {
              if (body.docId !== "chart" || body.workspaceId !== "space" || body.version !== "v1" ||
                  Object.hasOwn(body, "path")) return error(400, "invalid_request");
              if (body.figure && body.figure !== "4") return error(422, "pdf_location");
              const image = document.createElement("canvas");
              image.width = 80;
              image.height = 140;
              image.getContext("2d").fillRect(10, 20, 55, 35);
              const page = body.figure ? 2 : body.page;
              return ok({pdf:{workspaceId:body.workspaceId,docId:body.docId,version:body.version,page,pageCount:2,
                captions:page===2?[{figure:"4",text:"Figure 4: Room layout <script>"}]:[],
                mentions:body.figure?[{page:1,text:"See Figure 4"}]:[],
                image:{mime:"image/png",data:image.toDataURL().split(",")[1]}}});
            }
            if (body.op === "search") return ok({items:[{...article,excerpt:"Soft surfaces absorb sound."}]});
            if (body.op === "read") {
              if (window.holdCopy) await new Promise(resolve => { window.finishCopy = resolve; });
              if (body.ifVersion && !window.bump) return ok({item:article,text:"",unchanged:true});
              if (window.bump && body.cursor) return error(409, "document_changed");
              return ok({item:window.bump ? {...article,version:"v2"} : article,
                text:body.cursor ? "\n\n> Give listeners a pause." : "# Acoustics\n\n**First** paragraph.",
                next:body.cursor ? null : "p2"});
            }
          }
          if (action === "chat-stream") {
            const frame = (type, text, id=requestId) => ({channel:"savalet:mobile-stream",
              detail:{requestId:id,event:{type,text}}});
            const post = frame => window.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(frame)}));
            post(frame("text","Wrong request","another"));
            post(frame("thinking","Reading the passage."));
            window.dispatchEvent(new CustomEvent("savalet:mobile-stream",{
              detail:frame("text","# Quiet rooms\n\n**Sound** travels.").detail}));
            return new Promise(resolve=>{
              window.complete = () => resolve(ok({type:"done", sources:[{...article,partial:true,excerpt:"Private note"}],
                text:"# Quiet rooms\n\n**Sound** travels.\n\n| Space | dB |\n| --- | --- |\n| Library | 40 |\n\n" +
                  "> Try a rug.\n\n- Windows\n- Floor\n\n~~~js\nconst text = '<script>42</script>';\n~~~\n\n" +
                  "[Reference](https://example.org) <img src=x>"}));
              window.stopStream = () => resolve(error(499,"cancelled"));
            });
          }
          if (action === "cancel") { window.stopStream(); return ok({ok:true}); }
          throw Error("unexpected call");
        }};""")
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.set_default_timeout(5000)
        page.goto(origin)
        page.tap('[data-tab="knowledge"]')
        page.tap("#kb-connect")
        page.fill("#code", "https://127.0.0.1:8789|" + "a"*64 + "|" + "b"*24)
        page.evaluate("window.denied=true")
        page.tap("#confirm")
        expect(page.locator("#kb-status")).to_contain_text("Library access is off")
        expect(page.locator("#connection")).to_have_text("Online · direct")
        page.evaluate("window.denied=false")
        page.tap("#kb-refresh")
        expect(page.locator("#kb-items")).to_contain_text("Acoustics")
        page.tap(".file-row")
        expect(page.locator("#kb-more")).to_be_visible()
        page.tap("#kb-more")
        expect(page.locator(".file-row")).to_have_count(3)
        page.locator(".file-row").filter(has_text="Chart.pdf").tap()
        expect(page.locator(".pdf-viewport canvas")).to_be_visible()
        expect(page.locator("#doc-save")).to_be_hidden()
        page.get_by_role("button", name="Zoom in").tap()
        assert page.evaluate("document.querySelector('.pdf-viewport').scrollWidth > innerWidth")
        page.get_by_role("button", name="Fit width").tap()
        page.get_by_role("button", name="Figure").tap()
        page.fill(".pdf-controls input", "40")
        page.keyboard.press("Enter")
        expect(page.locator(".pdf-notice")).to_contain_text("not found")
        page.fill(".pdf-controls input", "4")
        page.keyboard.press("Enter")
        expect(page.locator(".pdf-controls input")).to_have_value("2")
        expect(page.locator(".pdf-context")).to_contain_text("Room layout <script>")
        expect(page.locator(".pdf-context script")).to_have_count(0)
        page.locator(".pdf-context button").last.tap()
        expect(page.locator(".pdf-controls input")).to_have_value("1")
        page.keyboard.press("Escape")
        expect(page.locator("#doc canvas")).to_have_count(0)
        page.locator(".file-row").last.tap()
        expect(page.locator("#doc-save")).to_be_disabled()
        page.keyboard.press("Escape")
        page.fill("#kb-query", "absorb")
        page.keyboard.press("Enter")
        expect(page.locator(".excerpt")).to_contain_text("Soft surfaces")
        assert page.evaluate("calls.at(-1).body") == {"op": "search", "q": "absorb", "workspaceId": "space"}
        check_layout(page)
        if screenshots:
            page.screenshot(path=TESTS / "mobile-alpha-search.png", animations="disabled")
        page.tap(".file-row")
        expect(page.locator("#doc-content strong")).to_have_text("First")
        page.tap("#doc-more")
        expect(page.locator("#doc-content blockquote")).to_contain_text("listeners")
        page.tap("#doc-save")
        expect(page.locator("#doc-status")).to_have_text("Saved offline")
        assert page.evaluate("calls.at(-1).body.download") is True
        page.tap("#doc-save")
        expect(page.locator("#doc-status")).to_have_text("Already up to date")
        assert page.evaluate("calls.at(-1).body.ifVersion") == "v1"
        page.evaluate("window.bump=true")
        page.tap("#doc-save")
        expect(page.locator("#doc-status")).to_contain_text("file changed")
        check_layout(page)
        assert page.evaluate("doc.scrollWidth <= innerWidth")
        if screenshots:
            page.screenshot(path=TESTS / "mobile-alpha-reader.png", animations="disabled")
        page.tap("#doc-close")
        page.tap("#kb-local")
        page.tap("#kb-update-copies")
        expect(page.locator("#kb-update-progress")).to_contain_text("1 failed")
        expect(page.locator(".file-row")).to_contain_text("Previous copy kept")
        page.evaluate("window.holdCopy=true")
        page.tap("#kb-update-copies")
        page.wait_for_function("!!window.finishCopy")
        expect(page.locator("#kb-update-progress")).to_contain_text("0 / 1")
        page.tap("#kb-update-copies")
        page.evaluate("window.holdCopy=false;window.finishCopy()")
        expect(page.locator("#kb-update-progress")).to_contain_text("Cancelled")
        assert page.evaluate("calls.at(-1).body.ifVersion") == "v1"
        page.evaluate("window.bump=false")
        page.tap("#kb-update-copies")
        expect(page.locator("#kb-update-progress")).to_contain_text("1 unchanged")
        assert page.evaluate("calls.at(-1).body.ifVersion") == "v1"
        page.reload()
        page.evaluate("window.unreachable=true")
        context.set_offline(True)
        page.tap('[data-tab="knowledge"]')
        expect(page.locator("#connection")).to_have_text("Offline")
        page.tap("#kb-local")
        page.tap(".file-row")
        expect(page.locator("#doc-content blockquote")).to_contain_text("listeners")
        assert not page.evaluate("calls.some(c=>c.body.op==='read')")
        page.evaluate("window.unreachable=false")
        context.set_offline(False)
        page.tap("#doc-ask")
        expect(page.locator("#chat-source")).to_contain_text("Listening")
        page.fill("#message", "What is the main point?")
        page.tap("#chat-send")
        expect(page.locator(".live strong")).to_have_text("Sound")
        expect(page.locator(".live")).not_to_contain_text("Wrong request")
        expect(page.locator(".thinking div")).to_be_visible()
        assert page.evaluate("calls.find(c=>c.action==='chat-stream').body.knowledge") == {
            "docId": "paper", "workspaceId": "space", "version": "v1"}
        page.set_viewport_size({"width": 320, "height": 382})
        expect(page.locator("#chat-stop")).to_be_in_viewport()
        check_layout(page)
        page.set_viewport_size({"width": 390, "height": 815})
        if screenshots:
            page.screenshot(path=TESTS / "mobile-alpha-stream.png", animations="disabled")
        page.tap(".live summary")
        page.evaluate("""() => window.dispatchEvent(new CustomEvent("savalet:mobile-stream", {
            detail:{requestId:calls.find(c=>c.action==="chat-stream").requestId,
              event:{type:"thinking",text:" More context."}}}))""")
        expect(page.locator(".thinking div")).to_contain_text("More context.")
        expect(page.locator(".thinking div")).to_be_hidden()
        page.evaluate("window.complete()")
        expect(page.locator(".assistant table")).to_contain_text("Library")
        expect(page.locator(".assistant .thinking div")).to_be_hidden()
        expect(page.locator(".assistant li")).to_have_count(2)
        expect(page.locator(".assistant blockquote")).to_contain_text("rug")
        expect(page.locator(".assistant button.md-link")).to_contain_text("Reference")
        expect(page.locator(".assistant pre code")).to_contain_text("<script>42</script>")
        expect(page.locator(".assistant script, .assistant img, .assistant a")).to_have_count(0)
        expect(page.locator(".sources")).to_contain_text("Excerpt")
        expect(page.locator("#chat-source")).to_be_hidden()
        page.emulate_media(color_scheme="light")
        if screenshots:
            page.screenshot(path=TESTS / "mobile-alpha-markdown.png", animations="disabled")
        page.tap(".sources button")
        expect(page.locator("#doc-content strong")).to_have_text("First")
        page.tap("#doc-close")
        page.set_viewport_size({"width": 320, "height": 460})
        page.evaluate("messages.scrollTop = 0")
        assert page.evaluate("messages.scrollHeight > messages.clientHeight + 100")
        page.fill("#message", "Stop this message")
        page.tap("#chat-send")
        expect(page.locator(".live strong")).to_have_text("Sound")
        expect(page.locator(".live .thinking summary")).to_be_in_viewport()
        assert page.evaluate("messages.scrollTop > 100")
        page.evaluate("""() => {
          messages.scrollTop = 0;
          window.dispatchEvent(new CustomEvent("savalet:mobile-stream", {
            detail:{requestId:calls.filter(c=>c.action==="chat-stream").at(-1).requestId,
              event:{type:"text",text:" Another sentence."}}}));
        }""")
        expect(page.locator(".live .stream")).to_contain_text("Another sentence.")
        assert page.evaluate("messages.scrollTop === 0")
        page.tap("#chat-stop")
        expect(page.locator("#message")).to_have_value("Stop this message")
        expect(page.locator(".assistant")).to_have_count(1)
        args = page.evaluate("calls.filter(c=>c.action==='chat-stream'||c.action==='cancel').slice(-2)")
        assert args[0]["requestId"] == args[1]["requestId"]
        assert "knowledge" not in args[0]["body"] and "sources" not in str(args[0]["body"]["history"])
        page.fill("#message", "Another question")
        page.tap("#chat-send")
        expect(page.locator(".live .thinking summary")).to_be_in_viewport()
        page.evaluate("messages.scrollTop = 40; window.complete()")
        expect(page.locator(".assistant table")).to_have_count(2)
        assert page.evaluate("messages.scrollTop === 40")
        page.tap("#new-chat")
        expect(page.locator(".chat-empty")).to_be_visible()
        page.select_option("#history", index=1)
        expect(page.locator(".assistant table")).to_have_count(2)
        assert page.evaluate("messages.scrollTop > 100")
        page.reload()
        page.tap('[data-tab="chat"]')
        expect(page.locator(".assistant table")).to_have_count(2)
        assert page.evaluate("messages.scrollTop > 100")
        expect(page.locator(".thinking")).to_have_count(0)
        page.tap('[data-tab="knowledge"]')
        expect(page.locator("#kb-local")).to_contain_text("1")
        page.evaluate("window.denied=true")
        page.tap("#kb-refresh")
        expect(page.locator("#kb-local")).to_contain_text("0")
        page.tap('[data-tab="chat"]')
        expect(page.locator(".sources")).to_have_count(0)
        assert not errors, errors
        print("Passed: simulated native library grants, search, reading, offline paging and rollback, "
              "live Markdown and reasoning, cancellation, scoped sources and grant removal.")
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
                    native_background_expiry(engine, isolated[0])
                    native_chat(engine, isolated[0], flags.screenshots)
                    native_routes(engine, isolated[0], flags.screenshots)
                    native_library(engine, isolated[0], flags.screenshots)
            finally:
                engine.close()
