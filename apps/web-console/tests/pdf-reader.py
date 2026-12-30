"""Real local PDF worker and HTTP service. Synthetic PDF, mock IPC and model."""
import argparse
import base64
import json
import runpy
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

smoke = runpy.run_path(str(Path(__file__).with_name("interaction-smoke.py")))


def paper():
    streams = [
        "BT /F1 14 Tf 35 620 Td (See Fig. 4 for the cooling curve.) Tj ET",
        "0.1 0.6 0.5 rg 35 360 380 250 re f BT /F1 14 Tf 35 320 Td (Figure 4: Green panel) Tj ET",
    ]
    objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Count 2 /Kids [4 0 R 6 0 R] >>",
               "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    for stream in streams:
        objects.append(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 700] /Contents {len(objects)+2} 0 R "
                       "/Resources << /Font << /F1 3 0 R >> >> >>")
        objects.append(f"<< /Length {len(stream)} >>\nstream\n{stream}\nendstream")
    raw, table = "%PDF-1.4\n", "0000000000 65535 f \n"
    for index, obj in enumerate(objects, 1):
        table += f"{len(raw):010} 00000 n \n"
        raw += f"{index} 0 obj\n{obj}\nendobj\n"
    size = len(objects) + 1
    return (raw + f"xref\n0 {size}\n{table}trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{len(raw)}\n%%EOF\n").encode()


def check(browser, lang, theme, width):
    def t(zh, en):
        return en if lang == "en" else zh

    with tempfile.TemporaryDirectory(prefix="savalet-ui-", dir=smoke["TEST_ROOT"]) as home:
        folder = Path(home, "papers")
        folder.mkdir()
        pdf = paper()
        file = dict(workspace_id="ws_notes", visibility="ws:notes", rel_path="source.pdf", doc_id="d_paper",
                    mime="application/pdf", file_id="f_paper", content_hash="1"*64, size_bytes=len(pdf),
                    processing_depth="deep-index", index_state="indexed", indexed_at=None, source_updated_at=None)
        evidence = dict(evidence_id="ev_figure", doc_id=file["doc_id"], source_id="ws_notes", title="source.pdf",
                        locator=dict(workspace_id="ws_notes", path=file["rel_path"], start_line=5, end_line=5),
                        excerpt="Figure 4: Green panel", visibility="ws:notes")
        vision = theme == "light"
        data = dict(pdf_fixture=base64.b64encode(pdf).decode(), vision=vision, ipc=dict(files=[file], evidences=[]),
                    workspaces=[dict(id="ws_notes", visibility="ws:notes", name="Papers", path=str(folder), allow_owner_write=False)])
        Path(home, "atlas-fixture.json").write_text(json.dumps(data), encoding="utf8")
        with smoke["isolated_server"](home) as origin, browser.new_context(
            service_workers="block", color_scheme=theme, viewport={"width": width, "height": 845}
        ) as ctx:
            errors, chats, page_reads, stale_target = [], [], [], []

            def route(r):
                url = r.request.url
                if not url.startswith(origin + "/"):
                    errors.append("Unexpected external request")
                    return r.abort()
                path = urlsplit(url).path
                if path.endswith("/pdf") and "/attachments/" in path:
                    page_reads.append(url)
                    if len(page_reads) == 1:
                        return r.fulfill(status=503, json={"error": "SYNTHETIC_FAILURE"})
                if path == "/api/chat/stream":
                    if vision and not stale_target:
                        stale_target.append(True)
                        return r.fulfill(status=409, json={"error": "PDF_TARGET_CHANGED"})
                    chats.append(r.request.post_data_json)
                    if len(chats) == 2:
                        reply = {"answer": {"text": "See [ev_figure]", "evidences": [evidence], "evidence_ids": ["ev_figure"]}}
                        return r.fulfill(content_type="text/event-stream",
                                         body="event: done\ndata: " + json.dumps(reply) + "\n\n")
                return r.continue_()

            ctx.route("**/*", route)
            ctx.add_init_script(f"localStorage.setItem('savalet.theme','{theme}');localStorage.setItem('savalet.lang','{lang}')")
            p = ctx.new_page()
            p.set_default_timeout(9500)
            p.on("pageerror", lambda error: errors.append(str(error)))
            p.on("console", lambda msg: errors.append(msg.text) if "Content Security Policy" in msg.text else None)
            assert "content-security-policy" in p.goto(origin).headers
            p.wait_for_timeout(800)
            for label in ("跳过", "Skip", "Skip intro"):
                skip = p.get_by_text(label, exact=True).first
                if skip.is_visible():
                    skip.click()
            composer = p.locator(".v2-composer-input")
            expect(composer).to_be_visible()
            if width > 1000:
                p.locator(".v2-right-body button").filter(has=p.get_by_text("Papers", exact=True)).first.click()
                p.locator(".catalog-list .sv-pdf-open").first.click()
                expect(p.locator(".sv-pdf-reader .sv-pdf-text").first).to_contain_text("cooling curve")
                p.keyboard.press("Escape")
            p.locator(".v2-sr-file").set_input_files({"name": "demo.pdf", "mimeType": "application/pdf", "buffer": pdf})
            opener = p.locator(".v2-attach-pill .sv-pdf-open")
            dialog = p.locator(".sv-pdf-reader")
            opener.press("Enter")
            dialog.get_by_text(t("重试", "Retry"), exact=True).click()
            expect(dialog.locator("svg")).to_be_visible()
            attach_image = dialog.get_by_text(t("本轮附上整页图", "Attach full page this turn"))
            if vision:
                expect(attach_image).to_be_enabled()
                expect(dialog.locator("footer")).to_contain_text("synthetic-vision")
            else:
                expect(attach_image).to_be_disabled()
            assert dialog.evaluate("node => node.scrollWidth <= node.clientWidth + 1")
            field = dialog.get_by_label(t("图号", "Figure"), exact=True)
            field.fill("7")
            field.press("Enter")
            expect(dialog.get_by_role("alert")).to_be_visible()
            field.fill("4")
            field.press("Enter")
            expect(dialog.locator("rect")).to_be_visible()
            expect(dialog.locator(".sv-pdf-text").first).to_contain_text("Green panel")
            dialog.get_by_text(t("放大", "Zoom in"), exact=True).click()
            expect(dialog.locator("svg.zoom")).to_be_visible()
            dialog.get_by_text("cooling curve", exact=False).click()
            expect(dialog.get_by_label(t("原页", "Page"), exact=True)).to_have_value("1")
            p.keyboard.press("Escape")
            expect(dialog).to_have_count(0)
            expect(opener).to_be_focused()
            opener.click()
            dialog.get_by_label(t("下一页", "Next page")).click()
            expect(dialog.get_by_label(t("原页", "Page"), exact=True)).to_have_value("2")
            select = dialog.get_by_text(t("本轮仅用选页文字", "Use selected text this turn"))
            select.click()
            opener.click()
            dialog.get_by_text(t("取消选页", "Clear page selection")).click()
            assert not chats
            opener.click()
            field.fill("4")
            dialog.get_by_text(t("定位图注", "Find caption")).click()
            (attach_image if vision else select).click()
            composer.fill("Read Figure 4")
            composer.press("Enter")
            if vision:
                expect(p.locator("article [role=alert]").first).to_contain_text(t("接收模型已更改", "vision model changed"))
                expect(composer).to_have_value("Read Figure 4")
                assert not chats
                opener.click()
                attach_image.click()
                composer.press("Enter")
            source_button = p.locator(".sv-pdf-sources .sv-pdf-open")
            expect(source_button).to_be_visible()
            choice = chats[0]["pdf_selections"][0]
            assert choice["figure"] == "4" and ("vision" in choice) == vision
            if vision:
                assert choice["vision"]["model"] == "synthetic-vision"
                expect(p.get_by_text("Synthetic page received", exact=False).first).to_be_visible()
            source_button.click()
            expect(dialog.locator("rect")).to_be_visible()
            p.keyboard.press("Escape")
            composer.fill("Show the source")
            composer.press("Enter")
            p.locator(".v2-source-btn").last.click()
            assert "pdf_selections" not in chats[1]
            p.locator(".evidence-card .sv-pdf-open").first.click()
            expect(dialog.locator(".sv-pdf-text").first).to_contain_text("Green panel")
            dialog.get_by_text(t("附到对话", "Attach to chat")).click()
            expect(opener).to_contain_text("source.pdf")
            Path(home, "revoke-pdf").touch()
            rows = ctx.request.get(origin + "/api/admin/attachments").json()["attachments"]
            restricted = [row for row in rows if row["file_name"] != "demo.pdf"]
            assert len(restricted) == 1 and restricted[0]["file_name"] == "" and restricted[0]["preview"] == ""
            assert "workspace_source" not in restricted[0] and "Green panel" not in json.dumps(restricted)
            storage = ctx.request.get(origin + "/api/admin/storage").json()
            assert "source.pdf" not in json.dumps(storage) and "Green panel" not in json.dumps(storage)
            opener.click()
            expect(dialog.get_by_role("alert")).to_contain_text(t("权限已变化", "permissions changed"))
            p.keyboard.press("Escape")
            p.locator(".v2-attach-remove").click()
            expect(opener).to_have_count(0)
            p.reload()
            expect(composer).to_be_visible()
            expect(dialog).to_have_count(0)
            expect(opener).to_have_count(0)
            assert not errors, errors
            print("PASS", lang, theme, width, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--channel", default="msedge")
    with sync_playwright() as pw:
        b = pw.chromium.launch(channel=parser.parse_args().channel)
        for language in ("zh", "en"):
            for mode, size in (("light", 1380), ("dark", 420)):
                check(b, language, mode, size)
        b.close()
