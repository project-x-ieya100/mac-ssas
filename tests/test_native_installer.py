"""Exercise the same native file writer used after the macOS folder picker."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


@unittest.skipUnless(sys.platform == "darwin", "Native macOS installer")
class NativeInstallerTests(unittest.TestCase):
    def test_native_manifest_installs_updates_and_protects_other_files(self):
        root = Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory(prefix="native-installer-build-") as temporary:
            folder = Path(temporary)
            environment = dict(os.environ, CLANG_MODULE_CACHE_PATH=str(folder / "cache"))
            built = subprocess.run(["/usr/bin/xcrun", "swiftc", "-parse-as-library", "-swift-version", "5",
                "-module-cache-path", str(folder / "cache"), str(root / "macos/AddinInstaller.swift"),
                str(root / "tests/native_installer_checks.swift"), "-o", str(folder / "checks")],
                capture_output=True, text=True, timeout=60, env=environment)
            self.assertEqual(built.returncode, 0, built.stderr)
            checked = subprocess.run([str(folder / "checks"), str(root / "addin/manifest.xml")], capture_output=True, text=True, timeout=10)
            self.assertEqual(checked.returncode, 0, checked.stderr)
            self.assertIn("20 filesystem checks passed", checked.stdout)
