"""Exercise the same isolated sync handler over real loopback sockets. No external network."""
import contextlib
import datetime as dt
import http.client
import ipaddress
import json
import math
from pathlib import Path
import socket
import ssl
import subprocess
import threading
from time import perf_counter, sleep

import paramiko
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

ROOT = Path(__file__).resolve().parents[3]
IP = "127.0.0.1"
SAMPLES = 100


def identity():
    """Issue a disposable test certificate without using the system trust store."""
    key = ec.generate_private_key(ec.SECP256R1())
    now = dt.datetime.now(dt.UTC)
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "mobile-peer-test")])
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
            .serial_number(x509.random_serial_number()).public_key(key.public_key())
            .not_valid_before(now - dt.timedelta(minutes=1)).not_valid_after(now + dt.timedelta(hours=1))
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address(IP))]), critical=False)
            .sign(key, hashes.SHA256()).public_bytes(serialization.Encoding.PEM).decode())
    secret = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                               serialization.NoEncryption()).decode()
    return cert, secret


@contextlib.contextmanager
def endpoint():
    """Trust only this run's disposable certificate. Pass key material through pipes."""
    cert, secret = identity()
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.minimum_version = ssl.TLSVersion.TLSv1_3
    context.load_verify_locations(cadata=cert)
    cmd = ["node", "scripts/run-check.mjs", "node", "apps/mobile-peer/tests/tls-origin.ts"]
    with subprocess.Popen(cmd, cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as proc:
        try:
            proc.stdin.write(json.dumps({"cert": cert, "key": secret}) + "\n")
            proc.stdin.flush()
            settings = json.loads(proc.stdout.readline())
            yield (IP, settings["port"]), settings["code"], context
        finally:
            proc.stdin.close()
            if proc.wait(timeout=15):
                raise RuntimeError("TLS endpoint failed")


def connection(target):
    sock = socket.create_connection(target, timeout=10)
    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    return sock


def accept(listener):
    sock, _ = listener.accept()
    sock.settimeout(10)
    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    return sock


def pipe(stack, left, right, delay=0):
    """Pass through opaque bytes. Optional delay per received chunk, in both directions."""
    closing = threading.Lock()

    def pump(src, dst):
        try:
            while data := src.recv(65536):
                if delay:
                    sleep(delay)
                dst.sendall(data)
        except (OSError, EOFError):
            pass  # A deliberately aborted response closes the other end too.
        finally:
            if closing.acquire(blocking=False):
                for end in (src, dst):
                    with contextlib.suppress(OSError, EOFError):
                        end.shutdown(socket.SHUT_RDWR)
                    with contextlib.suppress(OSError, EOFError):
                        end.close()
    for a, b in ((left, right), (right, left)):
        worker = threading.Thread(target=pump, args=(a, b), daemon=True)
        worker.start()
        # Let channels finish sending close frames before disposing the SSH connection.
        stack.callback(worker.join, 2)


class SingleTarget(paramiko.ServerInterface):
    """No OS account, shell, system keys, external ports or general SSH forwarding."""
    def __init__(self, key, target):
        self.key = key
        self.target = target

    def check_auth_publickey(self, username, key):
        if username == "demo" and key == self.key:
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def check_channel_direct_tcpip_request(self, chanid, origin, destination):
        if destination == self.target:
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED


@contextlib.contextmanager
def route(mode, target):
    with socket.create_server((IP, 0)) as listener, contextlib.ExitStack() as stack:
        listener.settimeout(10)
        entry = listener.getsockname()
        if mode == "ssh":
            host_key, client_key = paramiko.ECDSAKey.generate(), paramiko.ECDSAKey.generate()
            client = stack.enter_context(paramiko.Transport(connection(entry)))
            host = stack.enter_context(paramiko.Transport(accept(listener)))
            host.add_server_key(host_key)
            host.start_server(event=threading.Event(), server=SingleTarget(client_key, target))
            client.connect(hostkey=host_key, username="demo", pkey=client_key)

        def dial():
            if mode == "direct":
                return connection(target)
            phone = connection(entry)
            incoming = accept(listener)
            if mode == "forward":
                pipe(stack, incoming, connection(target))
            elif mode == "ssh":
                channel = client.open_channel("direct-tcpip", target, entry, timeout=10)
                server_channel = host.accept(10)
                if server_channel is None:
                    raise TimeoutError("SSH channel failed")
                pipe(stack, incoming, channel)
                pipe(stack, server_channel, connection(target))
            else:
                # Both endpoints dial the same loopback hub. The hub has no TLS keys.
                desktop = connection(entry)
                outgoing = accept(listener)
                pipe(stack, incoming, outgoing, 0.015 if mode == "relay-delay" else 0)
                pipe(stack, desktop, connection(target))
            return phone
        yield dial


def measure(mode):
    with endpoint() as (target, code, context):
        cold = perf_counter()
        with contextlib.ExitStack() as stack:
            primary = stack.enter_context(route("direct" if mode == "switch" else mode, target))
            fallback = stack.enter_context(route("relay", target)) if mode == "switch" else primary
            dial = primary
            class Client(http.client.HTTPConnection):
                def connect(self):
                    self.sock = context.wrap_socket(dial(), server_hostname=IP)

            client = Client(*target, timeout=10)
            stack.callback(client.close)
            headers = {"Content-Type": "application/json"}

            def post(path, data, *, interrupt=False, status=200):
                encoded = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()
                client.request("POST", "/api/mobile/" + path, encoded, headers)
                response = client.getresponse()
                assert response.status == status, (mode, path, response.status)
                if interrupt:
                    # The transaction committed. Drop the connection mid-response before applying it.
                    assert len(response.read(17)) == 17 and not response.isclosed()
                    client.close()
                    return
                return json.loads(response.read())

            auth = post("pair", {"code": code, "deviceName": "test"})
            pair_ms = 1000 * (perf_counter() - cold)
            headers["Authorization"] = "Bearer " + auth["token"]
            normal, recovery = [], []
            cursor = 0
            for n in range(SAMPLES):
                changes = [{"id": f"{n}-{i}", "text": "测" * 1024, "createdAt": "2026-01-01T00:00:00.000Z"}
                           for i in range(4)]
                batch = {"changes": changes, "cursor": cursor}
                dropped = n % 10 == 9
                if dropped:
                    post("sync", batch, interrupt=True)
                    # Exercise a change of physical path without changing the authenticated origin.
                    dial = fallback if dial == primary else primary
                start = perf_counter()
                page = post("sync", batch)
                (recovery if dropped else normal).append(1000 * (perf_counter() - start))
                cursor += len(changes)
                assert page == {"cursor": cursor, "changes": changes, "hasMore": False}
            assert post("sync", {"cursor": cursor, "changes": []}) == {"cursor": cursor, "changes": [], "hasMore": False}
            assert post("revoke", {}) == {"ok": True}
            assert post("sync", {"cursor": 0, "changes": []}, status=401) == {"error": "unauthorized"}
            client.close()
            return {"mode": mode, "pair_ms": round(pair_ms, 2), "normal": len(normal),
                    "p50_ms": percentile(normal, .50), "p95_ms": percentile(normal, .95),
                    "resumed": len(recovery), "resume_p95_ms": percentile(recovery, .95), "unique": cursor}


def percentile(values, p):
    return round(sorted(values)[math.ceil(len(values) * p) - 1], 2)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Use Python without -O to keep integrity checks enabled")
    for scenario in ("direct", "forward", "ssh", "relay", "relay-delay", "switch"):
        print(json.dumps(measure(scenario)), flush=True)
