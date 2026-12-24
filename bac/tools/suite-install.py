#!/usr/bin/env python3
"""Install, update or roll back a verified, private BAT Suite Linux archive."""
import argparse
import fcntl
import hashlib
import json
import os
import re
import shutil
import stat
import tempfile
from pathlib import Path

APP_ID = "com.tedh.bat-suite"


def check(condition, reason):
    if not condition:
        raise SystemExit(reason)


def own_dir(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    check(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o022,
          f"Check ownership and write permissions on {path}")


def verify(folder):
    check(not folder.is_symlink() and not (folder / "suite.json").is_symlink(), "Unexpected package link")
    manifest = json.loads((folder / "suite.json").read_text())
    version = manifest["version"]
    check(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+-suite\.[0-9]+", version), "Invalid version")
    entries = manifest["files"]
    for name in ("launch", "bin/bat-suite", "lib/BAT Suite/batc-managed-runtime", "lib/BAT Suite/node-runtime/node"):
        check(name in entries and os.access(folder / name, os.X_OK), f"Missing executable {name}")
    files = set()
    for path in folder.rglob("*"):
        check(not path.is_symlink(), "Unexpected link in package")
        if path.is_dir():
            continue
        key = path.relative_to(folder).as_posix()
        if key == "suite.json":
            continue
        check(path.is_file() and key in entries, f"Unexpected file {key}")
        digest = hashlib.sha256()
        with path.open("rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(block)
        check(digest.hexdigest() == entries[key], f"Checksum mismatch for {key}")
        files.add(key)
    check(files == set(entries), "Package files missing")
    return version


def link(path, target):
    with tempfile.TemporaryDirectory(dir=path.parent) as scratch:
        new = Path(scratch) / "new"
        new.symlink_to(target)
        new.replace(path)


def install(root, source, rollback):
    own_dir(root)
    own_dir(root / "versions")
    current = root / "current"
    previous = root / "previous"
    for pointer in (current, previous):
        if pointer.is_symlink() or pointer.exists():
            check(pointer.is_symlink() and pointer.resolve().parent == root / "versions", "Unexpected installation")
    if rollback:
        check(previous.is_symlink(), "No previous version")
        verify(previous.resolve())
        target = previous.resolve()
    else:
        version = verify(source)
        target = root / "versions" / version
        if target.exists() or target.is_symlink():
            check(not target.is_symlink() and verify(target) == version
                  and (target / "suite.json").read_bytes() == (source / "suite.json").read_bytes(),
                  "Version already in use")
        else:
            with tempfile.TemporaryDirectory(dir=root) as scratch:
                stage = Path(scratch) / "stage"
                shutil.copytree(source, stage, symlinks=True)
                verify(stage)
                stage.rename(target)

    data = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
    check(data.is_absolute(), "Expected an absolute data directory")
    profile = data / APP_ID
    own_dir(profile)
    own_dir(profile / "bac")
    launcher = Path.home() / ".local/bin/bat-suite"
    own_dir(launcher.parent)
    name = str(launcher)
    check(not any(c in name for c in '\n\r"$`%\\\\'), "Unsupported launcher path")
    desktop = data / "applications" / (APP_ID + ".desktop")
    own_dir(desktop.parent)
    for path, dest in [(launcher, current / "launch"), (desktop, root / "suite.desktop")]:
        check(not os.path.lexists(path) or path.is_symlink() and path.readlink() == dest,
              f"Reserved path already in use: {path}")
    choice = profile / "bac/dashboard.json"
    if not os.path.lexists(choice):
        with choice.open("x") as stream:
            json.dump({"program": str(current / "lib/BAT Suite/batc-managed-runtime")}, stream)
    if current.is_symlink() and current.resolve() != target:
        link(previous, current.resolve())
    link(current, target)
    link(launcher, current / "launch")
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        entry = Path(tmp) / "desktop"
        entry.write_text('[Desktop Entry]\nType=Application\nName=BAT Suite\nExec="' + name
                         + '"\nIcon=' + str(current / "icon.png") + '\nTerminal=false\nCategories=Development;\n')
        entry.replace(root / "suite.desktop")
    link(desktop, root / "suite.desktop")
    print("BAT Suite", target.name, launcher)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--rollback", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    root = Path.home() / ".local/opt/bat-suite"
    own_dir(root)
    fd = os.open(root / ".install.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        install(root, Path(__file__).resolve().parent / "payload", args.rollback)


if __name__ == "__main__":
    main()
