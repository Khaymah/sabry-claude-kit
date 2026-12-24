#!/usr/bin/env python3
"""
Reloads the installed kit from GitHub inside a running container, without a restart.

A cloud container receives the plugin once, when it starts, and claude.ai syncs its copy
from the repository on its own schedule, so a long-running session can sit on an old kit.
This downloads a ref of the repository (default `main`) with `gh`, checks it is a newer
sabry-kit, and swaps the plugin folder in place with two renames: hooks and skill bodies
run from the new files at once. Skill and agent lists, descriptions and hook registration
are loaded when a session starts, so the report names what needs a new session.

Runtime files kept in the folder (`.in_use/` from the platform, the self-maintain stamps)
are carried over when the new tree lacks them. The previous folder is kept
next to it as `.sabry-kit-reload-backup` for `--undo`. A git checkout is refused: pull it.

  kit_reload.py [--check] [--force] [--json] [--ref main] [--repo owner/name]
                [--source DIR|TARBALL] [--target DIR]
  kit_reload.py --undo [--target DIR]

Exit 0 done or up to date · 1 nothing to undo · 2 refused or invalid source · 3 download failed.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
from datetime import datetime, timezone

KIT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO = "Khaymah/sabry-claude-kit"
NAME = "sabry-kit"
BACKUP = ".sabry-kit-reload-backup"
TEMP = ".sabry-kit-reload-"
MARKER = ".sabry-kit-reload.json"
RUNTIME = (".in_use", ".self-maintain-last", ".sabry-kit-maintain-note")


class Refused(Exception):
    def __init__(self, message, code=2):
        super().__init__(message)
        self.code = code


def parse(version):
    core, _, pre = str(version or "").strip().lstrip("vV").partition("-")
    out = []
    for part in core.split(".")[:3]:
        digits = "".join(c for c in part if c.isdigit())
        out.append(int(digits) if digits else 0)
    return tuple(out + [0] * (3 - len(out))) + (0 if pre else 1,)


def read_json(path):
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def version_of(root):
    return str(read_json(os.path.join(root, ".claude-plugin", "plugin.json")).get("version") or "")


def validate(root):
    manifest = read_json(os.path.join(root, ".claude-plugin", "plugin.json"))
    if manifest.get("name") != NAME or not manifest.get("version"):
        raise Refused(f"source is not a {NAME} tree: .claude-plugin/plugin.json missing or wrong name")
    try:
        with open(os.path.join(root, "hooks", "hooks.json"), encoding="utf-8") as fh:
            json.load(fh)
    except (OSError, ValueError):
        raise Refused("source has no valid hooks/hooks.json")


def safe_extract(archive, dest):
    with tarfile.open(archive) as tar:
        members = tar.getmembers()
        for m in members:
            parts = m.name.replace("\\", "/").split("/")
            if m.name.startswith(("/", "\\")) or ".." in parts or m.issym() or m.islnk() or m.isdev():
                raise Refused(f"unsafe entry in archive: {m.name}")
        if not hasattr(tarfile, "data_filter"):
            raise Refused("this Python has no safe tar extraction (tarfile.data_filter): use 3.12+ or a patched 3.8-3.11")
        tar.extractall(dest, filter="data")
    entries = [e for e in os.listdir(dest) if not e.startswith(".")] or os.listdir(dest)
    if len(entries) == 1 and os.path.isdir(os.path.join(dest, entries[0])):
        return os.path.join(dest, entries[0])
    return dest


def download(repo, ref, dest):
    archive = os.path.join(dest, "kit.tgz")
    try:
        with open(archive, "wb") as fh:
            done = subprocess.run(["gh", "api", f"repos/{repo}/tarball/{ref}"], stdout=fh,
                                  stderr=subprocess.PIPE, timeout=300)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise Refused(f"download failed: {exc}", 3)
    if done.returncode != 0:
        raise Refused("download failed: " + done.stderr.decode("utf-8", "replace").strip()[:300], 3)
    return archive


def fetch(args, work):
    if args.source and os.path.isdir(args.source):
        return os.path.abspath(args.source)
    archive = args.source or download(args.repo, args.ref, work)
    if not os.path.isfile(archive):
        raise Refused(f"source not found: {archive}")
    out = os.path.join(work, "tree")
    os.makedirs(out)
    try:
        return safe_extract(archive, out)
    except tarfile.TarError as exc:
        raise Refused(f"source is not a readable tarball: {exc}")


def frontmatter_description(path):
    try:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
    except OSError:
        return None
    if not text.startswith("---"):
        return ""
    for line in text.split("---", 2)[1].splitlines():
        if line.startswith("description:"):
            return line[len("description:"):].strip()
    return ""


def inventory(root):
    found = {}
    for kind, folder, entry in (("skill", "skills", "SKILL.md"), ("agent", "agents", None),
                                ("command", "commands", None)):
        base = os.path.join(root, folder)
        if not os.path.isdir(base):
            continue
        for name in sorted(os.listdir(base)):
            path = os.path.join(base, name, entry) if entry else os.path.join(base, name)
            if entry is None and not name.endswith(".md"):
                continue
            if os.path.isfile(path):
                found[f"{kind}:{name[:-3] if entry is None else name}"] = frontmatter_description(path)
    return found


def file_text(path):
    try:
        with open(path, encoding="utf-8") as fh:
            return fh.read()
    except OSError:
        return None


def needs_new_session(old, new):
    before, after = inventory(old), inventory(new)
    out = {"added": sorted(set(after) - set(before)), "removed": sorted(set(before) - set(after)),
           "description_changed": sorted(k for k in set(before) & set(after) if before[k] != after[k]),
           "hooks_registration_changed": file_text(os.path.join(old, "hooks", "hooks.json"))
           != file_text(os.path.join(new, "hooks", "hooks.json"))}
    return out


def changelog(root, old, new):
    text = file_text(os.path.join(root, "CHANGELOG.md")) or ""
    sections, current = [], None
    for line in text.splitlines():
        if line.startswith("## "):
            version = line[3:].split("—")[0].split(" ")[0].strip()
            inside = parse(old) < parse(version) <= parse(new) if version[:1].isdigit() else False
            current = {"version": line[3:].strip(), "items": []} if inside else None
            if current:
                sections.append(current)
        elif current is not None and line.startswith("- **"):
            current["items"].append(line[4:].split("**", 1)[0].strip())
    return sections


def carry_runtime(old, new):
    for name in RUNTIME:
        src, dst = os.path.join(old, name), os.path.join(new, name)
        if not os.path.exists(src) or os.path.exists(dst):
            continue
        if os.path.isdir(src):
            shutil.copytree(src, dst, symlinks=True)
        else:
            shutil.copy2(src, dst)


def exchange(target, incoming, keep_as):
    parent = os.path.dirname(target)
    old_keep = None
    if os.path.exists(keep_as):
        old_keep = tempfile.mkdtemp(prefix=TEMP, dir=parent)
        os.rmdir(old_keep)
        os.rename(keep_as, old_keep)
    try:
        os.rename(target, keep_as)
    except BaseException:
        if old_keep:
            os.rename(old_keep, keep_as)
        raise
    try:
        os.rename(incoming, target)
    except BaseException:
        try:
            os.rename(keep_as, target)
        except OSError:
            raise Refused(f"{target} is missing: restore it with `mv {keep_as} {target}`")
        if old_keep:
            os.rename(old_keep, keep_as)
        raise
    if old_keep:
        shutil.rmtree(old_keep, ignore_errors=True)


def check_target(target):
    if os.path.exists(os.path.join(target, ".git")):
        raise Refused(f"{target} is a git checkout: run `git pull` there instead")
    current = version_of(target)
    if not current:
        raise Refused(f"{target} has no .claude-plugin/plugin.json")
    return current


def reload(args):
    target = os.path.abspath(args.target or KIT)
    current = check_target(target)
    parent = os.path.dirname(target)
    work = tempfile.mkdtemp(prefix=TEMP, dir=parent)
    try:
        source = fetch(args, work)
        validate(source)
        latest = version_of(source)
        report = {"target": target, "current": current, "latest": latest,
                  "newer": parse(latest) > parse(current), "changes": changelog(source, current, latest),
                  "new_session_needed": needs_new_session(target, source), "reloaded": False}
        if args.check:
            return report
        if not report["newer"] and not args.force:
            report["message"] = "already up to date" if parse(latest) == parse(current) else \
                f"{latest} is older than the installed {current}: pass --force to downgrade"
            return report
        staged = os.path.join(work, "staged")
        shutil.copytree(source, staged, ignore=shutil.ignore_patterns(".git", "__pycache__", MARKER))
        carry_runtime(target, staged)
        with open(os.path.join(staged, MARKER), "w", encoding="utf-8") as fh:
            json.dump({"from": current, "to": latest, "ref": None if args.source else args.ref,
                       "at": datetime.now(timezone.utc).isoformat(timespec="seconds")}, fh)
        report["backup"] = os.path.join(parent, BACKUP)
        exchange(target, staged, report["backup"])
        report["reloaded"] = True
        return report
    finally:
        shutil.rmtree(work, ignore_errors=True)


def undo(args):
    target = os.path.abspath(args.target or KIT)
    current = check_target(target)
    parent = os.path.dirname(target)
    backup = os.path.join(parent, BACKUP)
    if not version_of(backup):
        raise Refused("no backup to restore", 1)
    work = tempfile.mkdtemp(prefix=TEMP, dir=parent)
    try:
        for name in RUNTIME:
            stale = os.path.join(backup, name)
            if os.path.exists(os.path.join(target, name)):
                if os.path.isdir(stale):
                    shutil.rmtree(stale)
                elif os.path.exists(stale):
                    os.remove(stale)
        carry_runtime(target, backup)
        aside = os.path.join(work, "replaced")
        exchange(target, backup, aside)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    return {"target": target, "restored": version_of(target), "replaced": current}


def render(report):
    if "restored" in report:
        return f"restored {report['restored']} (was {report['replaced']}) in {report['target']}"
    lines = [f"installed {report['current']} · latest {report['latest']} · {report['target']}"]
    if report.get("message"):
        lines.append(report["message"])
    if report["reloaded"]:
        lines.append(f"reloaded to {report['latest']}; previous folder kept at {report['backup']}")
    for section in report["changes"]:
        lines.append(f"## {section['version']}")
        lines += [f"- {item}" for item in section["items"]]
    nn = report["new_session_needed"]
    pending = nn["added"] + nn["removed"] + nn["description_changed"]
    if pending or nn["hooks_registration_changed"]:
        lines.append("needs a new session: " + ", ".join(
            pending + (["hooks.json (hook registration)"] if nn["hooks_registration_changed"] else [])))
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="kit_reload.py")
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--undo", action="store_true")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--ref", default="main")
    ap.add_argument("--repo", default=REPO)
    ap.add_argument("--source")
    ap.add_argument("--target")
    args = ap.parse_args(argv)
    try:
        report = undo(args) if args.undo else reload(args)
    except (Refused, OSError, shutil.Error) as exc:
        code = exc.code if isinstance(exc, Refused) else 2
        print(json.dumps({"error": str(exc)}) if args.json else f"error: {exc}", file=sys.stderr)
        return code
    print(json.dumps(report, indent=2, ensure_ascii=False) if args.json else render(report))
    return 0


if __name__ == "__main__":
    sys.exit(main())
