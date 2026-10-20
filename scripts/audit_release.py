"""Check publication hygiene and source correspondence; not a security audit."""
import argparse
import hashlib
import json
from pathlib import Path
import re
from urllib.parse import unquote
import zipfile

ROOT = Path(__file__).resolve().parents[1]
FORBIDDEN = {"localhost.crt", "localhost.key", "settings.json", "service.lock", ".env", ".DS_Store"}
FORBIDDEN_PARTS = {".git", ".venv", ".build-env", ".runtime", "__pycache__"}
FORBIDDEN_SUFFIXES = {".crt", ".key", ".pem", ".p12", ".pfx", ".xlsx", ".xlsm", ".xlsb", ".xls", ".csv", ".tsv", ".log", ".pyc"}


def check_names(names):
    errors = []
    for name in names:
        path = Path(name)
        if path.name in FORBIDDEN or path.name.startswith(".env.") or set(path.parts) & FORBIDDEN_PARTS or path.suffix.lower() in FORBIDDEN_SUFFIXES:
            errors.append(f"Private/runtime file in publication: {name}")
    return errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", type=Path)
    args = parser.parse_args()
    files = [p for p in ROOT.rglob("*") if p.is_file() and not set(p.relative_to(ROOT).parts) & {".git", ".venv", "__pycache__", "build", "dist"}]
    errors = check_names([p.relative_to(ROOT).as_posix() for p in files])
    for path in files:
        if path.suffix == ".md":
            for target in re.findall(r'\]\(([^)\s]+)(?:\s+"[^"\n]*")?\)', path.read_text()):
                if target.startswith(("http:", "https:", "mailto:", "#")):
                    continue
                relative = unquote(target.split("#", 1)[0])
                if relative and not (path.parent / relative).exists():
                    errors.append(f"Broken local link in {path.relative_to(ROOT)}: {target}")
    provenance = json.loads((ROOT / "docs/SOURCE_PROVENANCE.json").read_text())
    for relative, expected in provenance["files"].items():
        if hashlib.sha256((ROOT / relative).read_bytes()).hexdigest() != expected:
            errors.append(f"Changed working-version code: {relative}")
    if args.release:
        release = args.release.resolve()
        for line in (release / "SHA256SUMS.txt").read_text().splitlines():
            digest, name = line.split("  ", 1)
            if Path(name).name != name or hashlib.sha256((release / name).read_bytes()).hexdigest() != digest:
                errors.append(f"Checksum mismatch: {name}")
        for archive_path in release.glob("*.zip"):
            with zipfile.ZipFile(archive_path) as archive:
                if archive.testzip() is not None:
                    errors.append(f"ZIP integrity: {archive_path.name}")
                errors.extend(check_names(archive.namelist()))
    if errors:
        raise SystemExit("\n".join(errors))
    print(f"Passed: {len(files)} repository files, local Markdown links, unchanged working code, release hygiene/checksums when supplied.")


if __name__ == "__main__":
    main()
