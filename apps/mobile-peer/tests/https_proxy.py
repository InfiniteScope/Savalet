"""Exercise the CLI's --origin setting via a local HTTPS reverse proxy and mobile-sized Edge."""
from base64 import b64encode
from hashlib import sha256
from http.client import HTTPConnection, HTTPSConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import re
import ssl
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread

from cryptography import x509
from cryptography.hazmat.primitives import serialization
from playwright.sync_api import expect, sync_playwright
from transport import identity, IP, ROOT


class Proxy(BaseHTTPRequestHandler):
    def forward(self):
        backend = HTTPConnection(IP, self.server.peer_port, timeout=5)
        headers = {name: value for name, value in self.headers.items() if name.lower() != "connection"}
        try:
            data = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            backend.request(self.command, self.path, data, headers)
            result = backend.getresponse()
            body = result.read()
            self.send_response_only(result.status)
            for name, value in result.getheaders():
                if name.lower() not in {"connection", "keep-alive", "transfer-encoding", "content-length"}:
                    self.send_header(name, value)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        finally:
            backend.close()

    do_GET = do_POST = forward


def exercise(home, proxy):
    cert, secret = identity()
    pem = Path(home) / "loopback.pem"
    pem.write_text(cert + secret, encoding="ascii")
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.load_cert_chain(pem)
    proxy.socket = server.wrap_socket(proxy.socket, server_side=True)
    origin = f"https://{IP}:{proxy.server_port}"
    command = ["node", "apps/mobile-peer/server.ts", "--memory", "--port", "0", "--origin", origin]
    active = Thread(target=proxy.serve_forever, daemon=True)
    with subprocess.Popen(command, cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          text=True, encoding="utf-8") as peer:
        try:
            assert peer.stdout.readline().strip().endswith(origin)
            code = peer.stdout.readline().split()[-1]
            peer.stdout.readline()
            proxy.peer_port = int(re.search(r"127\.0\.0\.1:(\d+)", peer.stdout.readline())[1])
            peer.stdout.readline()
            peer.stdin.write("add Proxy sample\n")
            peer.stdin.flush()
            assert peer.stdout.readline().startswith("Added ")
            active.start()
            trusted = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            trusted.load_verify_locations(cadata=cert)
            probe = HTTPSConnection(IP, proxy.server_port, context=trusted, timeout=5)
            probe.request("GET", "/")
            assert probe.getresponse().status == 200
            probe.close()
            # Pin only this temporary test public key in one fresh browser process.
            public = x509.load_pem_x509_certificate(cert.encode()).public_key().public_bytes(
                serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
            pin = b64encode(sha256(public).digest()).decode()
            with sync_playwright() as pw:
                browser = pw.chromium.launch(channel="msedge", args=["--ignore-certificate-errors-spki-list=" + pin])
                try:
                    page = browser.new_page(locale="en-US", is_mobile=True, has_touch=True,
                                            viewport={"width": 390, "height": 844})
                    page.set_default_timeout(8000)
                    page.goto(origin)
                    expect(page.locator("#connection")).to_have_text("Offline ready")
                    assert page.evaluate("() => isSecureContext && !!navigator.serviceWorker.controller")
                    page.tap('[data-tab="sync"]')
                    page.tap("#connect")
                    page.fill("#code", code)
                    page.tap("#confirm")
                    expect(page.locator("#paired")).to_be_visible()
                    page.tap("#receive")
                    expect(page.locator("#notice")).to_contain_text("received 1")
                    page.context.set_offline(True)
                    page.reload()
                    expect(page.locator("#notes")).to_contain_text("Proxy sample")
                    print("Passed HTTPS reverse proxy, pairing, sync and offline reload in Edge " + browser.version)
                finally:
                    browser.close()
        finally:
            if active.is_alive():
                proxy.shutdown()
            peer.communicate("quit\n", timeout=10)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Use Python without -O to keep integrity checks enabled")
    tests = ROOT / "artifacts" / "tests"
    tests.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=tests, prefix="peer-proxy-") as folder, ThreadingHTTPServer((IP, 0), Proxy) as proxy:
        os.environ.update({name: folder for name in ("TEMP", "TMP", "TMPDIR")})
        exercise(folder, proxy)
