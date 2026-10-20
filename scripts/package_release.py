"""Package an already-built app, matching source and notices for a GitHub release.

Does not change or re-sign the supplied application. Requires Python 3.10+.
"""
import argparse
import hashlib
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parents[1]
VERSION = "0.1.21"
EXCLUDED = {".git", ".venv", ".build-env", ".runtime", "__pycache__", "build", "dist"}
PRIVATE_NAMES = {"localhost.crt", "localhost.key", "settings.json", "service.lock", ".env", ".DS_Store"}
PRIVATE_SUFFIXES = {".crt", ".key", ".pem", ".p12", ".pfx", ".xlsx", ".xlsm", ".xlsb", ".xls", ".csv", ".tsv", ".log", ".pyc"}


def add_path(archive, path, relative):
    if path.is_symlink():
        target = os.readlink(path)
        if os.path.isabs(target):
            raise ValueError(f"Absolute symlink in distribution: {relative}")
        info = zipfile.ZipInfo(relative)
        info.create_system = 3
        info.external_attr = (stat.S_IFLNK | 0o755) << 16
        archive.writestr(info, target)
    else:
        archive.write(path, relative + ("/" if path.is_dir() else ""))


def add_app(archive, app):
    for base, directories, files in os.walk(app, followlinks=False):
        folder = Path(base)
        add_path(archive, folder, folder.relative_to(app.parent).as_posix())
        for name in list(directories):
            if (folder / name).is_symlink():
                directories.remove(name)
                files.append(name)
        for name in sorted(files):
            path = folder / name
            if path.name in PRIVATE_NAMES or path.suffix.lower() in PRIVATE_SUFFIXES:
                raise ValueError(f"Private file in app: {path.relative_to(app)}")
            if path.is_symlink() and not path.resolve().is_relative_to(app.resolve()):
                raise ValueError(f"Symlink leaves app: {path.relative_to(app)}")
            add_path(archive, path, path.relative_to(app.parent).as_posix())


def source_files():
    for path in sorted(ROOT.rglob("*")):
        relative = path.relative_to(ROOT)
        if not path.is_file() or set(relative.parts) & EXCLUDED or any(p.endswith(('.egg-info', '.dist-info')) for p in relative.parts):
            continue
        if path.name in PRIVATE_NAMES or path.name.startswith(".env.") or path.suffix.lower() in PRIVATE_SUFFIXES:
            continue
        if path.suffix.lower() in {".zip", ".dmg", ".pkg"} or any(p.endswith(".app") for p in relative.parts):
            continue
        if path.is_symlink():
            raise ValueError(f"Unexpected source symlink: {relative}")
        yield path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    app, output = args.app.resolve(), args.output.resolve()
    if app.name != "Mac SSAS.app":
        parser.error("Expected a built Mac SSAS.app")
    info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    if (info.get("CFBundleIdentifier"), info.get("CFBundleShortVersionString"), info.get("CFBundleVersion")) != ("org.macssas.desktop", VERSION, "21"):
        parser.error("Application identity/version/build mismatch")
    if not re.search(r'version\s*=\s*"' + re.escape(VERSION) + '"', (ROOT / "pyproject.toml").read_text()):
        parser.error("Source version mismatch")
    subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", str(app)], check=True)
    # Check frozen frontend against source before making a release.
    web = next((app / "Contents/Helpers").rglob("style.css")).parent
    for name in ["index.html", "app.js", "pivot.js", "connection.js", "style.css"]:
        if (web / name).read_bytes() != (ROOT / "src/mac_ssas/web" / name).read_bytes():
            parser.error(f"Application/frontend mismatch: {name}")
    if (app / "Contents/Resources/manifest.xml").read_bytes() != (ROOT / "addin/manifest.xml").read_bytes():
        parser.error("Application/manifest mismatch")
    output.mkdir(parents=True, exist_ok=True)
    app_zip = output / f"Mac-SSAS-{VERSION}-beta-arm64.zip"
    source_zip = output / f"Mac-SSAS-{VERSION}-source.zip"
    first_read = f"""MAC SSAS {VERSION} BETA — APPLE SILICON

Личный экспериментальный проект ieya100, написанный с помощью OpenAI Codex.
Использование на свой страх и риск, без гарантий. Код доступен под MIT.
Нет подписи Apple Developer ID и нотариализации; есть техническая ad-hoc подпись.
macOS 13+, Excel для Mac, собственный доступ к SSAS по TCP с NTLM.
Других коннекторов пока нет. Python уже включён, Terminal для работы не нужен.

1. Перенесите Mac SSAS.app в «Программы», откройте и выберите тему.
2. «Открыть сертификат» → добавить во «Вход» → Доверие → SSL → Всегда доверять.
   Закройте окно сертификата, подтвердите пароль Mac в системном окне.
3. «Добавить надстройку в Excel» → подтвердить папку → «Установить».
4. Перезапустите Excel, новая книга → Главная → Надстройки → Mac SSAS.
5. Введите своё подключение. Пресеты сохраняются без пароля.

Подробные шаги: docs/INSTALLATION_RU.md и «Инструкция» внутри приложения.
Ограничения: docs/LIMITATIONS.md. Листы OLAP_Data — источник сводных, не удаляйте их.
Сводные пересчитывают загруженный срез: важные итоги сверяйте с сервером.

Исходники, Releases и Issues: https://github.com/ieya100/mac-ssas
В приватном репозитории доступ только по приглашению. Замечания учитываются
по возможности, сроки и реализация не гарантируются.
Лицензии: LICENSE, THIRD_PARTY_NOTICES.md и licenses/.
"""
    with zipfile.ZipFile(app_zip, "w", zipfile.ZIP_DEFLATED) as archive:
        add_app(archive, app)
        archive.writestr("README_FIRST_RU.txt", first_read)
        for name in ["LICENSE", "THIRD_PARTY_NOTICES.md", "SECURITY.md", "CONTRIBUTING.md"]:
            add_path(archive, ROOT / name, name)
        for directory in ["docs", "licenses"]:
            for path in sorted((ROOT / directory).rglob("*")):
                if path.is_file():
                    add_path(archive, path, path.relative_to(ROOT).as_posix())
    with zipfile.ZipFile(source_zip, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in source_files():
            add_path(archive, path, f"mac-ssas-{VERSION}/" + path.relative_to(ROOT).as_posix())
    for archive_path in [app_zip, source_zip]:
        with zipfile.ZipFile(archive_path) as archive:
            if archive.testzip() is not None:
                raise ValueError(f"ZIP integrity failure: {archive_path.name}")
    shutil.copy2(ROOT / "addin/manifest.xml", output / "mac-ssas.xml")
    (output / "INSTALL_RU.txt").write_text(first_read)
    assets = [app_zip, source_zip, output / "mac-ssas.xml", output / "INSTALL_RU.txt"]
    (output / "SHA256SUMS.txt").write_text("".join(hashlib.sha256(p.read_bytes()).hexdigest() + "  " + p.name + "\n" for p in assets))
    print("Prepared release assets:", ", ".join(p.name for p in [*assets, output / "SHA256SUMS.txt"]))


if __name__ == "__main__":
    main()
