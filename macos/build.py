"""Build a self-contained Apple Silicon app using this build environment's Python."""
import argparse
from importlib import metadata
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import struct
import sys
import sysconfig

ROOT = Path(__file__).resolve().parents[1]
VERSION = "0.1.21"


def run(*args, **kwargs):
    subprocess.run([str(a) for a in args], check=True, **kwargs)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, default=ROOT / "dist")
    parser.add_argument("--work", type=Path, default=ROOT / "build/macos")
    args = parser.parse_args()
    deployment = sysconfig.get_config_var("MACOSX_DEPLOYMENT_TARGET") or "0"
    if tuple(int(n) for n in deployment.split(".")[:2]) > (13, 0):
        parser.error("Для сборки с поддержкой macOS 13 нужен Python, собранный с deployment target не выше 13. Используй, например, совместимую сборку Python 3.12; новый Homebrew Python может требовать более новую macOS.")
    work, output = args.work.resolve(), args.output.resolve()
    work.mkdir(parents=True, exist_ok=True); output.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ, CLANG_MODULE_CACHE_PATH=str(work / "swift-cache"),
               SWIFT_MODULECACHE_PATH=str(work / "swift-cache"), PYINSTALLER_CONFIG_DIR=str(work / "pyinstaller-cache"))
    run(sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", "--distpath", work / "frozen",
        "--workpath", work / "pyinstaller", ROOT / "macos/connector.spec", cwd=ROOT, env=env)
    app = output / "Mac SSAS.app"
    stage = output / ".Mac SSAS.build.app"
    if stage.exists(): shutil.rmtree(stage)
    contents = stage / "Contents"
    for directory in ["MacOS", "Resources", "Helpers"]: (contents / directory).mkdir(parents=True, exist_ok=True)
    shutil.copytree(work / "frozen/MacSSASConnector.app", contents / "Helpers/MacSSASConnector.app", symlinks=True)
    run("/usr/bin/xcrun", "swiftc", "-O", "-parse-as-library", "-swift-version", "5", "-target", "arm64-apple-macos13.0",
        "-module-cache-path", work / "swift-cache", ROOT / "macos/main.swift", ROOT / "macos/AddinInstaller.swift", "-o", contents / "MacOS/MacSSAS", env=env)
    run("/usr/bin/xcrun", "swiftc", "-O", "-module-cache-path", work / "swift-cache",
        ROOT / "macos/make-icon.swift", "-o", work / "make-icon", env=env)
    run(work / "make-icon", work / "AppIcon.iconset")
    # PNG-backed ICNS chunks avoid relying on the host's optional ICNS encoder.
    icon_types = [("icp4", "16x16"), ("icp5", "32x32"), ("icp6", "32x32@2x"),
                  ("ic07", "128x128"), ("ic08", "256x256"), ("ic09", "512x512"),
                  ("ic10", "512x512@2x"), ("ic11", "16x16@2x"),
                  ("ic12", "32x32@2x"), ("ic13", "128x128@2x"), ("ic14", "256x256@2x")]
    chunks = []
    for kind, size in icon_types:
        data = (work / "AppIcon.iconset" / f"icon_{size}.png").read_bytes()
        chunks.append(kind.encode("ascii") + struct.pack(">I", len(data) + 8) + data)
    payload = b"".join(chunks)
    (contents / "Resources/AppIcon.icns").write_bytes(b"icns" + struct.pack(">I", len(payload) + 8) + payload)
    for name in ["Getting Started.html"]: shutil.copy2(ROOT / "macos" / name, contents / "Resources" / name)
    shutil.copy2(ROOT / "addin/manifest.xml", contents / "Resources/manifest.xml")
    shutil.copy2(ROOT / "addin/manifest.xml", output / "mac-ssas.xml")
    shutil.copy2(ROOT / "README.md", contents / "Resources/README.md")
    licenses = contents / "Resources/Third Party Licenses"
    licenses.mkdir()
    for name in ["pyinstaller", "pycryptodome", "ntlm-auth"]:
        distribution = metadata.distribution(name)
        for path in distribution.files or []:
            if Path(path).name.lower().startswith(("license", "copying", "copyright")):
                source = distribution.locate_file(path)
                shutil.copy2(source, licenses / f"{name}-{Path(path).name}")
    python_license = Path(sys.base_prefix) / f"lib/python{sys.version_info.major}.{sys.version_info.minor}/LICENSE.txt"
    if python_license.exists(): shutil.copy2(python_license, licenses / "Python-LICENSE.txt")
    plist = {"CFBundleIdentifier": "org.macssas.desktop", "CFBundleName": "Mac SSAS",
             "CFBundleDisplayName": "Mac SSAS", "CFBundleExecutable": "MacSSAS",
             "CFBundlePackageType": "APPL", "CFBundleShortVersionString": VERSION,
             "CFBundleVersion": "21", "CFBundleIconFile": "AppIcon", "CFBundleDevelopmentRegion": "ru",
             "LSMinimumSystemVersion": "13.0", "NSHighResolutionCapable": True,
             "LSApplicationCategoryType": "public.app-category.productivity"}
    (contents / "Info.plist").write_bytes(plistlib.dumps(plist))
    identity = os.environ.get("MAC_SSAS_SIGN_IDENTITY", "-")
    signing = ["/usr/bin/codesign", "--force", "--deep", "--sign", identity]
    if identity != "-": signing.extend(["--options", "runtime", "--timestamp"])
    run(*signing, stage)
    run("/usr/bin/codesign", "--verify", "--deep", "--strict", stage)
    if app.exists():
        previous = work / "Mac SSAS.previous.app"
        if previous.exists(): shutil.rmtree(previous)
        app.rename(previous)
    stage.rename(app)
    archive = output / f"Mac-SSAS-{VERSION}-beta-arm64.zip"
    run("/usr/bin/ditto", "-c", "-k", "--sequesterRsrc", "--keepParent", app, archive)
    print(f"Built: {app}\nArchive: {archive}")


if __name__ == "__main__":
    main()
