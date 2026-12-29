"""Exercise the public site in an isolated browser. No Savalet services required."""

import argparse
from contextlib import contextmanager
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright


SITE = Path(__file__).resolve().parents[1]
PUBLIC = SITE / "public"
PREVIEWS = SITE.parents[1] / "artifacts" / "tests" / "savalet-site-qa"
PRODUCTION = "https://savalet.infinitescope.site"


class StaticHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


@contextmanager
def site_origin(production):
    if production:
        yield PRODUCTION
        return
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(StaticHandler, directory=PUBLIC)) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()


def check_virtual_host(request):
    path = "/site.css?check=redirect"
    redirect = request.get(PRODUCTION.replace("https:", "http:") + path, max_redirects=0)
    assert redirect.status in (301, 308) and redirect.headers.get("location") == PRODUCTION + path, (
        redirect.status, redirect.headers.get("location")
    )
    # A default virtual host can return 200 with the blog's HTML under the correct URL.
    home = request.get(PRODUCTION + "/", max_redirects=0)
    assert home.status == 200 and home.body() == (PUBLIC / "index.html").read_bytes(), (
        f"Unexpected home page at {PRODUCTION} (HTTP {home.status}). Check the virtual host and release."
    )


def monitor(page, origin, problems):
    def allow_local_only(route):
        if route.request.url.startswith(origin + "/"):
            route.continue_()
        else:
            problems.append("Off-site request " + route.request.url)
            route.abort()

    page.route("**/*", allow_local_only)
    page.on("pageerror", lambda error: problems.append(str(error)))
    page.on("requestfailed", lambda req: problems.append(f"{req.url} {req.failure}"))
    page.on("console", lambda msg: problems.append(msg.text) if msg.type == "error" else None)
    page.on("response", lambda res: problems.append(res.url) if res.status >= 400 else None)


def check_layout(page):
    # Check actual rendered bounds, including labels outside the drawing's box.
    errors = page.evaluate("""() => {
      const controls = document.querySelectorAll(
        'button, .brand, .beta-link, .action, .index-point .label, .choices a, .chapters a, .platforms a, #windows-hash, .mac-steps li, #mac-hash, summary, .wordmark'
      );
      const errors = [];
      if (document.documentElement.scrollWidth > innerWidth) errors.push('horizontal scroll');
      for (const node of controls) {
        const r = node.getBoundingClientRect();
        if (r.width && (r.left < -1 || r.right > innerWidth + 1 || node.scrollWidth > node.clientWidth + 1))
          errors.push(node.id || node.className || node.textContent);
      }
      const right = document.querySelector('#view-toggle').getBoundingClientRect();
      const label = document.querySelector('.point-three .label').getBoundingClientRect();
      if (right.right > label.left && right.top < label.bottom && right.bottom > label.top)
        errors.push('overlap between mode switch and citation callout');
      for (const item of document.querySelectorAll('.index-point .label')) {
        const box = item.getBoundingClientRect();
        const y = box.top + box.height / 2;
        if (y < document.querySelector('.masthead').offsetHeight || y >= innerHeight) continue;
        for (const x of [box.left + 5, box.right - 5]) {
          if (!item.closest('a').contains(document.elementFromPoint(x, y))) errors.push('blocked callout');
        }
      }
      return errors;
    }""")
    assert not errors, (page.viewport_size, errors)


def check_document(page):
    assert page.evaluate(r"""() => {
      const ids = [...document.querySelectorAll('[id]')].map(n => n.id);
      return new Set(ids).size === ids.length &&
        [...document.links].every(a => {
          const href = a.getAttribute('href');
          return href.startsWith('#') ? ids.includes(a.hash.slice(1)) :
            ['./media/workbench.webp', './media/agent.webp', './media/profile-dark.webp', './media/model-setup.webp',
              'https://arxiv.org/abs/2410.10813', 'https://arxiv.org/html/2410.10813v2#S3.F3', 'https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents',
              'https://infinitescope.site/', 'mailto:Kzxia001@gmail.com',
              'https://support.apple.com/zh-cn/guide/mac-help/mh40616/mac',
              'https://github.com/InfiniteScope', 'https://github.com/InfiniteScope/Savalet',
              'https://github.com/InfiniteScope/Savalet/releases',
              'https://github.com/InfiniteScope/Savalet/blob/main/LICENSE'].includes(href) ||
            (a.hasAttribute('data-build') && href.startsWith('https://github.com/InfiniteScope/Savalet/releases/download/')) ||
            (a.closest('.platforms') && /^https:\/\/github\.com\/InfiniteScope\/Savalet\/releases\/tag\/v[0-9]+\.[0-9]+\.[0-9]+$/.test(href));
        }) &&
        [...document.images].every(i => (i.loading === 'lazy' || (i.complete && i.naturalWidth > 0)) && i.hasAttribute('alt')) &&
        [...document.querySelectorAll('[aria-controls]')].every(n => ids.includes(n.getAttribute('aria-controls')));
    }"""), "Invalid image, section link, ID, or control"
    expect(page.locator("h1")).to_have_count(1)
    expect(page.locator("#repo")).to_have_attribute("href", "https://github.com/InfiniteScope/Savalet")
    expect(page.locator("[data-build]")).to_have_count(5)
    expect(page.locator("#release-status")).not_to_have_text("按系统和处理器找到对应的文件名。")
    expect(page.locator("#releases")).to_have_attribute("href", "https://github.com/InfiniteScope/Savalet/releases")
    expect(page.locator("#start, .answers, #macos").locator("a[href='#macos-first-launch']")).to_have_count(3)
    expect(page.locator("#macos-first-launch svg[role=img][aria-label]")).to_have_count(3)
    expect(page.locator(".mac-stop")).to_contain_text("请勿打开")
    expect(page.locator(".mac-steps")).to_contain_text("仍要打开")
    expect(page.locator("form")).to_have_count(0)
    expect(page.locator("#start")).to_contain_text("配置助手")
    expect(page.locator("#library")).to_contain_text("冻结目录")
    expect(page.locator("#tools")).to_contain_text("我的插件")


def check_color_schemes(page, snapshot, name):
    """Check solid surfaces with real computed colors, including keyboard focus."""
    surfaces = set()
    for theme in ("dark", "light"):
        page.emulate_media(color_scheme=theme, reduced_motion="reduce")
        check_layout(page)
        surfaces.add(page.locator(".masthead").evaluate("n => getComputedStyle(n).backgroundColor"))
        if theme == "dark":
            snapshot(page, name + "-dark")
        page.locator(".beta-link").focus()
        if name == "desktop":
            page.locator(".beta-link").hover()
        errors = page.evaluate(r"""() => {
          const luminance = rgb => {
            const [r,g,b] = rgb.match(/\d+/g).slice(0,3).map(c => c / 255)
              .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
            return .2126 * r + .7152 * g + .0722 * b;
          };
          const errors = [];
          for (const selector of ['.action', '.beta-link', 'nav a', '.guide-note', '.tip', '.answers summary', '.sample-header', '#accept']) {
            const node = document.querySelector(selector);
            if (!node.offsetWidth) continue;
            let base = node;
            while (base.parentElement && getComputedStyle(base).backgroundColor === 'rgba(0, 0, 0, 0)') base = base.parentElement;
            const fg = luminance(getComputedStyle(node).color);
            const bg = luminance(getComputedStyle(base).backgroundColor);
            if ((Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05) < 4.5) errors.push(selector);
          }
          return errors;
        }""")
        assert not errors, (theme, errors)
        page.locator(".beta-link").blur()
        page.mouse.move(0, 0)
    assert len(surfaces) == 2, "Site should follow the system theme"


def check_desktop(page, url, snapshot):
    page.goto(url)
    check_document(page)
    check_layout(page)
    page.evaluate("Promise.allSettled(document.getAnimations().map(a => a.finished))")
    snapshot(page, "desktop")
    check_color_schemes(page, snapshot, "desktop")
    page.emulate_media(reduced_motion="no-preference")
    page.locator('#view-toggle').press("Space")
    expect(page.locator('#view-toggle')).to_have_attribute("aria-pressed", "true")
    expect(page.locator('#ink')).to_have_css("clip-path", "inset(0px)")
    page.locator('#view-toggle').press("Enter")
    expect(page.locator('#view-toggle')).to_have_attribute("aria-pressed", "false")

    page.emulate_media(reduced_motion="reduce")
    page.locator(".action").click()
    expect(page.locator('#choose-sharing')).to_have_attribute("aria-selected", "true")
    page.locator("#accept").click()
    expect(page.locator('#preference')).to_contain_text("关键对话")
    snapshot(page, "sharing")
    expect(page.locator("#opening")).to_contain_text("关键对话")
    page.locator("#accept").click()
    expect(page.locator('#preference')).to_contain_text("怎么记住我们的")
    expect(page.locator("#opening")).not_to_contain_text("关键对话")
    page.locator("#accept").click()
    page.locator("#choose-sharing").press("ArrowDown")
    expect(page.locator('#choose-discovery')).to_be_focused()
    expect(page.locator("#context")).to_be_visible()
    page.locator("#translate").click()
    expect(page.locator("#context h4:visible")).to_contain_text("长期记忆")
    page.locator("#discovery .topics button").last.click()
    expect(page.locator("#engineering h4:visible")).to_contain_text("记住工作进度")
    page.locator("#translate").click()
    expect(page.locator("#engineering h4:visible")).to_contain_text("Effective context")
    page.locator("#save-reading").click()
    expect(page.locator("#saved-note")).to_contain_text("已入库")
    page.locator("#save-reading").click()
    expect(page.locator("#research")).to_have_attribute("hidden", "")
    page.locator("#save-reading").click()
    page.locator("#discovery .topics button").first.click()
    expect(page.locator("#save-reading")).to_have_attribute("aria-pressed", "false")
    page.locator("#save-reading").click()
    expect(page.locator("#saved-note")).to_contain_text(page.locator("#source-file").text_content())
    page.locator("#choose-discovery").press("End")
    expect(page.locator("#research")).to_contain_text("让 Agent 记笔记")
    expect(page.locator("#research")).to_contain_text("长期记忆")
    page.locator("#remember").click()
    expect(page.locator("#next-brief")).to_contain_text("先讲实验")
    expect(page.locator("#next-brief")).not_to_contain_text("十五分钟")
    expect(page.locator(".outline")).to_contain_text("准确率")
    page.locator("#remember").click()
    expect(page.locator("#next-brief")).not_to_contain_text("先讲实验")
    page.locator("#choose-recap").press("ArrowUp")
    expect(page.locator("#speech")).to_be_visible()
    expect(page.locator("#slide")).to_be_hidden()
    page.locator(".cite").last.click()
    expect(page.locator(".marked")).to_have_id("line-5")
    page.mouse.move(0, 0)
    snapshot(page, "citations")
    page.locator(".cite").last.click()
    expect(page.locator(".marked")).to_have_count(0)
    page.locator("#formats button").last.click()
    expect(page.locator("#speech")).to_be_hidden()
    expect(page.locator("#slide")).to_be_visible()
    for line, bar in zip(("#line-4", "#line-5"), page.locator("#slide meter").all(), strict=True):
        value = f"{float(bar.get_attribute('value')):.1f}%"
        expect(page.locator(line)).to_contain_text(value)
        expect(page.locator("#speech")).to_contain_text(value)
        expect(bar.locator("..").locator("strong")).to_have_text(value)
    snapshot(page, "slide")
    page.locator("#formats button").first.click()
    expect(page.locator("#speech")).to_be_visible()
    page.locator("#choose-citations").press("Home")
    expect(page.locator('#choose-sharing')).to_be_focused()
    page.locator("nav a[href='#guide']").click()
    expect(page.locator('#prev-step')).to_be_disabled()
    page.locator('#next-step').click()
    expect(page.locator('.manual article:visible')).to_have_id('library')
    # Exercise selection fallback without writing to the user's clipboard.
    page.evaluate("Object.defineProperty(navigator, 'clipboard', {value: undefined})")
    page.locator('#copy-note').click()
    note = page.evaluate("getSelection().toString()")
    # Firefox on Windows preserves CRLF when serializing the text selection.
    assert note.replace("\r\n", "\n") == page.locator("#sample-text").text_content()
    for number in (4, 5):
        excerpt = page.locator(f"#line-{number}").evaluate("p => p.lastChild.textContent")
        assert note.splitlines()[number - 1] == excerpt
    for chapter in page.locator(".chapters a").all():
        chapter.click()
        expect(page.locator('.manual article:visible')).to_have_id(chapter.get_attribute('href')[1:])
        for shot in page.locator('.manual article:visible img').all():
            shot.scroll_into_view_if_needed()
            shot.evaluate('img => img.decode()')
            assert shot.evaluate('img => img.naturalWidth === 1800 && img.naturalHeight === 1125')
    expect(page.locator('#next-step')).to_be_disabled()
    page.locator('#step-backup').press('Home')
    expect(page.locator('#step-start')).to_be_focused()
    page.locator("nav a[href='#faq']").click()
    for item in page.locator("details").all():
        item.locator("summary").press("Enter")
        for paragraph in item.locator("p").all():
            expect(paragraph).to_be_visible()
        item.locator("summary").press("Space")
        for paragraph in item.locator("p").all():
            expect(paragraph).to_be_hidden()
    setup_link = page.locator(".answers a[href='#start']")
    page.locator(".answers details").filter(has=page.locator("a[href='#start']")).locator("summary").click()
    setup_link.click()
    expect(page.locator('#step-start')).to_be_focused()
    expect(page.locator('#start')).to_be_in_viewport()
    page.locator(".beta-link").click()
    expect(page.locator("#beta-title")).to_be_in_viewport()
    page.locator("#macos .mac-guide-link").click()
    expect(page.locator("#mac-guide-title")).to_be_in_viewport()
    snapshot(page, "macos-first-launch")
    page.locator(".mac-guide summary").press("Enter")
    expect(page.locator("#mac-hash")).to_have_text("shasum -a 256 ~/Downloads/Savalet-*-macOS-*.dmg")
    page.locator(".back").click()
    expect(page.locator("h1")).to_be_in_viewport()
    for point, panel in enumerate(["sharing", "discovery", "citations"]):
        page.locator(".index-point .label").nth(point).click()
        expect(page.locator(".scene:visible")).to_have_id(panel)
        page.go_back()
        expect(page.locator("h1")).to_be_in_viewport()
    for width in [320, 345, 358, 375, 389, 412, 520, 600, 768, 780, 781, 820,
                  900, 901, 960, 1024, 1140, 1141, 1280, 1366, 1536, 1920, 2560]:
        page.set_viewport_size({"width": width, "height": 768})
        check_layout(page)


def check_mobile(page, url, snapshot):
    page.goto(url)
    check_layout(page)
    snapshot(page, "mobile")
    check_color_schemes(page, snapshot, "mobile")
    page.locator(".menu").tap()
    expect(page.locator("#nav")).to_be_visible()
    page.keyboard.press("Escape")
    expect(page.locator(".menu")).to_be_focused()
    page.locator("#view-toggle").tap()
    expect(page.locator('#instrument')).to_have_class("instrument blueprint")
    assert page.evaluate("document.getAnimations().length") == 0
    page.locator(".menu").tap()
    page.locator("#nav a[href='#scenes']").tap()
    expect(page.locator("#nav")).to_be_hidden()
    expect(page.locator("#scenes-title")).to_be_in_viewport()
    for panel in ("discovery", "citations", "recap", "start"):
        page.locator(".story-next:visible").tap()
        expect(page.locator("#" + panel)).to_be_visible()
        if panel == "citations":
            page.locator("#formats button").last.tap()
            expect(page.locator("#slide")).to_be_visible()
            check_layout(page)
            page.locator("#formats button").first.tap()
    page.goto(url + "/#sharing")
    page.locator("#choose-sharing").press("ArrowRight")
    expect(page.locator("#choose-discovery")).to_be_focused()
    page.locator("#choose-citations").tap()
    page.locator(".cite").last.tap()
    expect(page.locator(".marked")).to_have_id("line-5")
    page.reload()
    expect(page.locator("#choose-citations")).to_be_in_viewport()
    expect(page.locator(".scene:visible")).to_have_id("citations")
    for width in (320, 390, 430):
        page.set_viewport_size({"width": width, "height": 800})
        for tab in page.locator(".choices a").all():
            tab.tap()
            check_layout(page)
            if tab.get_attribute("href") == "#citations":
                page.locator("#formats button").last.tap()
                check_layout(page)
                page.locator("#formats button").first.tap()
    page.set_viewport_size({"width": 320, "height": 640})
    page.locator(".action").tap()
    page.locator("#choose-sharing").tap()
    page.locator("#accept").tap()
    expect(page.locator("#preference")).to_be_in_viewport(ratio=1)
    page.locator("#choose-citations").tap()
    page.locator(".cite").first.tap()
    page.locator(".cite").last.tap()
    expect(page.locator("#line-5")).to_be_in_viewport(ratio=1)

    page.goto(url + "/#agents")
    expect(page.locator("#step-agents")).to_be_in_viewport()
    expect(page.locator(".manual article:visible")).to_have_id("agents")
    page.locator("#step-agents").press("ArrowRight")
    expect(page.locator("#read")).to_be_visible()
    for chapter in page.locator(".chapters a").all():
        chapter.tap()
        check_layout(page)
    page.goto(url + "/#macos-first-launch")
    expect(page.locator("#mac-guide-title")).to_be_in_viewport()
    page.locator(".mac-guide summary").tap()
    expect(page.locator("#mac-hash")).to_be_visible()
    check_layout(page)


def check_catalog(browser, url):
    # No real package is fetched. Exercise the same UI with staged release records.
    page = browser.new_page(viewport={"width": 390, "height": 800}, reduced_motion="reduce")
    problems = []
    monitor(page, url, problems)
    page.add_init_script("""Object.defineProperty(navigator, 'clipboard', {
      value: {writeText: async text => { window.copied = text; }}
    });""")
    data = {"public": True, "releases": []}
    page.route("**/releases.json", lambda route: route.fulfill(json=data))
    # Finish lazy image requests from each local fixture before the next
    # navigation. Interrupting those transfers produces spurious ERR_ABORTED.
    page.goto(url + "/#macos", wait_until="networkidle")
    expect(page.locator("#macos")).to_be_in_viewport()
    expect(page.locator("#releases")).to_be_visible()
    expect(page.locator("[data-build][href]")).to_have_count(0)
    expect(page.locator(".lookup:visible")).to_have_count(3)
    data["releases"] = [
        {"version": "../other", "preview": False, "files": ["Savalet_../other_x64-setup.exe"]},
        {"version": "1.1.0", "preview": True, "files": [
            "Savalet_1.1.0_x64-setup.exe", "Savalet-1.1.0-macOS-arm64.dmg",
            "Savalet-1.1.0-Linux-arm64.deb", "https://example.org/not-an-installer",
            "Savalet-1.1.0-macOS-x64.dmg.sig"]},
        {"version": "1.0.0", "preview": False, "files": [
            "Savalet_1.0.0_x64-setup.exe", "Savalet-1.0.0-macOS-x64.dmg",
            "Savalet-1.0.0-Linux-x64.deb"]},
    ]
    page.goto(url + "/?catalog=preview#windows", wait_until="networkidle")
    expect(page.locator("[data-build][href]")).to_have_count(5)
    expect(page.locator(".lookup:visible")).to_have_count(0)
    check_document(page)
    expect(page.locator("#windows [data-build]")).to_be_in_viewport(ratio=1)
    expect(page.locator("#windows [data-build]")).to_contain_text("下载 Windows x64")
    expect(page.locator("#windows-release")).to_have_attribute("href", "https://github.com/InfiniteScope/Savalet/releases/tag/v1.1.0")
    page.locator("#windows summary").click()
    expect(page.locator("#windows-hash")).to_have_text(r"Get-FileHash .\Savalet_1.1.0_x64-setup.exe -Algorithm SHA256")
    prefix = "https://github.com/InfiniteScope/Savalet/releases/download/"
    for key, path in {
        "win-x64": "v1.1.0/Savalet_1.1.0_x64-setup.exe",
        "mac-arm64": "v1.1.0/Savalet-1.1.0-macOS-arm64.dmg",
        "mac-x64": "v1.0.0/Savalet-1.0.0-macOS-x64.dmg",
        "linux-arm64": "v1.1.0/Savalet-1.1.0-Linux-arm64.deb",
        "linux-x64": "v1.0.0/Savalet-1.0.0-Linux-x64.deb",
    }.items():
        link = page.locator(f"[data-build={key}]")
        expect(link).to_have_attribute("href", prefix + path)
        assert ("预发布" in link.inner_text()) == path.startswith("v1.1.0")
        tools = page.locator(f"[data-build={key}] + .installer-tools")
        expect(tools.locator("a")).to_have_attribute("href", "https://github.com/InfiniteScope/Savalet/releases/tag/" + path.split("/")[0])
        tools.locator("button").click()
        expect(tools.locator("button")).to_contain_text("已复制")
        expect(tools.locator("[role=status]")).to_contain_text("已复制")
        assert page.evaluate("window.copied") == prefix + path
    page.evaluate("() => { navigator.clipboard.writeText = async () => { throw Error('denied'); }; }")
    page.locator("#windows button").click()
    expect(page.locator("#windows [role=status]")).to_contain_text("右键或长按")
    for width in (320, 390, 781, 960, 1440):
        page.set_viewport_size({"width": width, "height": 800})
        check_layout(page)
    # A release can be visible before every platform finishes uploading.
    data["releases"].pop()
    page.reload(wait_until="networkidle")
    expect(page.locator("[data-build][href]")).to_have_count(3)
    expect(page.locator("#windows .lookup")).to_be_hidden()
    for system in ("macos", "linux"):
        expect(page.locator(f"#{system} .lookup")).to_be_visible()
        expect(page.locator(f"#{system} .installer-tools")).to_have_count(1)
    data["public"] = False
    page.reload(wait_until="networkidle")
    expect(page.locator("#release-status")).to_contain_text("无法读取版本")
    expect(page.locator("[data-build][href]")).to_have_count(0)
    expect(page.locator("#releases")).to_be_visible()
    expect(page.locator(".installer-tools")).to_have_count(0)
    expect(page.locator("#windows-release")).to_have_attribute("href", "https://github.com/InfiniteScope/Savalet/releases")
    page.route("**/releases.json", lambda route: route.fulfill(body="invalid JSON"))
    page.reload(wait_until="networkidle")
    expect(page.locator("#release-status")).to_contain_text("无法读取版本")
    expect(page.locator("#windows .lookup")).to_be_visible()
    expect(page.locator("[data-build][href]")).to_have_count(0)
    assert not problems, problems
    page.close()


def run(browser, url, screenshots):
    problems = []

    def snapshot(page, name):
        if screenshots:
            PREVIEWS.mkdir(parents=True, exist_ok=True)
            page.screenshot(path=PREVIEWS / (name + ".png"), animations="disabled")

    desktop = browser.new_page(viewport={"width": 1440, "height": 900}, locale="zh-CN", color_scheme="light")
    mobile = browser.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2,
                              locale="zh-CN", color_scheme="light", reduced_motion="reduce",
                              is_mobile=browser.browser_type.name != "firefox", has_touch=True)
    basic = browser.new_page(java_script_enabled=False, reduced_motion="reduce")
    if url == PRODUCTION:
        check_virtual_host(desktop.request)
    for page in (desktop, mobile, basic):
        page.set_default_timeout(5000)
        if url == PRODUCTION:
            page.set_default_navigation_timeout(30000)
        monitor(page, url, problems)
    check_desktop(desktop, url, snapshot)
    check_mobile(mobile, url, snapshot)
    if url != PRODUCTION:
        check_catalog(browser, url)
    basic.goto(url)
    expect(basic.locator(".manual article:visible")).to_have_count(8)
    expect(basic.locator(".scene:visible")).to_have_count(4)
    expect(basic.locator("#speech")).to_be_visible()
    expect(basic.locator("#slide")).to_be_visible()
    expect(basic.locator("button:visible")).to_have_count(0)
    expect(basic.locator("#releases")).to_be_visible()
    expect(basic.locator(".release-source")).to_contain_text("Assets")
    expect(basic.locator("#windows [data-build]")).to_contain_text("_x64-setup.exe")
    expect(basic.locator("#windows .lookup")).to_be_visible()
    basic.locator("#windows summary").click()
    expect(basic.locator("#windows-release")).to_have_attribute("href", "https://github.com/InfiniteScope/Savalet/releases")
    expect(basic.locator("#windows-hash")).to_be_visible()
    basic.locator("#macos .mac-guide-link").click()
    expect(basic.locator("#mac-guide-title")).to_be_in_viewport()
    basic.locator(".mac-guide summary").click()
    expect(basic.locator("#mac-hash")).to_be_visible()
    basic.locator("summary").first.click()
    expect(basic.locator("details p").first).to_be_visible()
    assert not problems, problems


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--channel", default="chrome", choices=["chrome", "msedge", "chromium", "webkit", "firefox"])
    args.add_argument("--screenshots", action="store_true")
    args.add_argument("--production", action="store_true", help=f"Check {PRODUCTION} instead of localhost")
    options = args.parse_args()
    with site_origin(options.production) as origin, sync_playwright() as playwright:
        if options.channel in ("webkit", "firefox"):
            browser = getattr(playwright, options.channel).launch()
        else:
            browser = playwright.chromium.launch(channel=options.channel)
        try:
            run(browser, origin, options.screenshots)
            print(f"PASS {origin} {options.channel} {browser.version} | desktop, touch, motion, no JS, resources")
        finally:
            browser.close()
