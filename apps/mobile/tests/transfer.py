"""Phone capture and submission UI. Only Android and desktop replies are simulated."""
import argparse
import tempfile

from playwright.sync_api import expect, sync_playwright
from interaction import TESTS, peer


BRIDGE = r"""
window.submissions = [];
window.unexpected = [];
window.upload = true;
window.receipts = [];
window.currentVersion = "v1";
window.share = {id:"one", subject:"Lens notes", text:"https://b23.tv/example #light"};
window.__TAURI_INTERNALS__ = {invoke: async (_, {action, body, handle}) => {
  const ok = data => ({status:200, data});
  const fail = (status, error) => ({status, data:{error}});
  const token = "x".repeat(43);
  const document = (id, version) => {
    const title = "Mobile-" + (id === "draft" ? "a" : "b").repeat(36) + ".md";
    return {workspaceId:"shared",docId:id,readable:true,version,title,path:title};
  };
  if (action === "deliver_revocations" && !handle && !Object.keys(body).length) return ok({pending:0});
  if (action === "share" && !handle) return ok(window.share || {});
  if (action === "share_ack" && !handle && body.id === window.share?.id) {
    window.share = null;
    return ok({});
  }
  if (action === "pair") return ok({token,libraryId:"demo",deviceId:"phone",scope:"mobile-demo",
    access:"read",confirmRequired:true});
  if (handle !== token) { unexpected.push(action); return fail(403,"forbidden"); }
  if (action === "confirm") return ok({ok:true,capabilities:{knowledge:true,upload:window.upload}});
  if (action === "knowledge") {
    if (body.op === "list") return ok({workspaces:[
      {id:"shared",name:"Shared",writable:true},{id:"protected",name:"Read only",writable:false}
    ]});
    if (body.op === "files" && body.workspaceId === "shared") {
      window.listedVersion = currentVersion;
      return ok({items:[document("draft",currentVersion),document("legacy","v1")]});
    }
    if (body.op === "read" && body.workspaceId === "shared") {
      const item = document(body.docId,body.version);
      // The legacy file has the same name pattern but no explicit edit grant.
      if (body.docId === "draft") item.editable = true;
      if (!item.editable) return ok({item,text:"Older note"});
      if (body.version !== currentVersion) return fail(409,"document_changed");
      return ok({item,text:currentVersion === "v1" ? "Desktop original" : "Desktop changed"});
    }
  }
  if (action === "transfer") {
    if (body.op === "status") return ok({receipts});
    if (body.op === "submit") {
      submissions.push(body);
      if (!upload) return fail(403,"upload_disabled");
      if (body.docId && body.version !== currentVersion) return fail(409,"document_changed");
      if (window.pause) await new Promise(resolve => window.resumeSubmit = resolve);
      const receipt = {id:"r1",status:"pending",title:document("draft","v1").title};
      window.receipts = [receipt];
      return ok({receipt});
    }
  }
  unexpected.push(action);
  return fail(400,"invalid_request");
}};
"""


def check(browser, origin, english):
    def tr(zh, en):
        return en if english else zh

    errors = []
    with browser.new_context(locale=tr("zh-CN", "en-US"), color_scheme=tr("light", "dark"),
                             is_mobile=True, has_touch=True, viewport={"width": 320, "height": 690}) as context:
        context.add_init_script(BRIDGE)
        page = context.new_page()
        page.set_default_timeout(5000)
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("request", lambda req: errors.append("external request") if not req.url.startswith(origin + "/") else None)
        page.goto(origin)

        def fit():
            assert page.evaluate("""document.documentElement.scrollWidth <= innerWidth &&
              Array.from(document.querySelectorAll("dialog[open]")).every(d => d.scrollWidth <= d.clientWidth + 1)""")

        def tab(name):
            page.tap('[data-tab="' + name + '"]')

        # A share opens an editable preview only. It must not pair, upload or follow the link.
        expect(page.locator("#share-source")).to_contain_text(tr("哔哩哔哩", "Bilibili"))
        note = "Lens notes\n\nhttps://b23.tv/example #light"
        expect(page.locator("#text")).to_have_value(note)
        expect(page.locator("#notes li")).to_have_count(0)
        fit()
        note += "\nKeep evening colors"
        page.fill("#text", note)
        page.tap("#confirm")
        page.wait_for_function("window.share === null")
        expect(page.locator("#notes .preview")).to_contain_text("Keep evening colors")
        expect(page.locator("#interests")).to_contain_text("#light")
        assert not page.evaluate("submissions.length")

        tab("sync")
        page.tap("#connect")
        page.fill("#code", "https://127.0.0.1:8789|" + "a"*64 + "|" + "b"*24)
        page.tap("#confirm")
        expect(page.locator("#connection")).to_have_text(tr("电脑在线 · 直连", "Online · direct"))
        tab("library")
        page.tap("#notes .preview")
        page.tap("#note-upload")
        expect(page.locator("#transfer-folder option")).to_have_count(1)
        expect(page.locator("#transfer-folder")).to_have_value("shared")
        expect(page.locator("#transfer-text")).to_have_value(note)
        expect(page.locator("#transfer-local")).to_be_hidden()
        fit()
        page.evaluate("window.upload=false")
        page.tap("#transfer-send")
        expect(page.locator("#transfer-info")).to_contain_text(tr("允许提交", "Allow submissions"))
        expect(page.locator("#transfer-text")).to_have_value(note)
        expect(page.locator("#transfer-send")).to_be_enabled()
        page.evaluate("window.upload=true; window.pause=true")
        page.tap("#transfer-send")
        page.wait_for_function("typeof resumeSubmit === 'function'")
        expect(page.locator("#transfer-send")).to_be_disabled()
        expect(page.locator("#transfer-close")).to_be_disabled()
        assert page.locator("#transfer-text").evaluate("el=>el.readOnly")
        first, retry = page.evaluate("submissions")
        assert first == retry and first["workspaceId"] == "shared" and first["text"] == note
        assert set(first) == {"op", "nonce", "workspaceId", "text"}
        page.evaluate("window.pause=false; resumeSubmit()")
        expect(page.locator("#transfer")).to_be_hidden()
        expect(page.locator("#notice")).to_contain_text(tr("等待电脑确认", "Awaiting approval"))
        expect(page.locator("#notes li")).to_have_count(1)

        tab("sync")
        page.tap("#refresh-access")
        expect(page.locator("#receipts")).to_contain_text(tr("等待电脑确认", "Awaiting approval"))
        page.evaluate("receipts[0].status='saved'")
        page.tap("#refresh-access")
        expect(page.locator("#receipts")).to_contain_text(tr("已写入", "Saved"))
        fit()

        # The filename cannot authorize edits. Only the fresh read carries editable:true.
        tab("knowledge")
        page.locator(".file-row", has_text="Shared").tap()
        page.locator(".file-row").last.tap()
        expect(page.locator("#doc-content")).to_contain_text("Older note")
        expect(page.locator("#doc-edit")).to_be_hidden()
        page.tap("#doc-close")
        page.locator(".file-row").first.tap()
        expect(page.locator("#doc-content")).to_contain_text("Desktop original")
        page.tap("#doc-edit")
        expect(page.locator("#transfer-folder")).to_be_disabled()
        expect(page.locator("#transfer-text")).to_have_value("Desktop original")
        expect(page.locator("#transfer-send")).to_be_disabled()
        expect(page.locator("#transfer-local")).to_be_visible()
        fit()
        revision = "Proposed revision only"
        page.fill("#transfer-text", revision)
        page.evaluate("window.currentVersion='v2'")
        page.tap("#transfer-send")
        expect(page.locator("#transfer-info")).to_contain_text(tr("原文有变化", "Source changed"))
        expect(page.locator("#transfer-text")).to_have_value(revision)
        fit()
        submitted = page.evaluate("submissions.at(-1)")
        assert submitted == {"op": "submit", "workspaceId": "shared", "nonce": submitted["nonce"],
                             "text": revision, "docId": "draft", "version": "v1"}
        assert submitted["nonce"] != first["nonce"]
        page.tap("#transfer-close")
        expect(page.locator("#doc-content")).to_contain_text("Desktop original")
        page.tap("#doc-close")
        assert page.evaluate("submissions.length === 3 && currentVersion === 'v2'")

        # After a fresh read the owner may still edit the file before approving the revision.
        page.tap("#kb-refresh")
        page.wait_for_function("window.listedVersion === 'v2'")
        expect(page.locator("#kb-refresh")).to_be_enabled()
        page.locator(".file-row").first.tap()
        expect(page.locator("#doc-content")).to_contain_text("Desktop changed")
        page.tap("#doc-edit")
        expect(page.locator("#transfer-text")).to_have_value("Desktop changed")
        page.fill("#transfer-text", "Second proposal")
        page.tap("#transfer-send")
        expect(page.locator("#transfer")).to_be_hidden()
        expect(page.locator("#doc")).to_be_hidden()
        expect(page.locator("#notice")).to_contain_text(tr("等待电脑确认", "Awaiting approval"))
        assert page.evaluate("""submissions.length === 4 && submissions[3].version === 'v2' &&
          submissions[3].text === "Second proposal" && submissions[3].nonce !== submissions[2].nonce""")
        page.evaluate("window.currentVersion='v3'; receipts[0].status='conflict'")
        tab("sync")
        page.tap("#refresh-access")
        expect(page.locator("#receipts")).to_contain_text(tr("保留手机副本", "local copy kept"))
        fit()
        tab("library")
        expect(page.locator("#notes li")).to_have_count(3)
        expect(page.locator("#notes")).to_contain_text("Second proposal")
        expect(page.locator("#notes")).to_contain_text(revision)
        expect(page.locator("#notes")).to_contain_text("Keep evening colors")
        assert page.evaluate("submissions.length === 4 && currentVersion === 'v3'")
        assert not page.evaluate("unexpected")
        assert not errors, errors
        print("PASS mobile transfer", tr("zh light", "en dark"), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--channel", default="msedge")
    flags = parser.parse_args()
    with tempfile.TemporaryDirectory(dir=TESTS, prefix="mobile-transfer-") as home, sync_playwright() as pw:
        browser = pw.chromium.launch(channel=flags.channel)
        try:
            with peer(home) as args:
                for en in [False, True]:
                    check(browser, args[0], en)
        finally:
            browser.close()
