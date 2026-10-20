import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request
from http.server import ThreadingHTTPServer

from mac_ssas import desktop


class DesktopTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="mac-ssas desktop ")
        self.addCleanup(self.temporary.cleanup)
        self.folder = Path(self.temporary.name) / "profile"

    def helper(self, *args, **kwargs):
        return subprocess.run([sys.executable, "-m", "mac_ssas.desktop", "--data-dir", str(self.folder),
                               *args], capture_output=True, text=True, timeout=10, **kwargs)

    def test_first_run_does_not_create_files_until_theme_is_chosen(self):
        self.assertIsNone(desktop.read_settings(self.folder))
        self.assertFalse(self.folder.exists())
        result = self.helper("settings")
        self.assertEqual(json.loads(result.stdout), {"appearance": "system", "needs_setup": True})
        self.assertFalse(self.folder.exists())

    def test_theme_and_certificate_survive_reconfiguration(self):
        first = desktop.configure(self.folder, "dark")
        cert = (self.folder / "localhost.crt").read_bytes()
        key = (self.folder / "localhost.key").read_bytes()
        second = desktop.configure(self.folder, "light")
        self.assertEqual(first["instance"], second["instance"])
        self.assertEqual(second["appearance"], "light")
        self.assertEqual((self.folder / "localhost.crt").read_bytes(), cert)
        self.assertEqual((self.folder / "localhost.key").read_bytes(), key)
        self.assertEqual(set(second), {"instance", "appearance"})
        self.assertEqual(self.folder.stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.folder / "localhost.key").stat().st_mode & 0o777, 0o600)

    def test_incomplete_certificate_pair_is_not_silently_replaced(self):
        desktop.private_directory(self.folder)
        (self.folder / "localhost.crt").write_text("incomplete certificate")
        with self.assertRaisesRegex(ValueError, "пара|пары"):
            desktop.configure(self.folder, "system")
        self.assertFalse((self.folder / "settings.json").exists())
        self.assertEqual((self.folder / "localhost.crt").read_text(), "incomplete certificate")

    def test_owned_manifest_can_be_updated_but_foreign_file_is_preserved(self):
        destination = Path(self.temporary.name) / "wef"
        desktop.install_addin(destination)
        original = (destination / "mac-ssas.xml").read_bytes()
        desktop.install_addin(destination)
        self.assertEqual((destination / "mac-ssas.xml").read_bytes(), original)
        (destination / "mac-ssas.xml").write_text("foreign file")
        with self.assertRaisesRegex(ValueError, "другой надстройке"):
            desktop.install_addin(destination)
        self.assertEqual((destination / "mac-ssas.xml").read_text(), "foreign file")

    def test_explicit_certificate_migration_copies_only_the_local_pair(self):
        old = Path(self.temporary.name) / "prototype/.runtime"
        desktop.private_directory(old)
        desktop.create_certificate(old)
        (old / "unrelated-secret.txt").write_text("not a configuration input")
        desktop.configure(self.folder, "dark")
        desktop.import_certificate(self.folder, old.parent)
        self.assertEqual((self.folder / "localhost.crt").read_bytes(), (old / "localhost.crt").read_bytes())
        self.assertFalse((self.folder / "unrelated-secret.txt").exists())
        self.assertEqual(desktop.read_settings(self.folder)["appearance"], "dark")

    def test_renewal_is_explicit_and_does_not_replace_settings(self):
        settings = desktop.configure(self.folder, "dark")
        old_cert = (self.folder / "localhost.crt").read_bytes()
        desktop.renew_certificate(self.folder)
        self.assertNotEqual(old_cert, (self.folder / "localhost.crt").read_bytes())
        self.assertEqual(settings, desktop.read_settings(self.folder))
        desktop.validate_certificate(self.folder)

    def test_lock_prevents_a_second_service_and_certificate_replacement(self):
        desktop.configure(self.folder, "system")
        with desktop.service_lock(self.folder):
            with self.assertRaisesRegex(ValueError, "уже запущен"):
                with desktop.service_lock(self.folder): pass
            with self.assertRaisesRegex(ValueError, "уже запущен"):
                desktop.renew_certificate(self.folder)

    def start(self, port, parent=None):
        process = subprocess.Popen([sys.executable, "-m", "mac_ssas.desktop", "--data-dir", str(self.folder),
            "--port", str(port), "serve", "--parent-pid", str(os.getpid() if parent is None else parent)],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        def cleanup():
            if process.poll() is None:
                process.terminate()
                try: process.wait(timeout=5)
                except subprocess.TimeoutExpired: process.kill(); process.wait()
            process.communicate()
        self.addCleanup(cleanup)
        return process

    def free_port(self):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            return sock.getsockname()[1]

    def test_tls_service_bundles_page_and_theme_and_releases_port_on_termination(self):
        desktop.configure(self.folder, "dark")
        port = self.free_port(); process = self.start(port)
        for _ in range(50):
            if desktop.probe(self.folder, port)["state"] == "ready": break
            self.assertIsNone(process.poll(), "Helper failed before becoming ready")
            time.sleep(0.05)
        self.assertEqual(desktop.probe(self.folder, port)["state"], "ready")
        context = ssl.create_default_context(cafile=str(self.folder / "localhost.crt"))
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context))
        with opener.open(f"https://localhost:{port}/", timeout=2) as response:
            page = response.read()
        self.assertIn(b'name="olap-appearance" content="dark"', page)
        installation = desktop.read_settings(self.folder)["instance"]
        self.assertIn(f'name="olap-installation" content="{installation}"'.encode(), page)
        self.assertNotIn(b"__API_TOKEN__", page)
        self.assertNotIn(b"__DEFAULT_APPEARANCE__", page)
        self.assertNotIn(b"__DESKTOP_INSTANCE__", page)
        process.terminate(); process.wait(timeout=5)
        self.assertEqual(process.returncode, 0)
        self.assertEqual(process.communicate(), ("", ""))
        self.assertEqual(desktop.probe(self.folder, port)["state"], "stopped")
        with desktop.service_lock(self.folder): pass

    def test_parent_exit_stops_helper_instead_of_leaving_orphan_server(self):
        desktop.configure(self.folder, "system")
        process = self.start(self.free_port(), parent=1)
        process.wait(timeout=5)
        self.assertEqual(process.returncode, 0)

    def test_foreign_port_is_reported_without_stopping_other_server(self):
        desktop.configure(self.folder, "system")
        foreign = ThreadingHTTPServer(("127.0.0.1", 0), lambda *args: None)
        self.addCleanup(foreign.server_close)
        process = self.start(foreign.server_address[1])
        stdout, stderr = process.communicate(timeout=5)
        self.assertEqual(process.returncode, 1)
        self.assertIn("занят", json.loads(stdout)["error"])
        self.assertEqual(stderr, "")
        self.assertGreater(foreign.fileno(), 0)


if __name__ == "__main__": unittest.main()
