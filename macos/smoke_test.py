"""Exercise the actual frozen helper after moving the app and removing Python/PATH."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import socket
import ssl
import subprocess
import tempfile
import time
import urllib.request


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("app", type=Path)
    parser.add_argument("--work", type=Path, required=True)
    args = parser.parse_args()
    args.work.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="moved app ", dir=args.work) as temporary:
        folder = Path(temporary).resolve()
        app = folder / "Mac SSAS moved.app"
        shutil.copytree(args.app.resolve(), app, symlinks=True)
        subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", str(app)], check=True)
        helper = app / "Contents/Helpers/MacSSASConnector.app/Contents/MacOS/mac-ssas-connector"
        profile, home = folder / "private profile", folder / "empty home"
        home.mkdir()
        environment = {"HOME": str(home), "PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"}
        def command(*arguments):
            result = subprocess.run([str(helper), "--data-dir", str(profile), *arguments],
                env=environment, cwd=folder, capture_output=True, text=True, timeout=15)
            assert result.returncode == 0, result.stdout or result.stderr
            return json.loads(result.stdout)
        assert command("settings")["needs_setup"]
        settings = command("configure", "--theme", "dark")
        certificate = (profile / "localhost.crt").read_bytes()
        command("install-addin")
        manifest = home / "Library/Containers/com.microsoft.Excel/Data/Documents/wef/mac-ssas.xml"
        assert manifest.read_bytes() == (app / "Contents/Resources/manifest.xml").read_bytes()
        context = ssl.create_default_context(cafile=str(profile / "localhost.crt"))
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context))
        def start_and_check():
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0)); port = sock.getsockname()[1]
            process = subprocess.Popen([str(helper), "--data-dir", str(profile), "--port", str(port),
                "serve", "--parent-pid", str(os.getpid())], env=environment, cwd=folder,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                for _ in range(60):
                    assert process.poll() is None, process.communicate()
                    try:
                        with opener.open(f"https://localhost:{port}/health", timeout=0.3) as response:
                            health = json.loads(response.read())
                        break
                    except OSError: time.sleep(0.05)
                else: raise AssertionError("Frozen service did not become ready")
                assert health["desktop_instance"] == settings["instance"]
                assert health["mode"] == "excel" and health["version"] == "0.1.21"
                with opener.open(f"https://localhost:{port}/?_host_Info=Excel$Mac", timeout=2) as response:
                    page = response.read()
                assert b'name="olap-appearance" content="dark"' in page
                assert f'name="olap-installation" content="{settings["instance"]}"'.encode() in page
                token = re.search(rb'<meta name="olap-token" content="([^"]+)"', page).group(1).decode()
                def post(path, data):
                    request = urllib.request.Request(f"https://localhost:{port}"+path,
                        data=json.dumps(data).encode(), headers={"Content-Type":"application/json",
                        "Origin":f"https://localhost:{port}", "X-OLAP-Token":token})
                    with opener.open(request, timeout=2) as response: return json.loads(response.read())
                metadata = post("/api/metadata", {})
                assert metadata["demo"] is False and metadata["connection_state"] == "unconfigured"
                assert metadata["fields"] == metadata["years"] == [] and metadata["cube"] == ""
                assert post("/api/connection", {}) == {"state":"unconfigured", "identity":{"unconfigured":True}}
                assert b'id="demo"' not in page
                assert re.search(rb'<section\b[^>]*\bid="fields-panel"[^>]*\bhidden(?:\s|>)', page)
                for endpoint in ["/api/query", "/api/pivot", "/api/members", "/api/demo"]:
                    try:
                        post(endpoint, {})
                    except urllib.error.HTTPError as error:
                        assert error.code == 400
                        assert "error" in json.loads(error.read())
                    else:
                        raise AssertionError(f"Unconfigured application accepted {endpoint}")
                for path in ["/app.js", "/pivot.js", "/connection.js", "/style.css", "/icon-32.png"]:
                    with opener.open(f"https://localhost:{port}"+path, timeout=2) as response:
                        assert response.status == 200 and response.read()
            finally:
                if process.poll() is None:
                    process.terminate()
                    try: process.wait(timeout=5)
                    except subprocess.TimeoutExpired: process.kill(); process.wait(); raise
                stdout, stderr = process.communicate()
            assert process.returncode == 0, (stdout, stderr)
            assert stdout == stderr == b"", "The service wrote unexpected diagnostics"
            assert command("--port", str(port), "probe")["state"] == "stopped"
        start_and_check()
        assert command("settings")["appearance"] == "dark"
        assert (profile / "localhost.crt").read_bytes() == certificate
        start_and_check()
        print("Frozen app passed: relocation, no external Python, theme persistence, certificate reuse, TLS verification, manifest install, all web assets, empty startup, demo disabled, reports blocked without a connection, clean stop and restart.")


if __name__ == "__main__": main()
