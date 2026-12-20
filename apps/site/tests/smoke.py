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
PREVIEWS = SITE.parents[1] / "target" / "savalet-site-qa"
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
        'button, .brand, .beta-link, .action, .index-point .label, .choices a, summary, .wordmark'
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
    assert page.evaluate("""() => {
      const ids = [...document.querySelectorAll('[id]')].map(n => n.id);
      return new Set(ids).size === ids.length &&
        [...document.links].every(a => a.getAttribute('href').startsWith('#') && ids.includes(a.hash.slice(1))) &&
        [...document.images].every(i => i.complete && i.naturalWidth > 0 && i.hasAttribute('alt')) &&
        [...document.querySelectorAll('[aria-controls]')].every(n => ids.includes(n.getAttribute('aria-controls')));
    }"""), "Invalid image, section link, ID, or control"
    expect(page.locator("h1")).to_have_count(1)
    expect(page.locator("#beta")).to_contain_text("0.2.0 Beta 尚未发布")
    expect(page.locator("[download], #beta a, form")).to_have_count(0)


def check_desktop(page, url, snapshot):
    page.goto(url)
    check_document(page)
    check_layout(page)
    page.evaluate("Promise.allSettled(document.getAnimations().map(a => a.finished))")
    snapshot(page, "desktop")
    page.locator('#view-toggle').press("Space")
    expect(page.locator('#view-toggle')).to_have_attribute("aria-pressed", "true")
    expect(page.locator('#ink')).to_have_css("clip-path", "inset(0px)")
    page.locator('#view-toggle').press("Enter")
    expect(page.locator('#view-toggle')).to_have_attribute("aria-pressed", "false")

    page.emulate_media(reduced_motion="reduce")
    page.locator(".action").click()
    expect(page.locator('#choose-sharing')).to_have_attribute("aria-selected", "true")
    page.locator("#accept").click()
    expect(page.locator('#preference')).to_have_text(page.locator('q').inner_text())
    page.locator("#accept").click()
    expect(page.locator('#preference')).to_contain_text("暂不加入")
    page.locator("#choose-sharing").press("ArrowDown")
    expect(page.locator('#choose-discovery')).to_be_focused()
    expect(page.locator("#maps")).to_be_visible()
    page.locator("#translate").click()
    expect(page.locator("#maps h4:visible")).to_contain_text("徒步者")
    page.locator(".topics button").last.click()
    expect(page.locator("#images h4:visible")).to_contain_text("图片压缩")
    page.locator("#translate").click()
    expect(page.locator("#images h4:visible")).to_contain_text("Image Compression")
    page.locator("#choose-discovery").press("End")
    page.locator(".cite").last.click()
    expect(page.locator(".marked")).to_have_id("line-10")
    page.mouse.move(0, 0)
    snapshot(page, "citations")
    page.locator(".cite").last.click()
    expect(page.locator(".marked")).to_have_count(0)
    page.locator("#choose-citations").press("Home")
    expect(page.locator('#choose-sharing')).to_be_focused()
    page.locator("nav a[href='#faq']").click()
    for item in page.locator("details").all():
        item.locator("summary").press("Enter")
        expect(item.locator("p")).to_be_visible()
        item.locator("summary").press("Space")
        expect(item.locator("p")).to_be_hidden()
    page.locator(".beta-link").click()
    expect(page.locator("#beta-title")).to_be_in_viewport()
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
    page.locator("#choose-sharing").press("ArrowRight")
    expect(page.locator("#choose-discovery")).to_be_focused()
    page.locator("#choose-citations").tap()
    page.locator(".cite").last.tap()
    expect(page.locator(".marked")).to_have_id("line-10")
    page.reload()
    expect(page.locator("#choose-citations")).to_be_in_viewport()
    expect(page.locator(".scene:visible")).to_have_id("citations")
    for width in (320, 390, 430):
        page.set_viewport_size({"width": width, "height": 800})
        for tab in page.locator(".choices a").all():
            tab.tap()
            check_layout(page)
    page.set_viewport_size({"width": 320, "height": 640})
    page.locator(".action").tap()
    page.locator("#choose-sharing").tap()
    page.locator("#accept").tap()
    expect(page.locator("#preference")).to_be_in_viewport(ratio=1)
    page.locator("#choose-citations").tap()
    page.locator(".cite").first.tap()
    page.locator(".cite").last.tap()
    expect(page.locator("#line-10")).to_be_in_viewport(ratio=1)


def run(browser, url, screenshots):
    problems = []

    def snapshot(page, name):
        if screenshots:
            PREVIEWS.mkdir(parents=True, exist_ok=True)
            page.screenshot(path=PREVIEWS / (name + ".png"), animations="disabled")

    desktop = browser.new_page(viewport={"width": 1440, "height": 900}, locale="zh-CN")
    mobile = browser.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2,
                              locale="zh-CN", reduced_motion="reduce", is_mobile=browser.browser_type.name != "firefox", has_touch=True)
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
    basic.goto(url)
    expect(basic.locator(".scene:visible")).to_have_count(3)
    expect(basic.locator("button:visible")).to_have_count(0)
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
