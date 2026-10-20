import argparse
import errno
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import secrets
import ssl
import threading
import urllib.error
import urllib.request
from urllib.parse import urlsplit
import webbrowser

from .client import SSASClient, SSASConnectionError
from .report import (demo_metadata, demo_members, demo_report, live_metadata, live_report,
                     demo_pivot_source, live_pivot_source)
from .filters import live_members, SPEC_VERSION

WEB = Path(__file__).with_name("web")
DEMO_PORT = 18784
EXCEL_PORT = 18785
SERVER_VERSION = "0.1.21"
# Explicit disconnection requires this backend; an older process must be restarted.
COMPATIBLE_EXCEL_SERVERS = {SERVER_VERSION}


class UserDisconnectedError(SSASConnectionError):
    """A deliberate disconnect is distinct from a failed network connection."""


class Service:
    def __init__(self, tls, appearance="system", desktop_instance=None):
        self.tls, self.token = tls, secrets.token_urlsafe(32)
        self.appearance = appearance if appearance in {"system", "light", "dark"} else "system"
        self.desktop_instance = desktop_instance
        # Only the explicit HTTP development server exposes synthetic data.
        self.allow_demo = not tls
        self.client = None
        self.metadata = demo_metadata() if self.allow_demo else {
            "demo": False, "cube": "", "catalog": "", "fields": [], "years": [],
            "spec_version": SPEC_VERSION, "dimension_lists": True}
        self.member_cache = {}
        self.lock = threading.RLock()
        self.user_disconnected = False

    def metadata_response(self):
        return {**self.metadata, "disconnect_available": True,
                "connection_state": ("unconfigured" if not self.client and not self.metadata["demo"]
                                     else "idle" if self.user_disconnected else None)}

    def connection_status(self, force=False):
        # Never queue a heartbeat behind a long MDX request or a sign-in.
        if not self.lock.acquire(blocking=False):
            return {"state": "busy"}
        try:
            if not self.client:
                return ({"state": "demo", "identity": {"demo": True}} if self.metadata["demo"] else
                        {"state": "unconfigured", "identity": {"unconfigured": True}})
            client = self.client
            identity = {"demo": False, "server": client.server, "port": client.port,
                        "catalog": client.catalog, "cube": client.cube}
            result = {"identity": identity, "state": "disconnected"}
            if self.user_disconnected:
                return {"identity": identity, "state": "idle"}
            if client.sock and client.ctx and client.session_id:
                try:
                    age = client.verified_age()
                    if force or age is None or age >= 15:
                        client.probe()
                    result["state"] = "connected"
                except SSASConnectionError:
                    pass
            result.update(checked_at=client.last_verified, age_seconds=client.verified_age())
            return result
        finally:
            self.lock.release()

    def handle(self, path, data):
        if path == "/api/connection":
            return self.connection_status(force=data.get("force") is True)
        with self.lock:
            if path == "/api/metadata":
                return self.metadata_response()
            if path == "/api/disconnect":
                if self.client:
                    self.client.close()
                    self.user_disconnected = True
                self.member_cache.clear()
                return self.metadata_response()
            if path == "/api/demo":
                if not self.allow_demo:
                    raise ValueError("Деморежим в приложении отключён.")
                if self.client:
                    self.client.close()
                self.client, self.metadata = None, demo_metadata()
                self.user_disconnected = False
                self.member_cache.clear()
                return self.metadata_response()
            if path == "/api/connect":
                if not self.tls:
                    raise ValueError("SSAS sign-in requires HTTPS. HTTP mode is demo-only.")
                password = data.pop("password", "")
                required = ("server", "domain", "username", "catalog", "cube")
                if any(not isinstance(data.get(k), str) or not data[k].strip() for k in required) or not password:
                    raise ValueError("Fill in all connection fields and the password")
                candidate = SSASClient(**{k: data[k].strip() for k in required}, port=int(data.get("port", 2383)))
                try:
                    candidate.connect(password)
                    metadata = live_metadata(candidate)
                    metadata["connection"] = {"server": candidate.server, "port": candidate.port}
                except Exception:
                    candidate.close()
                    raise
                finally:
                    password = None
                if self.client:
                    self.client.close()
                self.client, self.metadata = candidate, metadata
                self.user_disconnected = False
                self.member_cache.clear()
                return self.metadata_response()
            if path in ("/api/members", "/api/query", "/api/pivot") and self.user_disconnected:
                raise UserDisconnectedError("Соединение закрыто. Нажми «Подключиться», чтобы получить данные из куба.")
            if path in ("/api/members", "/api/query", "/api/pivot") and not self.client and not self.metadata["demo"]:
                raise UserDisconnectedError("Куб не подключён. Нажми «Подключиться», чтобы получить данные.")
            if path == "/api/members":
                return live_members(self.client, self.metadata, data, self.member_cache) if self.client else demo_members(self.metadata, data)
            if path == "/api/query":
                return live_report(self.client, self.metadata, data, self.member_cache) if self.client else demo_report(self.metadata, data)
            if path == "/api/pivot":
                return live_pivot_source(self.client, self.metadata, data, self.member_cache) if self.client else demo_pivot_source(self.metadata, data)
            raise ValueError("Unknown endpoint")


def make_handler(service, port):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass  # Do not persist connection details, passwords or query data.

        def send(self, status, data, content_type="application/json; charset=utf-8"):
            body = data if isinstance(data, bytes) else json.dumps(data, ensure_ascii=False, allow_nan=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(body)

        def valid_host(self):
            return self.headers.get("Host") in (f"localhost:{port}", f"127.0.0.1:{port}")

        def do_GET(self):
            if not self.valid_host():
                return self.send(403, {"error": "Invalid host"})
            path = urlsplit(self.path).path
            if path == "/health":
                return self.send(200, {"application": "mac-ssas-prototype", "mode": "excel" if service.tls else "demo",
                                       "version": SERVER_VERSION,
                                       **({"desktop_instance": service.desktop_instance} if service.desktop_instance else {})})
            files = {"/": ("index.html", "text/html; charset=utf-8"),
                     "/index.html": ("index.html", "text/html; charset=utf-8"),
                     "/app.js": ("app.js", "text/javascript; charset=utf-8"),
                     "/pivot.js": ("pivot.js", "text/javascript; charset=utf-8"),
                     "/connection.js": ("connection.js", "text/javascript; charset=utf-8"),
                     "/style.css": ("style.css", "text/css; charset=utf-8"),
                     "/icon.svg": ("icon.svg", "image/svg+xml"),
                     **{f"/icon-{size}.png": (f"icon-{size}.png", "image/png") for size in (16, 32, 64, 80)}}
            if path not in files:
                return self.send(404, {"error": "Not found"})
            name, kind = files[path]
            body = (WEB / name).read_bytes()
            if name == "index.html":
                body = body.replace(b"__API_TOKEN__", service.token.encode())
                body = body.replace(b"__DEFAULT_APPEARANCE__", service.appearance.encode())
                from html import escape
                body = body.replace(b"__DESKTOP_INSTANCE__", escape(service.desktop_instance or "", quote=True).encode())
            self.send(200, body, kind)

        def do_POST(self):
            if not self.valid_host() or not secrets.compare_digest(self.headers.get("X-OLAP-Token", ""), service.token):
                return self.send(403, {"error": "Unauthorized request"})
            origin = self.headers.get("Origin")
            scheme = "https" if service.tls else "http"
            if origin and origin not in (f"{scheme}://localhost:{port}", f"{scheme}://127.0.0.1:{port}"):
                return self.send(403, {"error": "Invalid origin"})
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 65536:
                    return self.send(413, {"error": "Invalid request length"})
                if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
                    return self.send(415, {"error": "Use application/json"})
                data = json.loads(self.rfile.read(length))
                if not isinstance(data, dict):
                    raise ValueError("Expected a JSON object")
                self.send(200, service.handle(urlsplit(self.path).path, data))
            except UserDisconnectedError as error:
                self.send(400, {"error": str(error), "code": "ssas_closed"})
            except SSASConnectionError as error:
                self.send(400, {"error": str(error), "code": "ssas_disconnected"})
            except Exception as error:
                self.send(400, {"error": str(error)})
    return Handler


def demo_is_running(port):
    """Recognize the HTTP demo, including earlier builds without a health API."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(f"http://127.0.0.1:{port}/", timeout=2) as response:
            if response.status != 200 or response.headers.get_content_type() != "text/html":
                return False
            body = response.read(128 * 1024)
            return b"<title>Mac SSAS</title>" in body and b'name="olap-token"' in body
    except (OSError, urllib.error.URLError):
        return False


def reuse_demo(port, open_browser):
    if not demo_is_running(port):
        return False
    url = f"http://localhost:{port}"
    print(f"Демонстрация Mac SSAS уже запущена: {url}")
    print("Повторный сервер не требуется. Для остановки закрой его через Ctrl+C в первом окне Terminal.")
    if open_browser:
        webbrowser.open(url)
    return True


def https_is_running(port, cert):
    """Verify the existing server against this installation's certificate."""
    try:
        context = ssl.create_default_context(cafile=str(cert))
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                            urllib.request.HTTPSHandler(context=context))
        with opener.open(f"https://localhost:{port}/health", timeout=2) as response:
            data = json.loads(response.read(4096))
            return (response.status == 200 and data.get("application") == "mac-ssas-prototype"
                    and data.get("mode") == "excel" and data.get("version") in COMPATIBLE_EXCEL_SERVERS)
    except (OSError, urllib.error.URLError, ValueError):
        return False


def reuse_excel(port, cert):
    if not https_is_running(port, cert):
        return False
    print(f"Сервер Mac SSAS для Excel уже запущен: https://localhost:{port}")
    print("Можно открыть надстройку в Excel. Второй сервер не требуется.")
    return True


def main():
    parser = argparse.ArgumentParser(description="Mac SSAS prototype: local Excel task pane")
    parser.add_argument("--port", type=int, help="Default: demo 18784, Excel 18785")
    parser.add_argument("--cert", type=Path)
    parser.add_argument("--key", type=Path)
    parser.add_argument("--http-demo", action="store_true", help="Browser preview only; SSAS sign-in disabled")
    parser.add_argument("--open-browser", action="store_true", help="Open the demo page on startup")
    args = parser.parse_args()
    if args.port is None:
        args.port = DEMO_PORT if args.http_demo else EXCEL_PORT
    if not 1 <= args.port <= 65535:
        parser.error("Port must be between 1 and 65535")
    if not args.http_demo and not (args.cert and args.key):
        parser.error("Provide --cert and --key for Excel, or --http-demo for browser preview")
    if args.http_demo and reuse_demo(args.port, args.open_browser):
        return
    if not args.http_demo:
        if reuse_excel(args.port, args.cert):
            return
    service = Service(not args.http_demo)
    try:
        server = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(service, args.port))
    except OSError as error:
        if error.errno != errno.EADDRINUSE:
            raise
        # Another launch may have won the race after the initial check.
        if args.http_demo and reuse_demo(args.port, args.open_browser):
            return
        if not args.http_demo and reuse_excel(args.port, args.cert):
            return
        parser.exit(1, f"Порт {args.port} уже занят работающим сервером. Возможно, запущена предыдущая версия Mac SSAS.\n"
                    "Останови предыдущий сервер через Ctrl+C в его окне Terminal и запусти нужный режим снова.\n")
    server.daemon_threads = True
    if service.tls:
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.minimum_version = ssl.TLSVersion.TLSv1_2
        tls.load_cert_chain(args.cert, args.key)
        server.socket = tls.wrap_socket(server.socket, server_side=True)
    print(f"Mac SSAS {SERVER_VERSION}: {'https' if service.tls else 'http'}://localhost:{args.port}")
    print("Demo is active." if args.http_demo else "Подключись к SSAS в панели Excel. Пароль принимается только по HTTPS.")
    if args.http_demo and args.open_browser:
        webbrowser.open(f"http://localhost:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        if service.client:
            service.client.close()


if __name__ == "__main__":
    main()
