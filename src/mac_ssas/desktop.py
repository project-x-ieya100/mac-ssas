"""Private helper for the macOS application. No passwords or query logs on disk."""
import argparse
import contextlib
import errno
import fcntl
import json
import os
from pathlib import Path
import signal
import ssl
import subprocess
import sys
import tempfile
import threading
import urllib.request
import uuid
from http.server import ThreadingHTTPServer

from .server import EXCEL_PORT, SERVER_VERSION, Service, make_handler

APP_ID = "org.macssas.desktop"
ADDIN_ID = "f392f180-dd50-4b57-8506-e9b98c595932"
THEMES = {"system", "light", "dark"}


def default_data_dir():
    return Path.home() / "Library/Application Support/Mac SSAS"


def private_directory(path):
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.chmod(0o700)


def atomic_write(path, data):
    """Write private settings/key material without leaving a partially written file."""
    fd, name = tempfile.mkstemp(prefix=".mac-ssas-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def read_settings(folder):
    path = folder / "settings.json"
    if not path.exists():
        return None
    value = json.loads(path.read_text())
    if value.get("appearance") not in THEMES or not isinstance(value.get("instance"), str):
        raise ValueError("Не удалось прочитать настройки приложения. Открой папку настроек и проверь settings.json.")
    return {"appearance": value["appearance"], "instance": value["instance"]}


def write_settings(folder, theme):
    if theme not in THEMES:
        raise ValueError("Выбери тему: Авто, Светлая или Тёмная.")
    private_directory(folder)
    old = read_settings(folder)
    settings = {"appearance": theme, "instance": old["instance"] if old else str(uuid.uuid4())}
    atomic_write(folder / "settings.json", json.dumps(settings).encode())
    return settings


@contextlib.contextmanager
def service_lock(folder):
    private_directory(folder)
    with (folder / "service.lock").open("a") as lock:
        os.chmod(lock.name, 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ValueError("Сервис этого приложения уже запущен.") from error
        yield


def validate_certificate(folder):
    cert, key = folder / "localhost.crt", folder / "localhost.key"
    if not cert.is_file() or not key.is_file():
        raise ValueError("Не найдена пара сертификата localhost. Заверши первоначальную настройку.")
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)  # Also checks that certificate and private key match.
    check = subprocess.run(["/usr/bin/openssl", "x509", "-in", str(cert), "-checkend", "0", "-noout"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if check.returncode:
        raise ValueError("Срок сертификата localhost истёк. Обнови его в настройках приложения и заново подтверди доверие в macOS.")
    return cert, key


def create_certificate(folder):
    cert, key = folder / "localhost.crt", folder / "localhost.key"
    if cert.exists() or key.exists():
        return validate_certificate(folder)
    # Use a config file: system LibreSSL on macOS need not support OpenSSL -addext.
    with tempfile.TemporaryDirectory(prefix=".certificate-", dir=folder) as temporary:
        stage = Path(temporary)
        config = stage / "openssl.cnf"
        config.write_text("""[req]
prompt = no
distinguished_name = dn
x509_extensions = local_server
[dn]
CN = Mac SSAS localhost
[local_server]
subjectAltName = DNS:localhost,IP:127.0.0.1
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
""")
        result = subprocess.run(["/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-sha256",
            "-nodes", "-days", "365", "-config", str(config), "-keyout", str(stage / "key.pem"),
            "-out", str(stage / "cert.pem")], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if result.returncode:
            raise ValueError("macOS не удалось создать локальный сертификат.")
        atomic_write(key, (stage / "key.pem").read_bytes())
        atomic_write(cert, (stage / "cert.pem").read_bytes())
    return validate_certificate(folder)


def configure(folder, theme):
    # Do not create a new settings file with a different instance when the certificate is damaged.
    private_directory(folder)
    create_certificate(folder)
    return write_settings(folder, theme)


def import_certificate(folder, source):
    """Explicit migration of the user's existing localhost pair, never credentials."""
    candidate = source / ".runtime" if (source / ".runtime").is_dir() else source
    cert, key = validate_certificate(candidate)
    # Check SAN without exposing key material; reject a certificate for another destination.
    decoded = ssl._ssl._test_decode_cert(str(cert))
    if ("DNS", "localhost") not in decoded.get("subjectAltName", ()):
        raise ValueError("Этот сертификат не предназначен для localhost.")
    with service_lock(folder):
        atomic_write(folder / "localhost.key", key.read_bytes())
        atomic_write(folder / "localhost.crt", cert.read_bytes())
    return {"imported": True}


def renew_certificate(folder):
    with service_lock(folder):
        with tempfile.TemporaryDirectory(prefix=".renew-", dir=folder) as temporary:
            cert, key = create_certificate(Path(temporary))
            atomic_write(folder / "localhost.key", key.read_bytes())
            atomic_write(folder / "localhost.crt", cert.read_bytes())
    return {"renewed": True}


def bundled_manifest():
    if getattr(sys, "frozen", False):
        return Path(sys._MEIPASS) / "addin/manifest.xml"
    return Path(__file__).resolve().parents[2] / "addin/manifest.xml"


def install_addin(destination=None, source=None):
    import xml.etree.ElementTree as ET
    source = source or bundled_manifest()
    content = source.read_bytes()
    ns = {"a": "http://schemas.microsoft.com/office/appforoffice/1.1"}
    if ET.fromstring(content).findtext("a:Id", namespaces=ns) != ADDIN_ID:
        raise ValueError("Manifest Mac SSAS повреждён.")
    destination = destination or Path.home() / "Library/Containers/com.microsoft.Excel/Data/Documents/wef"
    destination.mkdir(parents=True, exist_ok=True)
    target = destination / "mac-ssas.xml"
    if target.exists():
        try:
            existing = ET.fromstring(target.read_bytes()).findtext("a:Id", namespaces=ns)
        except ET.ParseError:
            existing = None
        if existing != ADDIN_ID:
            raise ValueError("Файл mac-ssas.xml принадлежит другой надстройке. Он не изменён.")
    atomic_write(target, content)
    return {"installed": True}


def probe(folder, port):
    settings = read_settings(folder)
    if not settings:
        return {"state": "setup"}
    try:
        context = ssl.create_default_context(cafile=str(folder / "localhost.crt"))
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context))
        with opener.open(f"https://localhost:{port}/health", timeout=1) as response:
            health = json.loads(response.read(4096))
        if (health.get("application") == "mac-ssas-prototype" and health.get("mode") == "excel"
                and health.get("version") == SERVER_VERSION and health.get("desktop_instance") == settings["instance"]):
            return {"state": "ready", "version": SERVER_VERSION}
        return {"state": "other"}
    except (OSError, ValueError):
        return {"state": "stopped"}


def serve(folder, port, parent_pid):
    settings = read_settings(folder)
    if not settings:
        raise ValueError("Сначала выбери тему оформления.")
    cert, key = validate_certificate(folder)
    with service_lock(folder):
        service = Service(True, settings["appearance"], settings["instance"])
        try:
            server = ThreadingHTTPServer(("127.0.0.1", port), make_handler(service, port))
        except OSError as error:
            if error.errno != errno.EADDRINUSE:
                raise
            raise ValueError(f"Порт {port} занят. Если работает Start Excel.command, останови прежний сервер через Ctrl+C. Приложение не останавливает чужие процессы.") from error
        server.daemon_threads = True
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        try:
            context.load_cert_chain(cert, key)
            server.socket = context.wrap_socket(server.socket, server_side=True)
            stopped = threading.Event()
            old_handlers = {sig: signal.signal(sig, lambda *_: stopped.set()) for sig in (signal.SIGTERM, signal.SIGINT)}
            def watch_parent():
                while not stopped.wait(0.5):
                    if parent_pid and os.getppid() != parent_pid:
                        stopped.set()
                server.shutdown()
            threading.Thread(target=watch_parent, daemon=True).start()
            # The preserved wire transport prints diagnostics. Never persist responses or auth data.
            with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                try:
                    server.serve_forever(poll_interval=0.2)
                finally:
                    stopped.set()
                    for sig, handler in old_handlers.items():
                        signal.signal(sig, handler)
        finally:
            server.server_close()
            if service.client:
                service.client.close()


def main():
    parser = argparse.ArgumentParser(description="Mac SSAS application helper")
    parser.add_argument("--data-dir", type=Path, default=default_data_dir())
    parser.add_argument("--port", type=int, default=EXCEL_PORT)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("settings")
    setup = commands.add_parser("configure")
    setup.add_argument("--theme", choices=sorted(THEMES), required=True)
    commands.add_parser("probe")
    commands.add_parser("install-addin")
    commands.add_parser("renew-certificate")
    migration = commands.add_parser("import-certificate")
    migration.add_argument("source", type=Path)
    run = commands.add_parser("serve")
    run.add_argument("--parent-pid", type=int, default=0)
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("Port must be between 1 and 65535")
    try:
        if args.command == "settings":
            result = read_settings(args.data_dir) or {"appearance": "system", "needs_setup": True}
        elif args.command == "configure":
            result = configure(args.data_dir, args.theme)
        elif args.command == "probe":
            result = probe(args.data_dir, args.port)
        elif args.command == "install-addin":
            result = install_addin()
        elif args.command == "renew-certificate":
            result = renew_certificate(args.data_dir)
        elif args.command == "import-certificate":
            result = import_certificate(args.data_dir, args.source)
        else:
            serve(args.data_dir, args.port, args.parent_pid)
            return
        print(json.dumps(result, ensure_ascii=False))
    except Exception as error:
        # Configuration/startup errors only; never return raw SSAS errors in a log file.
        print(json.dumps({"error": str(error)}, ensure_ascii=False))
        raise SystemExit(1)


if __name__ == "__main__":
    main()
