import contextlib
import errno
import io
import unittest
from unittest.mock import MagicMock, patch

from mac_ssas.server import DEMO_PORT, EXCEL_PORT, SERVER_VERSION, demo_is_running, https_is_running, main


class StartupTests(unittest.TestCase):
    def test_recognizes_earlier_demo_page(self):
        response = MagicMock()
        response.status = 200
        response.headers.get_content_type.return_value = "text/html"
        response.read.return_value = b'<title>Mac SSAS</title><meta name="olap-token" content="synthetic">'
        opener = MagicMock()
        opener.open.return_value.__enter__.return_value = response
        with patch("mac_ssas.server.urllib.request.build_opener", return_value=opener):
            self.assertTrue(demo_is_running(18783))

    def test_does_not_reuse_an_unrelated_server(self):
        response = MagicMock()
        response.status = 200
        response.headers.get_content_type.return_value = "text/html"
        response.read.return_value = b"<title>Another application</title>"
        opener = MagicMock()
        opener.open.return_value.__enter__.return_value = response
        with patch("mac_ssas.server.urllib.request.build_opener", return_value=opener):
            self.assertFalse(demo_is_running(18783))

    def test_repeat_launch_opens_existing_demo_without_binding(self):
        with patch("sys.argv", ["mac-ssas", "--http-demo", "--open-browser"]), \
             patch("mac_ssas.server.demo_is_running", return_value=True), \
             patch("mac_ssas.server.ThreadingHTTPServer") as server, \
             patch("mac_ssas.server.webbrowser.open") as browser, \
             contextlib.redirect_stdout(io.StringIO()):
            main()
            server.assert_not_called()
            browser.assert_called_once_with(f"http://localhost:{DEMO_PORT}")

    def test_simultaneous_launch_reuses_winner(self):
        with patch("sys.argv", ["mac-ssas", "--http-demo"]), \
             patch("mac_ssas.server.demo_is_running", side_effect=[False, True]), \
             patch("mac_ssas.server.ThreadingHTTPServer", side_effect=OSError(errno.EADDRINUSE, "busy")), \
             contextlib.redirect_stdout(io.StringIO()):
            main()

    def test_foreign_port_conflict_has_friendly_error(self):
        stderr = io.StringIO()
        with patch("sys.argv", ["mac-ssas", "--http-demo", "--open-browser"]), \
             patch("mac_ssas.server.demo_is_running", return_value=False), \
             patch("mac_ssas.server.ThreadingHTTPServer", side_effect=OSError(errno.EADDRINUSE, "busy")), \
             patch("mac_ssas.server.webbrowser.open") as browser, \
             contextlib.redirect_stderr(stderr), self.assertRaises(SystemExit) as result:
            main()
        self.assertEqual(result.exception.code, 1)
        self.assertIn(f"Порт {DEMO_PORT} уже занят", stderr.getvalue())
        self.assertNotIn("Traceback", stderr.getvalue())
        browser.assert_not_called()

    def test_default_ports_are_separate(self):
        self.assertNotEqual(DEMO_PORT, EXCEL_PORT)
        with patch("sys.argv", ["mac-ssas", "--http-demo"]), \
             patch("mac_ssas.server.reuse_demo", return_value=True) as reuse:
            main()
            reuse.assert_called_once_with(DEMO_PORT, False)

    def test_repeat_excel_launch_reuses_https_server(self):
        with patch("sys.argv", ["mac-ssas", "--cert", "test.crt", "--key", "test.key"]), \
             patch("mac_ssas.server.reuse_excel", return_value=True) as reuse, \
             patch("mac_ssas.server.ThreadingHTTPServer") as server:
            main()
            self.assertEqual(reuse.call_args.args[0], EXCEL_PORT)
            server.assert_not_called()

    def test_launcher_and_manifest_ports_agree(self):
        from pathlib import Path
        import xml.etree.ElementTree as ET
        from urllib.parse import urlparse
        root = Path(__file__).resolve().parents[1]
        manifest = ET.parse(root / "addin/manifest.xml").getroot()
        for element in manifest.iter():
            value = element.attrib.get("DefaultValue", "")
            if value.startswith("https://localhost:"):
                self.assertEqual(urlparse(value).port, EXCEL_PORT)
        self.assertIn(f"--port {DEMO_PORT}", (root / "Start Demo.command").read_text())
        self.assertIn(f"--port {EXCEL_PORT}", (root / "Start Excel.command").read_text())

    def test_https_reuse_accepts_current_and_compatible_frontend_only_runtime(self):
        import json
        for version, expected in ((SERVER_VERSION, True), ("0.1.12", False), ("0.1.11", False), ("0.1.10", False), ("0.1.9", False), ("0.1.8", False), ("0.1.7", False), (None, False), ("older", False)):
            with self.subTest(version=version):
                response = MagicMock()
                response.status = 200
                response.read.return_value = json.dumps({"application": "mac-ssas-prototype", "mode": "excel", "version": version}).encode()
                opener = MagicMock()
                opener.open.return_value.__enter__.return_value = response
                with patch("mac_ssas.server.ssl.create_default_context"), \
                     patch("mac_ssas.server.urllib.request.build_opener", return_value=opener):
                    self.assertEqual(https_is_running(EXCEL_PORT, "synthetic.crt"), expected)





