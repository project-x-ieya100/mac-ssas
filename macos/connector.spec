# A console helper inside a nested application bundle keeps stdio available for IPC.
from pathlib import Path
import os

root = Path(SPECPATH).parent
identity = os.environ.get("MAC_SSAS_SIGN_IDENTITY") or None
a = Analysis([str(root / "macos/connector_entry.py")], pathex=[str(root / "src")],
    binaries=[], datas=[(str(root / "src/mac_ssas/web"), "mac_ssas/web"),
                       (str(root / "addin/manifest.xml"), "addin")],
    hiddenimports=[], hookspath=[], runtime_hooks=[], excludes=["tkinter", "unittest", "pydoc", "doctest"],
    noarchive=False)
pyz = PYZ(a.pure)
exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name="mac-ssas-connector", debug=False,
          bootloader_ignore_signals=False, strip=False, upx=False, console=True,
          target_arch="arm64", codesign_identity=identity)
coll = COLLECT(exe, a.binaries, a.datas, strip=False, upx=False, name="connector")
app = BUNDLE(coll, name="MacSSASConnector.app", bundle_identifier="org.macssas.connector",
             info_plist={"LSUIElement": True, "LSMinimumSystemVersion": "13.0"})
