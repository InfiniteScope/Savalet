"""Exercise local document selection, interruption, reopening, search and removal.
Only the native Tauri bridge is simulated. Browser storage and production UI are real.
"""
import argparse
import tempfile
from playwright.sync_api import expect, sync_playwright
from interaction import TESTS, peer, check_layout


BRIDGE = r"""
window.calls = [];
window.__TAURI_INTERNALS__ = {invoke: async (_, {action, body}) => {
  const ok = data => ({status:200, data});
  calls.push([action,body]);
  if (action === "share") return ok({});
  if (action === "pair") return ok({token:"x".repeat(43), libraryId:"demo", deviceId:"phone",
    scope:"mobile-demo", access:"read", chat:true, chatTarget:"Test computer", confirmRequired:true});
  const capabilities = {stream:true, knowledge:true, autoKnowledge:true};
  if (action === "confirm") return ok({ok:true, capabilities});
  if (action === "transfer" && body.op === "status") return ok({capabilities, receipts:[], workspaces:[]});
  if (action === "knowledge") {
    if (!navigator.onLine || window.fail) return {status:503,data:{error:"unavailable"}};
    if (body.op === "list") return ok({workspaces:window.revoked?[]:[{id:"w",name:"Reading journal"}]});
    const items = ["Old map", "Guide", "Archive"].map((title,i)=>({title,docId:"doc"+i,workspaceId:"w",
      version:"v1", readable:i!==2, path:"long-directory-name/section/"+title+".md"}));
    if (body.op === "files") return ok({items});
    if (body.op === "read") {
      const item = items.find(x => x.docId===body.docId);
      if (item.docId==="doc1" && window.hold) {
        await new Promise(resolve=>{window.resume=resolve});
      }
      if (body.ifVersion === item.version) return ok({item,text:"",unchanged:true});
      if (!body.cursor) return ok({item,text:"First page.\n\n"+"Additional context.\n\n".repeat(90), next:"p2"});
      return ok({item,text:item.docId==="doc1"?"The observatory closes at 8 PM. 天文台夜间八点闭馆。":"Keep a spare compass.",next:null});
    }
  }
  if (action === "chat-stream" && navigator.onLine && body.message==="Computer request")
    return ok({type:"done", text:"PC answered"});
  if (action === "chat" || action === "chat-stream") throw Error("offline question disclosed");
  return {status:403,data:{error:"unavailable"}};
}};
"""


def exercise(browser, origin, english, screenshots):
    def tr(zh, en):
        return en if english else zh

    errors = []
    with browser.new_context(locale=tr("zh-CN", "en-US"), color_scheme=tr("light", "dark"),
                             viewport={"width": tr(360, 320), "height": tr(720, 640)},
                             is_mobile=True, has_touch=True) as context:
        context.add_init_script(BRIDGE)
        page = context.new_page()
        page.set_default_timeout(6500)
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("request", lambda req: errors.append("external") if not req.url.startswith(origin + "/") else None)

        def photo(name):
            check_layout(page)
            if screenshots:
                page.screenshot(animations="disabled", path=TESTS / f"offline-{'en' if english else 'zh'}-{name}.png")

        page.goto(origin)
        page.tap('[data-tab="knowledge"]')
        page.tap("#kb-connect")
        page.fill("#code", "https://127.0.0.1:8789|" + "a"*64 + "|" + "b"*24)
        page.tap("#confirm")
        page.locator(".file-row").filter(has_text="Reading journal").tap()
        page.tap("#kb-select-files")
        rows = page.locator("#kb-items [role=checkbox]")
        expect(rows).to_have_count(3)
        expect(rows.last).to_be_disabled()
        rows.nth(0).tap()
        rows.nth(1).tap()
        expect(page.locator("#kb-download-files")).to_contain_text("2")
        photo("select")
        page.evaluate("window.hold=true")
        page.tap("#kb-download-files")
        page.wait_for_function("typeof window.resume==='function'")
        page.tap("#kb-update-copies")
        page.evaluate("window.hold=false; window.resume()")
        expect(page.locator("#kb-update-progress")).to_contain_text(tr("已取消", "Cancelled"))
        expect(page.locator("#kb-local")).to_contain_text("1")
        expect(rows.nth(1)).to_have_attribute("aria-checked", "true")
        page.tap("#kb-download-files")
        expect(page.locator("#kb-local")).to_contain_text("2")
        expect(page.locator("#kb-update-progress")).to_contain_text(tr("已下载 1", "1 downloaded"))
        photo("saved")
        # Simulate a disconnected PC, even though Android reports an active network.
        page.evaluate("window.fail=true")
        page.tap("#kb-refresh")
        expect(page.locator("#kb-local")).to_have_attribute("aria-pressed", "true")
        page.tap('[data-tab="chat"]')
        expect(page.locator("#chat-route")).to_have_value("local")
        page.fill("#message", "What about the compass?")
        page.tap("#chat-send")
        expect(page.locator(".local-answer")).to_contain_text("spare compass")
        assert not page.evaluate("calls.some(([a])=>a.startsWith('chat'))")
        page.reload()
        context.set_offline(True)
        page.tap('[data-tab="knowledge"]')
        expect(page.locator("#kb-local")).to_have_attribute("aria-pressed", "true")
        expect(page.locator(".file-row")).to_have_count(2)
        page.fill("#kb-query", tr("天文台", "observatory"))
        page.keyboard.press("Enter")
        expect(page.locator(".file-row")).to_have_count(1)
        answer = tr("夜间八点闭馆", "8 PM")
        expect(page.locator(".excerpt")).to_contain_text(answer)
        photo("results")
        page.tap(".file-row")
        expect(page.locator("#doc-content")).to_contain_text("天文台")
        expect(page.locator("#doc-content mark")).to_be_in_viewport()
        expect(page.locator("#doc-save")).to_be_disabled()
        expect(page.locator("#doc-ask")).to_have_text(tr("问本机", "Ask phone"))
        assert not page.evaluate("calls.some(([a,b]) => a==='knowledge' && b.op==='read')")
        photo("reader")
        page.tap("#doc-ask")
        expect(page.locator("#chat-route")).to_have_value("local")
        expect(page.locator("#chat-source")).to_contain_text("Guide")
        page.fill("#message", tr("天文台什么时间闭馆？", "When does the observatory close?"))
        page.tap("#chat-send")
        expect(page.locator(".local-answer")).to_contain_text(answer)
        photo("answer")
        page.tap("#messages .sources button")
        expect(page.locator("#doc-content")).to_contain_text("天文台")
        expect(page.locator("#doc-content mark")).to_be_in_viewport()
        assert not page.evaluate("calls.some(([a,b]) => a.startsWith('chat') || a==='knowledge' && b.op==='read')")
        context.set_offline(False)
        expect(page.locator("#doc-save")).to_be_enabled()
        expect(page.locator("#doc-ask")).to_have_text(tr("问电脑", "Ask computer"))
        page.tap("#doc-close")
        expect(page.locator("#chat-route")).to_have_value("local")
        page.select_option("#chat-route", "auto")
        expect(page.locator(".local-answer")).to_have_count(0)
        page.fill("#message", "Computer request")
        page.tap("#chat-send")
        expect(page.locator("#messages")).to_contain_text("PC answered")
        assert page.evaluate("calls.filter(([a]) => a.startsWith('chat')).map(([,b])=>b)") == [
            {"message":"Computer request", "history":[], "autoKnowledge":True, "knowledge":{}}]
        page.select_option("#chat-route", "local")
        expect(page.locator(".local-answer")).to_contain_text(answer)
        page.tap('[data-tab="knowledge"]')
        page.fill("#kb-query", "unrelated")
        page.keyboard.press("Enter")
        expect(page.locator(".file-row")).to_have_count(0)
        page.fill("#kb-query", "")
        expect(page.locator(".file-row")).to_have_count(2)
        page.evaluate("window.revoked=true")
        context.set_offline(False)
        page.tap("#kb-refresh")
        expect(page.locator("#kb-local")).to_contain_text("0")
        expect(page.locator(".file-row")).to_have_count(0)
        page.tap('[data-tab="chat"]')
        expect(page.locator(".local-answer")).to_have_count(0)
        context.set_offline(True)
        page.tap('[data-tab="library"]')
        page.tap("#empty-action")
        page.fill("#text", "Return the telescope on Saturday. [link](https://invalid.test)")
        page.tap("#confirm")
        expect(page.locator("#notes")).to_contain_text("telescope")
        page.tap('[data-tab="chat"]')
        expect(page.locator("#chat-route")).to_have_value("local")
        page.fill("#message", "telescope")
        page.tap("#chat-send")
        expect(page.locator(".local-answer")).to_contain_text("Saturday")
        expect(page.locator(".local-answer a")).to_have_count(0)
        page.tap("#messages .sources button")
        expect(page.locator("#content")).to_contain_text("Saturday")
        assert page.evaluate("calls.filter(([a])=>a.startsWith('chat')).length") == 1
        assert not errors, errors
        print("PASS offline", tr("zh light", "en dark"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--channel", default="msedge")
    parser.add_argument("--screenshots", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(dir=TESTS, prefix="offline-") as home:
        tempfile.tempdir = home
        with sync_playwright() as pw, peer(home) as (origin, _, _):
            browser = pw.chromium.launch(channel=args.channel)
            try:
                for english in (False, True):
                    exercise(browser, origin, english, args.screenshots)
            finally:
                browser.close()
