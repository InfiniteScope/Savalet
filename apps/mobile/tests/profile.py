"""Run the production phone profile panel with an isolated, simulated Android bridge."""
import tempfile
from playwright.sync_api import expect, sync_playwright
from interaction import peer, TESTS


def check(browser, origin, en):
    tr = lambda zh, english: english if en else zh
    errors = []
    with browser.new_context(locale=tr("zh-CN", "en-US"), viewport={"width": 320, "height": 690},
                             is_mobile=True, has_touch=True, color_scheme=tr("light", "dark")) as context:
        context.add_init_script(r"""
        window.calls = [];
        window.granted = false;
        window.drafts = [];
        window.__TAURI_INTERNALS__ = {invoke: async (_, {action,body}) => {
          const ok = data => ({status:200, data});
          const fail = (status,error) => ({status, data:{error}});
          if (action === "pair") return ok({token:"x".repeat(43), libraryId:"demo", deviceId:"phone",
            scope:"mobile-demo", access:"read", confirmRequired:true});
          if (action === "confirm") return ok({ok:true, capabilities:{stream:true}});
          if (action !== "profile") return fail(403, "unavailable");
          calls.push(body);
          if (!granted) return fail(403, "profile_disabled");
          if (window.pause) await new Promise(resolve => window.resume = resolve);
          if (body.op === "list") {
            const active = [{id:"A", category:"interest", label:"<img src=x>", status:"active", version:"1",
              value:"Wildflowers " + "a".repeat(390)}];
            const entries = (body.status === "active" ? active : drafts).filter(x=>x.value.includes(body.q));
            return ok({active:1, drafts:drafts.length, entries});
          }
          if (window.fail) return fail(409, "profile_changed");
          if (body.op === "propose") {
            drafts = [{id:"draft", category:body.category, label:body.label, value:body.value, status:"draft", version:"2"}];
            return ok({ok:true});
          }
          if (body.op === "withdraw" && body.id === "draft" && body.version === "2") {
            drafts = [];
            return ok({ok:true});
          }
          throw Error("unexpected action");
        }};
        """)
        page = context.new_page()
        page.on("pageerror", lambda err: errors.append(str(err)))
        page.set_default_timeout(5500)
        page.goto(origin)
        panel = page.locator(".sv-profile")
        btn = lambda zh, english: panel.get_by_role("button", name=tr(zh, english), exact=True)
        def fit():
            assert panel.evaluate("el => el.scrollWidth <= innerWidth && el.querySelector('.sv-profile-body').scrollWidth <= innerWidth")
        page.tap("#open-profile")
        btn("连接电脑", "Connect").tap()
        expect(page.locator("#sheet")).to_be_visible()
        page.fill("#code", "https://127.0.0.1:8789|" + "a"*64 + "|" + "b"*24)
        page.tap("#confirm")
        expect(page.locator("#connection")).to_have_text(tr("电脑在线 · 直连", "Online · direct"))
        page.tap("#open-profile")
        expect(panel).to_contain_text(tr("保存授权", "save access"))
        page.evaluate("window.granted=true")
        btn("重新检查", "Retry").tap()
        expect(panel).to_contain_text("Wildflowers")
        expect(panel.locator("img")).to_have_count(0)
        fit()
        search = panel.get_by_role("searchbox")
        search.fill("zzz")
        btn("搜索", "Search").tap()
        expect(panel).to_contain_text(tr("未找到匹配项", "No matches"))
        search.fill("")
        page.keyboard.press("Enter")
        btn("据此建议", "Use as template").tap()
        expect(panel.locator("textarea")).to_have_value("Wildflowers " + "a"*390)
        btn("取消", "Cancel").tap()
        btn("新增建议", "New suggestion").tap()
        field = panel.locator("textarea")
        field.fill("Show me an example.")
        fit()
        assert field.evaluate("el => el.clientWidth >= el.parentElement.clientWidth - 3")
        page.once("dialog", lambda dialog: dialog.dismiss())
        page.keyboard.press("Escape")
        expect(field).to_have_value("Show me an example.")
        page.evaluate("window.fail=true")
        btn("提交建议", "Submit").tap()
        expect(panel).to_contain_text(tr("建议已变化", "suggestion changed"))
        expect(field).to_have_value("Show me an example.")
        page.evaluate("window.fail=false")
        btn("提交建议", "Submit").tap()
        expect(panel).to_contain_text("Show me an example.")
        btn("修改", "Edit").tap()
        field.fill("Keep the example brief.")
        page.evaluate("window.pause=true")
        btn("提交建议", "Submit").tap()
        expect(btn("提交建议", "Submit")).to_be_disabled()
        assert page.evaluate("calls.at(-1).id === 'draft' && calls.at(-1).version === '2'")
        page.evaluate("window.pause=false;window.resume()")
        expect(panel).to_contain_text("Keep the example brief.")
        btn("撤回", "Withdraw").tap()
        btn("确认撤回", "Withdraw").tap()
        expect(panel).to_contain_text(tr("暂无待审建议", "No suggestions yet"))
        btn("关闭", "Close").tap()
        expect(panel).to_be_hidden()
        page.evaluate("window.pause=true;window.resume=null")
        page.tap("#open-profile")
        page.wait_for_function("window.resume != null")
        btn("关闭", "Close").tap()
        page.evaluate("window.pause=false;window.resume()")
        expect(panel.locator(".sv-profile-body")).to_be_empty()
        assert page.evaluate("!JSON.stringify([localStorage,sessionStorage]).includes('Wildflowers')")
        page.reload()
        page.evaluate("window.granted=true")
        page.tap("#open-profile")
        expect(panel).to_contain_text("Wildflowers")
        assert not errors, errors
        print("PASS mobile profile", tr("zh light", "en dark"), flush=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=TESTS, prefix="profile-ui-") as home, sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        with peer(home) as args:
            for english in [True, False]:
                check(browser, args[0], english)
        browser.close()
