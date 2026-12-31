"""Run after building app-web-console. Requires Python Playwright and a Chromium browser."""
import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

HOST = Path(__file__).with_name("interaction-host.mjs").resolve()
LEARNING = "/api/admin/agent-learning"

# The other browser checks load this module before starting Playwright, too.
TEST_ROOT = HOST.parents[3] / "artifacts" / "tests"
TEST_ROOT.mkdir(parents=True, exist_ok=True)
BROWSER_TEMP = tempfile.TemporaryDirectory(prefix="browser-", dir=TEST_ROOT)
tempfile.tempdir = BROWSER_TEMP.name
os.environ.update({key: BROWSER_TEMP.name for key in ("TEMP", "TMP", "TMPDIR")})


@contextmanager
def isolated_server(home):
    node = shutil.which("node")
    if not node:
        raise RuntimeError("Node not found")
    env = {k: os.environ[k] for k in ("SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "SYSTEMDRIVE") if k in os.environ}
    env.update({k: home for k in ("USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "PATH", "SAVALET_HOME")})
    with subprocess.Popen([node, HOST], cwd=home, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as proc:
        try:
            origin = proc.stdout.readline().strip().rstrip("/")
            assert origin.startswith("http://127.0.0.1:"), origin
            yield origin
        finally:
            try:
                proc.communicate(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
                raise


def seed(home):
    stamp = datetime.now(timezone.utc) - timedelta(minutes=15)
    folder = Path(home, ".codex", "sessions", *stamp.strftime("%Y/%m/%d").split("/"))
    folder.mkdir(parents=True)
    def message(text):
        return dict(type="event_msg", timestamp=stamp.isoformat(), payload=dict(type="user_message", message=text))
    rows = [dict(type="session_meta", payload=dict(source="cli")),
            message("我拍人像时，风格偏爱低饱和度，镜头常用85mm定焦，后期习惯保留肤质。"),
            dict(type="response_item", payload=dict(text="X" * (15 * 1024**2))), message("现在是几点？")]
    with (folder / "rollout-isolated.jsonl").open("w", encoding="utf8") as out:
        for row in rows:
            out.write(json.dumps(row) + "\n")
    data = Path(home, ".local", "share", "opencode")
    data.mkdir(parents=True)
    db = sqlite3.connect(data / "opencode.db")
    try:
        with db:
            db.executescript("""
                CREATE TABLE session_v2(id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT);
                CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
                CREATE TABLE session_part(message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT,
                                          PRIMARY KEY(message_id, ordinal));
            """)
            for i, text in enumerate(["读书笔记怎么整理？", "读书笔记怎么整理？", "我整理乐谱时，标记偏好彩色圆点。"]):
                db.execute("INSERT INTO session_v2 VALUES (?,NULL,NULL)", (str(i),))
                db.execute("INSERT INTO session_message VALUES (?,?,'user',?,?)",
                           (str(i), str(i), int(stamp.timestamp()*1000), json.dumps({"text": text})))
    finally:
        db.close()


def check_settings_drafts(page, origin, t):
    body = page.locator(".v2-modal-body")
    dialog = page.locator("dialog.sv-removal")
    harness = origin + "/api/admin/harness-settings"
    rag = origin + "/api/admin/rag-settings"

    def open_tab(label):
        page.locator(".v2-modal-tab-label").filter(has_text=label).first.click()

    def cancel_reset(button, warning):
        button.click()
        expect(dialog).to_contain_text(warning)
        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        expect(button).to_be_focused()

    def reset(button):
        button.click()
        dialog.locator("button").last.click()
        expect(dialog).to_have_count(0)
        expect(body.locator('[data-settings-draft="saving"]')).to_have_count(0)

    for section, label in (("instructions", t("指令与性格", "Instructions")),
                           ("orchestration", t("编排与预算", "Orchestration"))):
        open_tab(t("安全与权限", "Security"))
        # Deliberately leave a saving panel. Its late whole-snapshot response
        # must not overwrite edits made in the destination panel.
        pending = []
        page.context.route(harness, lambda route: pending.append(route), times=1)
        body.locator('[data-setting="webSearch"] [role=switch]').click()
        open_tab(label)
        dialog.locator("button").last.click()
        if section == "instructions":
            body.locator("textarea").fill("Synthetic draft")
        else:
            body.locator("[role=switch]").click()
        with page.expect_response(harness):
            pending.pop().continue_()
        expect(body.locator(f'[data-settings-draft="{section}"]')).to_be_visible()
        save = body.locator(".v2-harness-actions .primary")
        save.click()
        expect(body.locator("[data-settings-draft]")).to_have_count(0)
        expect(save).to_be_disabled()
        before = page.request.get(harness).json()[section]
        if section == "instructions":
            assert before["custom_prompt"] == "Synthetic draft"
            body.locator("textarea").fill("New draft")
            warning = t("自定义指令", "custom instructions")
        else:
            assert not before["enable_model_router_fallback"]
            body.locator("input[type=range]").last.press("ArrowRight")
            warning = t("自动压缩阈值", "auto-compaction threshold")
        button = body.locator(".v2-harness-actions button").first
        cancel_reset(button, warning)
        assert page.request.get(harness).json()[section] == before
        expect(save).to_be_enabled()
        page.context.route(harness + "/reset", lambda route: route.fulfill(status=500, json={"error": "TEST_RESET_FAILURE"}), times=1)
        reset(button)
        expect(save).to_be_enabled()
        assert page.request.get(harness).json()[section] == before
        reset(button)
        expect(save).to_be_disabled()
        after = page.request.get(harness).json()[section]
        if section == "instructions":
            assert not after["custom_prompt"]
            expect(body.locator("textarea")).to_have_value("")
        else:
            assert after["enable_model_router_fallback"]

    # This time the first write has already committed. Delay only its response
    # until a second panel has saved a newer snapshot, then verify both writes.
    open_tab(t("安全与权限", "Security"))
    pending = []
    page.context.route(harness, lambda route: pending.append(route), times=1)
    body.locator('[data-setting="webSearch"] [role=switch]').click()
    open_tab(t("指令与性格", "Instructions"))
    dialog.locator("button").last.click()
    first = pending.pop()
    older = first.fetch()
    assert older.ok
    body.locator("textarea").fill("Saved while another response was delayed")
    body.locator(".v2-harness-actions .primary").click()
    expect(body.locator("[data-settings-draft]")).to_have_count(0)
    with page.expect_response(lambda r: r.url == harness and r.request.method == "GET", timeout=5000):
        first.fulfill(response=older)
    expect(body.locator("textarea")).to_have_value("Saved while another response was delayed")
    persisted = page.request.get(harness).json()
    assert persisted["instructions"]["custom_prompt"] == "Saved while another response was delayed"
    assert persisted["safety"] == older.json()["settings"]["safety"]

    open_tab(t("快捷键", "Shortcuts"))
    body.locator(".v2-kbd-record-btn").first.click()
    page.keyboard.press("Control+Shift+F8")
    button = body.locator(".v2-shortcut-reset-all")
    cancel_reset(button, t("自定义快捷键", "custom key bindings"))
    expect(body.locator(".v2-kbd-record-btn.customized")).to_contain_text("F8")
    reset(button)
    expect(body.locator(".v2-kbd-record-btn.customized")).to_have_count(0)

    open_tab(t("模型与 RAG", "Models & RAG"))
    body.locator(".v2-mc-subtab").nth(3).click()
    body.locator("select").select_option("mineru-cloud")
    body.locator("input[type=url]").fill("https://parser.example")
    body.locator("input[type=password]").fill("fixture")
    body.locator(".v2-rag-footer .v2-mc-primary").click()
    expect(body.locator("[data-settings-draft]")).to_have_count(0)
    expect(body.locator(".v2-rag-footer .v2-mc-primary")).to_be_disabled()
    button = body.locator(".v2-rag-footer .v2-btn-quiet")
    cancel_reset(button, t("密钥", "API key"))
    assert page.request.get(rag).json()["document_parser"]["has_mineru_api_key"]
    page.context.route(rag, lambda route: route.fulfill(status=500, json={"error": "TEST_RESET_FAILURE"}), times=1)
    reset(button)
    expect(body.locator(".v2-rag-root [role=alert]")).to_be_visible()
    assert page.request.get(rag).json()["document_parser"]["has_mineru_api_key"]
    reset(button)
    expect(body.locator("select")).to_have_value("builtin")
    assert not page.request.get(rag).json()["document_parser"]["has_mineru_api_key"]


def check_notifications(page, origin, t, desktop):
    area = page.locator('[data-setting="notify"]')
    switch = area.get_by_role("switch")
    button = area.get_by_role("button", name=t("发送测试提醒", "Send test alert"))
    feedback = area.get_by_role("status")
    deliveries = ["blocked", "unavailable", "sent"]
    url = origin + "/api/admin/desktop/window/test-attention"

    def respond(route):
        assert route.request.method == "POST"
        assert not route.request.post_data
        route.fulfill(json=dict(ok=True, delivery=deliveries.pop(0)))

    if desktop:
        page.route(url, respond)
    else:
        page.evaluate("""() => {
            window.testAlerts = [];
            window.Notification = class {
                static permission = "default";
                static requestPermission() { return Promise.resolve(this.permission = "granted") }
                constructor(title, options) { window.testAlerts.push([title, options.body]) }
            }
        }""")
    expect(switch).not_to_be_checked()
    expect(button).to_have_count(0)
    switch.focus()
    switch.press("Space")
    expect(switch).to_be_checked()
    expect(feedback).to_contain_text(t("已开启", "Alerts on"))
    page.locator(".v2-modal-tab").filter(has_text=t("跨端接入", "Interop")).first.click()
    page.locator(".v2-modal-tab-label").filter(has_text=t("常规", "General")).first.click()
    expect(switch).to_be_checked()
    if desktop:
        button.click()
        expect(feedback).to_contain_text(t("系统已拦截", "Notifications are blocked"))
        button.click()
        expect(feedback).to_contain_text(t("提醒发送失败", "Could not send"))
    button.click()
    expect(feedback).to_contain_text(t("已向系统请求", "requested from the system") if desktop
                                     else t("已向浏览器请求", "requested from the browser"))
    if desktop:
        assert not deliveries
        page.unroute(url, respond)
    else:
        assert page.evaluate("window.testAlerts") == [["Savalet", t("这是一条测试提醒。", "This is a test notification.")]]
    switch.click()
    expect(switch).not_to_be_checked()
    expect(button).to_have_count(0)


def check_desktop_navigation(page, origin, t):
    """Send the same events as the tray while the real settings forms are open."""
    def send(target):
        page.evaluate("""target => window.dispatchEvent(new CustomEvent('savalet:shell',
            {detail: {action: 'open', target, session_id: 'synthetic-session'}}))""", target)

    def instructions():
        send("settings")
        expect(page.locator('[data-setting="closeMode"]')).to_be_visible()
        page.locator(".v2-modal-tab-label").filter(has_text=t("指令与性格", "Instructions")).first.click()

    instructions()
    prompt = page.locator('[data-setting="prompt"] textarea')
    save = page.locator(".v2-harness-actions .primary")
    confirm = page.locator("dialog.sv-removal[open]")
    prompt.fill("Isolated instructions")
    page.keyboard.press("Control+n")
    page.keyboard.press("Control+,")
    for target in ("settings", "models", "plugins", "session", "discovery", "new_chat", "search"):
        send(target)
        expect(confirm).to_contain_text(t("放弃未保存的修改", "Discard unsaved changes"))
        page.keyboard.press("Escape")
        expect(confirm).not_to_be_visible()
        expect(prompt).to_have_value("Isolated instructions")

    page.set_viewport_size({"width": 730, "height": 740})
    harness = origin + "/api/admin/harness-settings"
    pending = []
    page.context.route(harness, lambda route: pending.append(route), times=1)
    save.click()
    expect(page.locator('[data-settings-draft="saving"]')).to_be_visible()
    send("models")
    expect(confirm).to_contain_text(t("保存时离开", "Leave while saving"))
    confirm.locator("button").first.click()
    pending.pop().fulfill(status=500, json={"error": "TEST_WRITE_FAILED"})
    expect(page.locator(".v2-toast")).to_contain_text(t("保存失败", "Could not save instructions"))
    expect(prompt).to_have_value("Isolated instructions")
    save.click()
    expect(page.locator("[data-settings-draft]")).to_have_count(0)
    assert page.request.get(harness).json()["instructions"]["custom_prompt"] == "Isolated instructions"

    # A second desktop command must not replace the action being confirmed.
    prompt.fill("Discard me")
    page.keyboard.press("Control+k")
    expect(page.locator(".v2-modal-search-input")).to_be_focused()
    send("plugins")
    expect(confirm).to_be_visible()
    send("new_chat")
    page.keyboard.press("Control+n")
    confirm.locator("button").last.click()
    expect(page.locator(".v2-plug-panel")).to_be_visible()
    # Repeat the hand-off with both a collapsed and an already open drawer.
    for _ in range(3):
        send("models")
        expect(page.locator(".v2-mc-subtabs")).to_be_visible()
        send("search")
        expect(page.locator(".v2-modal-backdrop")).not_to_be_visible()
        expect(page.locator(".v2-search-input")).to_be_focused()

    page.set_viewport_size({"width": 1390, "height": 948})
    instructions()
    expect(prompt).to_have_value("Isolated instructions")
    prompt.fill("Keep this draft")
    page.evaluate("window.dispatchEvent(new CustomEvent('savalet:shell', {detail: {action: 'closing'}}))")
    expect(page.locator("dialog.sv-close-choice")).to_be_visible()
    send("search")
    page.keyboard.press("Control+,")
    expect(confirm).not_to_be_visible()
    page.keyboard.press("Escape")
    expect(page.locator("dialog.sv-close-choice")).not_to_be_visible()
    expect(prompt).to_have_value("Keep this draft")
    send("new_chat")
    confirm.locator("button").last.click()
    expect(page.locator(".v2-composer-input")).to_be_focused()


def check_learning_modes(page, origin, t, restarted):
    url = origin + LEARNING
    panel = page.locator(".agent-learning")
    card = panel.locator(".agent-learning-client").filter(has_text="OpenCode")
    picker = card.locator(".agent-learning-picker")
    expect(picker.locator("button")).to_have_count(4)
    local, light, smart, deep = [picker.locator("button").nth(i) for i in range(4)]
    dialog = page.locator("dialog.sv-removal[open]")
    submit = dialog.locator("button").last
    state = card.locator(".agent-learning-policy [role=status]")

    def read():
        return page.request.get(url).json()

    def source(status, client="opencode"):
        return next(item for item in status["clients"] if item["client"] == client)

    def selected(button, mode):
        expect(button).to_have_attribute("aria-pressed", "true")
        status = read()
        assert source(status).get("mode", "local") == mode
        assert source(status, "codex").get("mode", "local") == "local"

    expect(panel.locator(".agent-learning-picker")).to_have_count(2)
    expect(panel.locator(".agent-learning-model")).to_contain_text("test.local")
    if restarted:
        selected(deep, "deep")

        def fail_reset(route):
            if route.request.method != "POST":
                return route.fallback()
            assert route.request.post_data_json == dict(action="set_mode", client="opencode", mode="local")
            route.fulfill(status=500, json={"error": "TEST_LOCAL_SAVE_FAILURE"})

        page.route(url, fail_reset)
        local.click()
        retry = state.get_by_role("button", name=t("重试", "Retry"))
        expect(retry).to_be_visible()
        selected(deep, "deep")
        page.unroute(url, fail_reset)
        retry.click()
        expect(state).to_have_text(t("已保存", "Saved"))
        selected(local, "local")
        expect(dialog).to_have_count(0)
        # Disabling a client must forget its grant even if recent history is enabled.
        smart.click()
        submit.click()
        selected(smart, "hybrid")
        toggle = card.get_by_role("switch")
        toggle.click()
        expect(picker).to_have_count(0)
        assert not source(read())["enabled"]
        toggle.click()
        selected(local, "local")
        return

    selected(local, "local")
    assert not (read().get("usage") or {}).get("requests")
    page.set_viewport_size({"width": 730, "height": 740})
    assert picker.evaluate("(e) => e.scrollWidth <= e.clientWidth")
    smart.press("Enter")
    for detail in ("OpenCode", "test-model", "test.local", t("经筛选", "screened"), t("计费", "charge"),
                   t("至多 3 条已确认偏好", "up to 3 approved preferences"), "stdio"):
        expect(dialog).to_contain_text(detail)
    page.keyboard.press("Escape")
    expect(smart).to_be_focused()
    selected(local, "local")

    light.click()
    expect(dialog).to_contain_text(t("不发送当前问题", "Current questions are not sent"))
    submit.click()
    selected(light, "light")
    assert not source(read()).get("legacy_mode")
    local.click()
    selected(local, "local")

    # Delay a failed write. No second change can slip past the prompt or the pending save.
    pending = []

    def hold_mode(route):
        if route.request.method == "POST" and route.request.post_data_json["action"] == "set_mode":
            pending.append(route)
        else:
            route.fallback()

    page.route(url, hold_mode)
    smart.click()
    submit.click()
    expect(state).to_have_text(t("保存中…", "Saving…"))
    expect(deep).to_be_disabled()
    expect(local).to_be_disabled()
    failed = pending.pop()
    before = read()
    assert failed.request.post_data_json == dict(action="set_mode", client="opencode", mode="hybrid",
                                                 model_id=before["model"]["id"], since=source(before)["since"], review_version=2)
    failed.fulfill(status=500, json={"error": "TEST_MODE_SAVE_FAILURE"})
    selected(local, "local")
    state.get_by_role("button", name=t("重试", "Retry")).click()
    expect(dialog).to_contain_text("test.local")
    submit.click()
    expect(state).to_have_text(t("保存中…", "Saving…"))
    assert len(pending) == 1
    pending.pop().continue_()
    expect(state).to_have_text(t("已保存", "Saved"))
    selected(smart, "hybrid")

    deep.click()
    expect(dialog).to_contain_text(t("本机命中时", "For every local match"))
    dialog.locator("button").first.click()
    selected(smart, "hybrid")
    page.set_viewport_size({"width": 1390, "height": 948})
    deep.click()
    submit.click()
    expect(state).to_have_text(t("保存中…", "Saving…"))
    # Remount before the grant is committed. Its initial read must wait for the write.
    page.locator(".v2-modal-tab").filter(has_text=t("安全与权限", "Security")).first.click()
    page.locator(".v2-modal-tab").filter(has_text=t("跨端接入", "Interop")).first.click()
    panel.locator("summary").first.click()
    expect(picker).to_have_count(0)
    pending.pop().continue_()
    page.unroute(url, hold_mode)
    selected(deep, "deep")
    panel.get_by_role("button", name=t("立即整理", "Check now")).click()
    usage = panel.locator(".agent-learning-usage")
    usage.locator("summary").click()
    expect(usage).to_contain_text(t("已分析", "Messages analyzed"))
    expect(panel.locator(".agent-learning-footer button").last).to_be_enabled(timeout=10000)
    total = read()["usage"]
    assert total["requests"] > 0 and total["analyzed"] > 0
    expect(usage.locator("summary")).to_contain_text(f'{total["input_tokens"] + total["output_tokens"]:,} tokens')

    # Simulate provider changes and outages. Capture expansion requests without writing grants.
    fixture = read()
    source(fixture, "cursor").update(enabled=True)
    expansions = []

    def simulate(route):
        if route.request.method == "POST":
            expansions.append(route.request.post_data_json)
        route.fulfill(json=fixture)

    def refresh():
        panel.locator(".agent-learning-modes button").last.click()
        expect(panel.locator(".agent-learning-picker")).to_have_count(0)
        panel.locator(".agent-learning-modes button").first.click()

    page.route(url, simulate)
    source(fixture).update(legacy_mode=True)
    refresh()
    expect(card).to_contain_text(t("仅归纳历史", "only analyzes history"))
    expect(picker.locator("button[aria-pressed=true]")).to_have_count(0)
    deep.click()
    expect(dialog).to_contain_text("stdio")
    page.keyboard.press("Escape")
    assert not expansions
    source(fixture).update(model_changed=True, legacy_mode=False)
    fixture["model"] = dict(id="other-model", label="other", host="changed.local", route="default")
    refresh()
    expect(panel.locator(".agent-learning-model")).to_contain_text(t("跟随对话中的默认模型", "default chat model"))
    expect(card).to_contain_text(t("发送已暂停", "Sending paused"))
    deep.click()
    expect(dialog).to_contain_text("changed.local")
    fixture["model"].update(id="replacement", label="replacement-model", route="simple")
    expect(panel.locator(".agent-learning-model")).to_contain_text(t("简单问答", "simple questions"), timeout=6500)
    expect(dialog).to_have_count(0, timeout=6500)
    expect(state).to_contain_text(t("确认已取消", "Confirmation canceled"))
    state.get_by_role("button", name=t("重试", "Retry")).click()
    expect(dialog).to_contain_text("replacement-model")
    page.keyboard.press("Escape")
    fixture["running"] = True
    source(fixture).update(model_changed=False, pending_messages=7, model_error="unavailable")
    source(fixture, "codex").update(mode="hybrid", can_backfill=True, stats=dict(sessions=1, messages=1, limited=True))
    refresh()
    expect(card).to_contain_text(t("模型暂不可用", "Model unavailable"))
    expect(card).to_contain_text(t("7 条发言等待", "Queued for model review · 7"))
    expect(local).to_be_enabled()
    expect(card.get_by_role("switch")).to_be_enabled()
    expect(panel.locator(".agent-learning-footer button").last).to_be_disabled()
    codex = panel.locator(".agent-learning-client").filter(has_text="Codex")
    extra = codex.get_by_role("button", name=t("补读近 7 天", "Read the last 7 days"))
    longer = codex.locator(".agent-history-deep button")
    fixture["running"] = False
    refresh()
    expect(panel.locator(".agent-learning-footer button").last).to_be_enabled()
    codex.locator(".agent-history-deep summary").click()
    expect(codex.locator(".agent-history-deep")).to_contain_text("changed.local")
    longer.click()
    extra.click()
    expect(codex.locator(".agent-history-confirm")).to_contain_text("changed.local")
    codex.locator(".agent-history-confirm button").last.click()
    expect(extra).to_be_enabled()
    assert expansions == [
        dict(action="deep_read_codex", mode="hybrid", model_id="replacement", review_version=2),
        dict(action="backfill", client="codex", mode="hybrid", model_id="replacement", review_version=2),
    ]
    extra.click()
    source(fixture, "codex").update(model_changed=True)
    expect(extra).to_be_disabled(timeout=6500)
    expect(codex.locator(".agent-history-confirm")).to_have_count(0)
    expect(longer).to_be_disabled()
    expect(codex).to_contain_text(t("如需补读", "To read more"))
    source(fixture).update(model_error="rejected", pending_messages=0)
    refresh()
    expect(card).to_contain_text(t("证据不足", "insufficient evidence"))
    expect(card.locator(".agent-learning-policy .agent-learning-alert")).to_have_count(0)
    fixture.pop("model")
    source(fixture, "codex").update(model_changed=False)
    refresh()
    expect(light).to_be_disabled()
    expect(smart).to_be_disabled()
    expect(deep).to_be_disabled()
    expect(local).to_be_enabled()
    expect(extra).to_be_disabled()
    expect(longer).to_be_disabled()
    panel.locator(".agent-learning-modes button").last.click()
    expect(panel.locator(".agent-learning-client").filter(has_text="Cursor").get_by_role("switch")).to_be_checked()
    expect(panel.locator(".agent-learning-picker")).to_have_count(0)
    page.unroute(url, simulate)
    panel.locator(".agent-learning-modes button").first.click()
    expect(smart).to_be_enabled()
    selected(deep, "deep")


def check(browser, lang, theme, home, restarted):
    t = lambda zh, en: zh if lang == "zh" else en
    errors, events = [], []
    with isolated_server(home) as origin, browser.new_context(
        color_scheme=theme, viewport={"width": 1390, "height": 948}, service_workers="block"
    ) as ctx:
        def intercept(route):
            req = route.request
            if not req.url.startswith(origin + "/"):
                errors.append("Unexpected external request")
                return route.abort()
            if not restarted and req.url == origin + "/health":
                res = route.fetch()
                return route.fulfill(response=res, json={**res.json(), "desktop_host": True})
            if not restarted and req.url == origin + "/api/admin/desktop/shell":
                return route.fulfill(json=dict(close_mode="ask", tray_available=True, hotkey="space", hotkey_active=True,
                                               companion_enabled=True, companion_visible=True, expanded=False,
                                               english=lang == "en", dark=theme == "dark", mac=False, asking=False))
            if not restarted and req.url == origin + "/api/admin/desktop/window/state":
                return route.fulfill(json=dict(maximized=False))
            if not restarted and req.url == origin + "/api/admin/desktop/update/auto":
                return route.fulfill(json=dict(version="0.0.0", mode="manual", phase="idle", can_download=False,
                                               next=None, installable=False, issue=None, received=0, total=None))
            if req.url == origin + LEARNING and req.method == "POST":
                events.append(req.post_data_json["action"])
                if events[-1] in ("backfill", "deep_read_codex"):
                    assert "mode" not in req.post_data_json and "model_id" not in req.post_data_json
                if len(events) == 1 and events[0] == "set_recent_default":
                    return route.fulfill(status=500, json={"error": "TEST_SAVE_FAILURE"})
            route.continue_()
        ctx.route("**/*", intercept)
        page = ctx.new_page()
        if not restarted:
            page.add_init_script("window.__SAVALET_WEBVIEW__ = true;")
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" and "500" not in msg.text else None)
        page.add_init_script(f"localStorage.setItem('savalet.theme','{theme}');localStorage.setItem('savalet.lang','{lang}');"
                             "window.violations=[];document.addEventListener('securitypolicyviolation',e=>violations.push(e.violatedDirective));")
        assert "content-security-policy" in page.goto(origin).headers
        page.wait_for_timeout(950)
        for skip in ("跳过", "Skip", "Skip intro"):
            button = page.get_by_text(skip, exact=True).first
            if button.is_visible():
                button.click()
        if not restarted:
            check_desktop_navigation(page, origin, t)
        page.locator("button.v2-footer-settings-btn").click()
        check_notifications(page, origin, t, not restarted)
        if not restarted:
            check_settings_drafts(page, origin, t)
        page.locator(".v2-modal-tab").filter(has_text=t("跨端接入", "Interop")).first.click()
        panel = page.locator(".agent-learning")
        panel.locator("summary").first.click()
        checkbox = panel.locator(".agent-learning-history input")
        card = panel.locator(".agent-learning-client").filter(has_text="Codex")
        other = panel.locator(".agent-learning-client").filter(has_text="OpenCode")
        if restarted:
            expect(checkbox).to_be_checked()
            expect(card.locator("[role=switch]")).to_have_attribute("aria-checked", "true")
            expect(other.locator("[role=switch]")).to_have_attribute("aria-checked", "true")
            assert not events
        else:
            status = panel.locator(".agent-learning-history [role=status]")
            expect(checkbox).not_to_be_checked()
            checkbox.click()
            expect(status).to_have_text(t("保存失败，请重试", "Couldn’t save. Try again."))
            expect(checkbox).not_to_be_checked()
            card.locator("[role=switch]").click()
            expect(card).to_contain_text(t("授权期内没有可用的发言", "No usable messages"), timeout=10000)
            checkbox.click()
            expect(status).to_have_text(t("已保存", "Saved"))
            extend = card.get_by_role("button", name=t("补读近 7 天", "Read the last 7 days"))
            extend.click()
            card.locator(".agent-history-confirm button").first.click()
            assert events == ["set_recent_default", "configure", "set_recent_default"]
            extend.click()
            card.locator(".agent-history-confirm button").last.click()
            expect(card).to_contain_text(t("部分记录", "partial"), timeout=10000)
            expect(card).to_contain_text(t("未参与归纳", "exceeded the read limit"))
            assert not ctx.request.get(origin + "/api/admin/profile?status=draft").json()["entries"]
            card.locator(".agent-history-deep summary").click()
            card.locator(".agent-history-deep button").click()
            expect(card).to_contain_text(t("2 条发言", "2 user messages"), timeout=10000)
            expect(card).to_contain_text(t("3 条待审建议", "3 new suggestions"))
            panel.get_by_role("button", name=t("立即整理", "Check now")).click()
            expect(card).to_contain_text(t("上次新增", "Last added"), timeout=10000)
            assert events[-3:] == ["backfill", "deep_read_codex", "scan"]
            other.locator("[role=switch]").click()
            expect(other).to_contain_text(t("3 条发言", "3 user messages"), timeout=10000)
            expect(other).to_contain_text(t("去重后 2 条发言", "2 distinct messages"))
            expect(other).to_contain_text(t("1 条待审建议", "1 new suggestion"))
        if not restarted:
            for label in ("Antigravity", "Antigravity CLI", "Qoder", "WorkBuddy"):
                toggle = panel.get_by_role("switch", name=t("学习对话偏好 · ", "Learn from ") + label, exact=True)
                expect(toggle).not_to_be_checked()
                toggle.click()
                expect(toggle).to_be_checked()
                expect(toggle.locator("..")).to_contain_text(
                    t("未找到本机记录", "No local records found"))
                if label in ("Qoder", "WorkBuddy"):
                    panel.locator(".agent-learning-modes button").last.click()
                    expect(toggle).not_to_be_checked()
                    panel.locator(".agent-learning-modes button").first.click()
                toggle.click()
                expect(toggle).not_to_be_checked()
        check_learning_modes(page, origin, t, restarted)
        panel.get_by_role("button", name=t("查看待审建议", "Review suggestions")).click()
        expect(page.locator("#prof-tab-draft")).to_have_attribute("aria-selected", "true")
        expect(page.locator("#prof-tab-draft .prof-tab-count")).to_have_text("4")
        assert not ctx.request.get(origin + "/api/admin/profile?status=active").json()["entries"]
        if restarted:
            page.get_by_role("button", name=t("采纳", "Accept"), exact=True).first.click()
            expect(page.locator("#prof-tab-draft .prof-tab-count")).to_have_text("3")
            assert len(ctx.request.get(origin + "/api/admin/profile?status=active").json()["entries"]) == 1
        page.locator('button[title="' + t("发现", "Discover") + '"]').first.click()
        form = page.locator(".discover-form")
        if not restarted:
            # New profiles start with no subscriptions. Exercise both controls without fetching feeds.
            form.get_by_role("button", name=t("全选", "All"), exact=True).click()
            form.get_by_role("button", name=t("清空", "Clear"), exact=True).click()
            entry = form.locator(".discover-add input")
            entry.fill("camera,nature")
            entry.press("Enter")
            first = form.locator(".discover-topic").first
            first.locator("button").first.click()
            entry.fill("abandoned")
            entry.press("Escape")
            expect(first).to_contain_text("camera")
            first.locator("button").first.click()
            entry.fill("nature")
            expect(form.locator(".primary")).to_be_disabled()
            entry.fill("film")
            form.locator(".primary").click()
            expect(form).not_to_be_visible()
        page.get_by_role("button", name=t("兴趣与来源", "Interests & sources")).first.click()
        expect(form.locator(".discover-topic")).to_have_count(2)
        expect(form.locator(".discover-topic").first).to_contain_text("film")
        expect(form.locator(".discover-topic").last).to_contain_text("nature")
        assert not page.evaluate("window.violations")
        assert not errors, errors


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", default="chromium", choices=["chrome", "msedge", "chromium"])
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=parser.parse_args().channel)
        for language in ("zh", "en"):
            for mode in ("light", "dark"):
                with tempfile.TemporaryDirectory(prefix="savalet-ui-") as directory:
                    seed(directory)
                    for restart in (False, True):
                        check(browser, language, mode, directory, restart)
                print("PASS", language, mode, "including restart", flush=True)
        browser.close()
