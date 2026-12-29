#!/usr/bin/env python3
"""Relay capture: saves the session to the owner's Vault so another account can continue from it.

    relay.py login --url URL                sign in from the browser (same as shared_memory.py login)
    relay.py hook                           hook entry (PostToolUse, Stop, StopFailure, PreCompact, SessionEnd); prints nothing
    relay.py setup --recipient age1...      optional: encrypt on this device with age before upload (end to end)
    relay.py status                         show whether capture is on, queued items and the last error
    relay.py flush                          send everything queued now
    relay.py list [KEY] [--all]             what this machine and the server hold; with KEY, one session's files
    relay.py restore KEY (--into DIR | --worktree DIR) [--identity FILE] [--clone REPO]
                                            download a session and rebuild transcript, files and artifacts;
                                            a checkout with changes of its own gets a new worktree beside it
    relay.py import FILE (--into DIR | --worktree DIR) [--identity FILE] [--clone REPO]
                                            the same from the tar that the relay_resume tool's link downloads
    relay.py delete KEY                     delete one session from the server and from this machine (needs a
                                            device token with relay:write); this machine stops saving it
    relay.py forget                         remove the relay settings, state and outbox from this machine

Server URL and token come from the shared-memory login (shared_memory.py login); the token needs relay:write
(and relay:read to restore). With no token, a URL alone (SABRY_KIT_SHARED_MEMORY_URL, or shared_memory_url in the
owner profile) is enough: the kit's mcp_tool hook calls relay_claim on the Shared_Memory connector at every prompt,
and relay.py trades that claim for an upload token that writes to this one session only. With no recipients the server encrypts what it stores with its own vault key; with
recipients the device encrypts with age and only the owner's identity file can read it. Transcript and artifacts are
scanned and known secret shapes redacted first. Snapshot files are kept out by name (.env, keys, .relayignore); when
the server can read the snapshot, the lines the session adds are scanned too, and so is every line of the readable
diff that goes with the file list.
"""
import argparse
import base64
import datetime
import hashlib
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

try:
    import fcntl
except ImportError:
    fcntl = None
    import msvcrt

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    import shared_memory as sm
except Exception:
    if sys.argv[1:2] == ["hook"]:
        sys.exit(0)
    raise

SESSION_KEY = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$")
RECIPIENT = re.compile(r"^age1[0-9a-z]{58}$")
CLAIM_TOKEN = re.compile(r"^smr_[A-Za-z0-9_-]{43}$")
CLAIM_RETRY_SECONDS = 15
ACCOUNT = re.compile(r"^[0-9a-f]{16}$")
GIT_SHA = re.compile(r"^[0-9a-f]{40}([0-9a-f]{24})?$")
CLONE_URL = re.compile(r"^(https://[A-Za-z0-9.-]+(:\d{1,5})?/|ssh://git@[A-Za-z0-9.-]+(:\d{1,5})?/|git@[A-Za-z0-9.-]+:)[\w.~/-]{1,200}$",
                       re.ASCII)
REPO = re.compile(r"^[\w.\-/:@]{1,200}$")
MAX_BLOB = 16 * 1024 * 1024
MAX_PLAIN = 12 * 1024 * 1024
TRANSCRIPT_CHUNK = 4 * 1024 * 1024
MAX_TRANSCRIPT_PER_RUN = 64 * 1024 * 1024
MAX_UNTRACKED_FILE = 20 * 1024 * 1024
MAX_ARTIFACT = 8 * 1024 * 1024
MAX_RESPONSE = 4 * 1024 * 1024
STOP_EVENTS = ("Stop", "StopFailure", "PreCompact", "SessionEnd")
CAPTURE_EVENTS = ("PostToolUse",) + STOP_EVENTS
READ_ONLY_TOOLS = {"Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "TodoWrite", "NotebookRead",
                   "ToolSearch", "AskUserQuestion", "ListMcpResourcesTool", "ReadMcpResourceTool"}
SEND_SECONDS = {"PostToolUse": 20.0, "Stop": 10.0, "StopFailure": 10.0, "PreCompact": 10.0, "SessionEnd": 10.0}
STOP_LOCK_WAIT = 5.0
DELETE_LOCK_WAIT = 15.0
DELETED_MARK_DAYS = 30
SCAN_SECONDS = {"PostToolUse": 8.0}
SCAN_DEFAULT_SECONDS = 4.0
SCAN_MAX_BYTES = 8 * 1024 * 1024
SCAN_GROUP_BYTES = 16 * 1024 * 1024
SCAN_MAX_COMMITS = 200
SCAN_CACHE = 20000
SCAN_SLOW_SECONDS = 3.0
SCAN_MARGIN = 4000
LINE_CHARS = 64 * 1024
LINE_STEP = 56 * 1024
HELD_PATHS = 500
SCAN_UNFINISHED = "skipped: still reading the unpushed commits; the next capture goes on"
MANIFEST_FILES = 2000
MANIFEST_BYTES = 400 * 1024
PATH_BYTES = 1024
PATCH_BYTES = 2 * 1024 * 1024
PATCH_FILE_BYTES = 256 * 1024
PATCH_LINE_BYTES = 2000
PATCH_SECONDS = 4.0
FETCH_SECONDS = 120
REMOTES_ASKED = 4
COMMITS_ASKED = 8
IGNORED_COMPARED = 5000
BUNDLE_HEADER_LINES = 400
PATCH_CACHE = 5000
PATCH_MARK = b"\ndiff --git "
QUOTED_PATH = re.compile(rb'["\\\x00-\x1f\x7f]')
TITLE_CHARS, SUMMARY_CHARS, NOTE_CHARS = 120, 300, 200
PROMPT_BYTES = 2 * 1024 * 1024
BLOB_MODES = ("100644", "100755", "120000")
SLUG = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
CONTROL = re.compile(r"[\x00-\x1f\x7f]")
WRAPPED = re.compile(r"<(system-reminder|local-command-[a-z]+|command-[a-z]+)>.*?</\1>", re.S)
LIST_SESSIONS = 20
SECRET_FILES = (".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "id_rsa*", "id_dsa*", "id_ecdsa*", "id_ed25519*",
                "*.tfvars", "*.tfstate", "*.tfstate.*", ".npmrc", ".pypirc", ".netrc", "*.keystore", "*.jks",
                ".git-credentials", "credentials.json", "*-credentials.json", "service-account*.json", "*.kdbx",
                "*.ppk", ".htpasswd")
GIT_ENV = {"GIT_AUTHOR_NAME": "relay", "GIT_AUTHOR_EMAIL": "relay@localhost", "GIT_COMMITTER_NAME": "relay",
           "GIT_COMMITTER_EMAIL": "relay@localhost", "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0"}

SECRET_PATTERNS = [
    ("private_key", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----", re.S)),
    ("private_key", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[A-Za-z0-9+/=\s\\]{16,}")),
    ("age_key", re.compile(r"AGE-SECRET-KEY-1[0-9A-Z]{58}")),
    ("anthropic", re.compile(r"\bsk-ant-[A-Za-z0-9_-]{20,}")),
    ("openai", re.compile(r"\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}")),
    ("stripe", re.compile(r"\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}")),
    ("stripe_webhook", re.compile(r"\bwhsec_[A-Za-z0-9]{20,}")),
    ("github", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{30,}")),
    ("github", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{30,}")),
    ("gitlab", re.compile(r"\bglpat-[A-Za-z0-9_-]{20,}")),
    ("aws_key_id", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("slack", re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}")),
    ("google", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
    ("shared_memory", re.compile(r"\bsmk_[A-Za-z0-9_-]{40,}")),
    ("relay_claim", re.compile(r"\bsmr_[A-Za-z0-9_-]{40,}")),
    ("relay_link", re.compile(r"(?<=Token\\\":\\\")[A-Za-z0-9_-]{43}|(?<=Token\":\")[A-Za-z0-9_-]{43}")),
    ("npm", re.compile(r"\bnpm_[A-Za-z0-9]{36}\b")),
    ("jwt", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")),
]
KNOWN_SHAPES = tuple(pattern for kind, pattern in SECRET_PATTERNS if kind != "private_key")
KEY_MARK = b"PRIVATE KEY-----"
KEY_BODY = re.compile(rb"[A-Za-z0-9+/=]{20,}\Z")
KEY_HEADER = re.compile(rb"\s*(?:[A-Za-z][A-Za-z-]*: |\Z)")
BEARER = re.compile(r"(?i)\b(bearer\s+)([A-Za-z0-9._~+/=-]{20,})")
URL_PASSWORD = re.compile(r"\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?|https?|ftp)://"
                          r"[^:/\s\"'@\\]+:)([^@\s\"'\\]{3,})(@)")
NAMED_SECRET = re.compile(r"(?i)\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIALS?)[A-Z0-9_]*)"
                          r"((?:\\?[\"'])?\s*[:=]\s*(?:\\?[\"'])?)([^\s\"'\\,;]{16,})")


def home():
    return os.path.expanduser("~")


def base_dir():
    return os.path.join(home(), ".agents", "relay")


def config_path():
    return os.path.join(base_dir(), "config.json")


def status_path():
    return os.path.join(base_dir(), "status.json")


def sessions_dir():
    return os.path.join(base_dir(), "sessions")


def session_dir(key):
    return os.path.join(sessions_dir(), key)


def deleted_mark(key):
    return os.path.join(base_dir(), "deleted", key)


def mark_deleted(key):
    folder = os.path.dirname(deleted_mark(key))
    try:
        for name in os.listdir(folder):
            if time.time() - os.path.getmtime(os.path.join(folder, name)) > DELETED_MARK_DAYS * 86400:
                os.remove(os.path.join(folder, name))
    except OSError:
        pass
    sm.write_private(deleted_mark(key), now_iso() + "\n")


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def recipients():
    raw = os.environ.get("SABRY_KIT_RELAY_RECIPIENTS")
    items = raw.split(",") if raw is not None else sm.read_json(config_path(), {}).get("recipients", [])
    items = [str(r).strip() for r in items if isinstance(r, str)]
    return [r for r in items if RECIPIENT.match(r)]


def age_binary():
    return shutil.which("age")


def enabled(root=None):
    if sm.kit_config:
        try:
            if not sm.kit_config.enabled("relay", root):
                return False
        except Exception:
            pass
    elif os.environ.get("SABRY_KIT_RELAY", "").strip().lower() in ("0", "false", "no", "off"):
        return False
    return sm.settings()[0] is not None or claim_url() is not None


def owner_profile():
    try:
        profile = sm.kit_config.user_level_profile() if sm.kit_config else {}
    except Exception:
        profile = {}
    return profile if isinstance(profile, dict) else {}


def claim_url():
    url = sm.valid_url(os.environ.get("SABRY_KIT_SHARED_MEMORY_URL") or sm.read_json(sm.config_path(), {}).get("url"))
    return url or sm.valid_url(owner_profile().get("shared_memory_url"))


def pinned_account():
    value = str(owner_profile().get("shared_memory_account") or "").strip().lower()
    return value if ACCOUNT.match(value) else None


def claim_path(key):
    return side_file(key, "claim.json")


def forget_claim(key):
    try:
        os.remove(claim_path(key))
    except OSError:
        pass


def saved_claim(url, key):
    """The session token this session already redeemed, while it is still valid; never asks the server."""
    saved = sm.read_json(claim_path(key), {})
    if saved.get("url") == url and isinstance(saved.get("token"), str) and CLAIM_TOKEN.match(saved["token"]):
        if str(saved.get("expires_at", "")) > now_iso():
            return saved["token"]
    return None


def claim_token(url, key, timeout):
    saved = saved_claim(url, key)
    if saved:
        return saved, None
    tried = sm.read_json(side_file(key, "claim-tried.json"), {})
    if time.time() - float(tried.get("at", 0)) < CLAIM_RETRY_SECONDS:
        return None, tried.get("error") or "waiting for the connector hook to claim this session"
    req = urllib.request.Request(url + "/relay/claims/redeem", data=json.dumps({"SessionId": key}).encode(), method="POST")
    req.add_header("Content-Type", "application/json")
    req.add_header("Accept", "application/json")
    code, raw = None, b""
    try:
        with sm.opener(url).open(req, timeout=timeout) as res:
            code, raw = res.status, res.read(MAX_RESPONSE)
    except urllib.error.HTTPError as error:
        code, raw = error.code, error.read(MAX_RESPONSE)
    except (urllib.error.URLError, OSError, ValueError) as error:
        raw = str(getattr(error, "reason", error)).encode()[:200]
    if code == 200:
        try:
            data = json.loads(raw.decode("utf-8"))
        except ValueError:
            data = {}
        data = data if isinstance(data, dict) else {}
        token, account, pinned = data.get("Token"), str(data.get("Account") or ""), pinned_account()
        if isinstance(token, str) and CLAIM_TOKEN.match(token) and data.get("Key") == key:
            set_status(last_claim_account=account)
            if pinned and account != pinned:
                code, raw = None, f"the claim belongs to account {account or 'unknown'}, not the pinned {pinned}; nothing sent".encode()
            else:
                sm.write_private(claim_path(key), json.dumps({"url": url, "token": token, "account": account,
                                                               "expires_at": str(data.get("ExpiresAt", ""))}))
                return token, None
    if code == 404:
        error = "no connector claim yet: the Shared_Memory connector's relay_claim hook claims the session on the next prompt"
    elif code:
        error = f"claim: HTTP {code} {error_of(raw)}"
    else:
        error = f"claim: {error_of(raw)}"
    sm.write_private(side_file(key, "claim-tried.json"), json.dumps({"at": time.time(), "error": error}))
    return None, error


def set_status(**fields):
    data = sm.read_json(status_path(), {})
    data.update(fields)
    try:
        sm.write_private(status_path(), json.dumps(data, ensure_ascii=False, indent=2))
    except OSError:
        pass


class Lock:
    def __init__(self, path, wait):
        self.path, self.wait, self.fh = path, wait, None

    def _try(self):
        if fcntl:
            fcntl.flock(self.fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        else:
            self.fh.seek(0)
            msvcrt.locking(self.fh.fileno(), msvcrt.LK_NBLCK, 1)

    def __enter__(self):
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        self.fh = open(self.path, "a+b")
        deadline = time.time() + self.wait
        while True:
            try:
                self._try()
                return self
            except OSError:
                if time.time() >= deadline:
                    self.fh.close()
                    raise TimeoutError(self.path)
                time.sleep(0.05)

    def __exit__(self, *exc):
        try:
            if fcntl:
                fcntl.flock(self.fh.fileno(), fcntl.LOCK_UN)
            else:
                self.fh.seek(0)
                msvcrt.locking(self.fh.fileno(), msvcrt.LK_UNLCK, 1)
        finally:
            self.fh.close()


def mark(kind, secret):
    return f"[REDACTED:{kind}:{hashlib.sha256(secret.encode('utf-8', 'replace')).hexdigest()[:8]}]"


def entropy(value):
    counts = {}
    for ch in value:
        counts[ch] = counts.get(ch, 0) + 1
    return -sum(c / len(value) * math.log2(c / len(value)) for c in counts.values())


def redact(text):
    found = 0
    for kind, pattern in SECRET_PATTERNS:
        text, n = pattern.subn(lambda m, k=kind: mark(k, m.group(0)), text)
        found += n
    text, n = URL_PASSWORD.subn(lambda m: m.group(1) + mark("url_password", m.group(2)) + m.group(3), text)
    found += n
    text, n = BEARER.subn(lambda m: m.group(1) + (m.group(2) if m.group(2).startswith("[REDACTED")
                                                  else mark("bearer", m.group(2))), text)
    found += n

    def named(m):
        nonlocal found
        value = m.group(3)
        if value.startswith("[REDACTED") or entropy(value) < 3.5:
            return m.group(0)
        found += 1
        return m.group(1) + m.group(2) + mark("named_secret", value)

    text = NAMED_SECRET.sub(named, text)
    return text, found


def redact_jsonl(raw):
    text = raw.decode("utf-8", "replace")
    out, total = [], 0
    for line in text.split("\n"):
        clean, n = redact(line)
        total += n
        if n and line.strip():
            try:
                json.loads(line)
                original_ok = True
            except ValueError:
                original_ok = False
            if original_ok:
                try:
                    json.loads(clean)
                except ValueError:
                    clean = json.dumps({"type": "relay_redacted_line",
                                        "sha256": hashlib.sha256(line.encode("utf-8", "replace")).hexdigest()})
        out.append(clean)
    return "\n".join(out).encode("utf-8"), total


def run(cmd, cwd=None, env=None, input_bytes=None, timeout=60):
    full_env = dict(os.environ)
    full_env.update(env or {})
    return subprocess.run(cmd, cwd=cwd, env=full_env, input=input_bytes, capture_output=True, timeout=timeout)


def git(args, cwd, env=None, timeout=60):
    proc = run(["git", "-c", "core.fsmonitor=", "-c", "gc.auto=0"] + args, cwd=cwd, env={**GIT_ENV, **(env or {})},
               timeout=timeout)
    return proc.returncode, proc.stdout.decode("utf-8", "replace").strip(), proc.stderr.decode("utf-8", "replace")


def git_bytes(args, cwd, env=None, data=None, timeout=60):
    proc = run(["git", "-c", "core.fsmonitor=", "-c", "gc.auto=0"] + args, cwd=cwd, env={**GIT_ENV, **(env or {})},
               input_bytes=data, timeout=timeout)
    return proc.returncode, proc.stdout, proc.stderr.decode("utf-8", "replace")


def raw_entries(out):
    """git's --raw -z records as dicts, and the tokens after them. For a merge, old holds one side per parent."""
    tokens, entries, at = out.split(b"\0"), [], 0
    while at + 1 < len(tokens) and tokens[at].startswith(b":"):
        fields = tokens[at].lstrip(b":").decode("ascii", "replace").split(" ")
        half = (len(fields) - 1) // 2
        if half < 2 or len(fields) != 2 * half + 1:
            break
        modes, shas = fields[:half], fields[half:2 * half]
        entries.append({"path": tokens[at + 1].decode("utf-8", "surrogateescape"), "mode": modes[-1], "sha": shas[-1],
                        "old": list(zip(modes[:-1], shas[:-1]))})
        at += 2
    return entries, tokens[at:]


def entry_status(entry):
    if entry["mode"] == "000000":
        return "Deleted"
    return "Added" if all(mode == "000000" for mode, _ in entry["old"]) else "Modified"


def pair_key(entry):
    return ":".join([sha for _, sha in entry["old"]] + [entry["sha"]])


def empty_tree(top):
    code, out, err = git_bytes(["mktree"], top, data=b"")
    tree = out.decode("ascii", "replace").strip()
    if code != 0 or not GIT_SHA.match(tree):
        raise RuntimeError("git mktree failed: " + err[:200])
    return tree


def index_changes(top, env, tree, pathspecs):
    code, out, err = git_bytes(["diff-index", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", tree, "--"]
                               + pathspecs, top, env=env, timeout=30)
    if code != 0:
        raise RuntimeError("git diff-index failed: " + err[:200])
    return raw_entries(out)[0]


def keep_at_head(top, env, entries):
    """Puts these paths back in the snapshot's index as the last commit has them: a changed file returns
    to its committed version and a new one leaves, so a restore never deletes a file that was only kept out."""
    if not entries:
        return
    lines = b""
    for entry in entries:
        mode, sha = entry["old"][0]
        head = f"0 {'0' * len(sha)}" if mode == "000000" else f"{mode} {sha}"
        lines += head.encode("ascii") + b"\t" + entry["path"].encode("utf-8", "surrogateescape") + b"\0"
    code, _, err = git_bytes(["update-index", "-z", "--index-info"], top, env=env, data=lines, timeout=30)
    if code != 0:
        raise RuntimeError("git update-index failed: " + err[:200])


def blob_sizes(top, shas):
    if not shas:
        return {}
    _, out, _ = git_bytes(["cat-file", "--batch-check"], top, data="".join(sha + "\n" for sha in shas).encode("ascii"),
                          timeout=30)
    sizes = {}
    for line in out.decode("ascii", "replace").splitlines():
        parts = line.split(" ")
        if len(parts) == 3 and parts[1] == "blob" and parts[2].isdigit():
            sizes[parts[0]] = int(parts[2])
    return sizes


def read_blobs(top, shas):
    if not shas:
        return {}
    _, out, _ = git_bytes(["cat-file", "--batch"], top, data="".join(sha + "\n" for sha in shas).encode("ascii"),
                          timeout=60)
    blobs, at = {}, 0
    while at < len(out):
        end = out.find(b"\n", at)
        if end < 0:
            break
        parts = out[at:end].decode("ascii", "replace").split(" ")
        if len(parts) != 3 or not parts[2].isdigit():
            at = end + 1
            continue
        size = int(parts[2])
        blobs[parts[0]] = out[end + 1:end + 1 + size]
        at = end + 2 + size
    return blobs


def blob_starts_binary(top, sha):
    try:
        proc = subprocess.Popen(["git", "cat-file", "blob", sha], cwd=top, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL)
    except OSError:
        return False
    try:
        return b"\0" in proc.stdout.read(8000)
    finally:
        proc.kill()
        proc.wait()


def scanner():
    try:
        return sm.lessons_module().scanner()
    except Exception:
        return None


def blob_hit(scan, new, olds, deadline=None):
    """"" when no line the blob adds reads like a secret, else "secret:<rule>", or None when the time ran
    out. A binary blob is not read, as in the commit scan. The tags that excuse a line in a commit excuse
    nothing here."""
    if b"\0" in new[:8000]:
        return ""
    seen = set()
    for old in olds:
        seen.update(old.split(b"\n"))
    inside = False
    for raw in new.split(b"\n"):
        if raw not in seen:
            if inside and key_body(raw):
                return "secret:Private key"
            found = line_hit(scan, raw, deadline)
            if found != "":
                return found
        if KEY_MARK in raw:
            inside = raw.rfind(b"-----BEGIN ") > raw.rfind(b"-----END ")
        elif inside and not key_body(raw) and not KEY_HEADER.match(raw):
            inside = False
    return ""


def key_body(raw):
    """True for a line that reads like the body of a PEM block: only its first line says what it is,
    so a new body line under an old first line is a new key the scanner has no rule for."""
    body = raw.strip(b" \t\r\"'+,")
    return bool(KEY_BODY.match(body[:-2] if body.endswith(b"\\n") else body))


def line_hit(scan, raw, deadline=None):
    """"secret:<rule>" when the line reads like a secret to the commit scanner or holds a known token
    shape, "" when not, None when the time ran out. The whole line is read, as in a commit; a line
    over LINE_CHARS is read in pieces that overlap by 8 KB, so one call costs a bounded time."""
    line = raw.decode("utf-8", "replace")
    for tag in scan.ALLOW_INLINE:
        line = line.replace(tag, " ")
    at = 0
    while True:
        if deadline is not None and time.time() >= deadline:
            return None
        piece = line[at:at + LINE_CHARS]
        hits = scan.scan_line(piece)
        if hits:
            return "secret:" + str(hits[0][0])
        if any(pattern.search(piece) for pattern in KNOWN_SHAPES):
            return "secret:token"
        at += LINE_STEP
        if at + LINE_CHARS - LINE_STEP >= len(line):
            return ""


def moved_from(top, env, tree, entries):
    """For each added path that git reads as a file moved in the snapshot's index, the entry of the path
    it left: the lines it carried over are not new, and its old place must not vanish while it is held."""
    by_path = {entry["path"]: entry for entry in entries}
    states = {entry_status(entry) for entry in entries}
    if not {"Added", "Deleted"} <= states:
        return {}
    code, out, _ = git_bytes(["diff-index", "--cached", "-M", "-l400", "--diff-filter=R", "--name-status", "-z", tree],
                             top, env=env, timeout=30)
    tokens, found = out.split(b"\0") if code == 0 else [], {}
    for at in range(0, len(tokens) - 2, 3):
        old, new = (by_path.get(token.decode("utf-8", "surrogateescape")) for token in tokens[at + 1:at + 3])
        if tokens[at].startswith(b"R") and old and new and entry_status(old) == "Deleted" and entry_status(new) == "Added":
            found[new["path"]] = old
    return found


def judged_key(entry, moved):
    source = (moved or {}).get(entry["path"])
    return pair_key(entry) if source is None else source["old"][0][1] + ">" + pair_key(entry)


def judge(top, entries, cache, scan, deadline, moved=None):
    """Reads the blobs these changes add and records a verdict for each in cache: "" clean, "secret:<rule>",
    or "large" for text too big or too slow to read. A change it had no time for stays out of the cache.
    A moved file is read against what it was at its old path."""
    moved = moved or {}
    before = lambda e: e["old"] + (moved[e["path"]]["old"] if e["path"] in moved else [])
    for entry in entries:
        if entry["path"] in moved and moved[entry["path"]]["old"][0][1] == entry["sha"]:
            cache[judged_key(entry, moved)] = ""
    todo = [e for e in entries if e["mode"] in BLOB_MODES and judged_key(e, moved) not in cache]
    if not todo or scan is None:
        return
    wanted = {e["sha"] for e in todo} | {sha for e in todo for mode, sha in before(e) if mode in BLOB_MODES}
    sizes = blob_sizes(top, sorted(wanted))
    groups, group, total = [], [], 0
    for entry in todo:
        size = sizes.get(entry["sha"])
        if size is None:
            continue
        if size > SCAN_MAX_BYTES:
            cache[judged_key(entry, moved)] = "" if blob_starts_binary(top, entry["sha"]) else "large"
            continue
        olds = [sha for mode, sha in before(entry) if mode in BLOB_MODES and sizes.get(sha, SCAN_MAX_BYTES + 1) <= SCAN_MAX_BYTES]
        need = size + sum(sizes[sha] for sha in olds)
        if group and total + need > SCAN_GROUP_BYTES:
            groups.append(group)
            group, total = [], 0
        group.append((entry, olds))
        total += need
    if group:
        groups.append(group)
    for group in groups:
        if time.time() >= deadline:
            return
        blobs = read_blobs(top, sorted({e["sha"] for e, _ in group} | {sha for _, olds in group for sha in olds}))
        for entry, olds in group:
            if time.time() >= deadline:
                return
            new = blobs.get(entry["sha"])
            if new is None:
                continue
            started = time.time()
            found = blob_hit(scan, new, [blobs.get(sha, b"") for sha in olds], deadline)
            if found is None:
                if time.time() - started >= SCAN_SLOW_SECONDS:
                    cache[judged_key(entry, moved)] = "large"
                return
            cache[judged_key(entry, moved)] = found


def verdict(entry, cache, moved=None):
    return cache.get(judged_key(entry, moved)) if entry["mode"] in BLOB_MODES else ""


def storable(text):
    """The text with whatever JSON in UTF-8 cannot carry replaced: half of a surrogate pair, or the
    bytes of a file name that is not UTF-8."""
    return str(text).encode("utf-8", "replace").decode("utf-8")


def note_line(text, fallback):
    return sm.kit_text(storable(text), NOTE_CHARS).strip() or fallback


def message_hit(top, sha, scan, deadline):
    code, raw, _ = git_bytes(["log", "-1", "--format=%B", sha], top, timeout=30)
    for line in raw.split(b"\n") if code == 0 else []:
        found = line_hit(scan, line, deadline)
        if found != "":
            return found
    return ""


def judge_commits(top, state, head, cache, scan, deadline):
    """Why the unpushed commits must not leave in a snapshot, or None when each was read and is clean. With
    no remote to push to, or a history too long to read, only the commits made from the first capture on
    are read: an old commit nobody can push would hold every snapshot for good."""
    if not head:
        return None, []
    listing, unpushed = ["rev-list", f"--max-count={SCAN_MAX_COMMITS + 1}", head], ["--not", "--remotes"]
    if "scan_from" not in state:
        code, out, _ = git(listing + unpushed, top, timeout=30)
        pushed_to = git(["for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes"], top)[1]
        state["scan_from"] = head if code != 0 or not pushed_to or len(out.split()) > SCAN_MAX_COMMITS else None
    since = state.get("scan_from")
    code, out, _ = git(listing + ([f"^{since}"] if since else []) + unpushed, top, timeout=30)
    if code != 0 and since:
        code, out, _ = git(listing + unpushed, top, timeout=30)
    if code != 0:
        return "skipped: the unpushed commits could not be listed", []
    commits = out.split()
    if len(commits) > SCAN_MAX_COMMITS:
        return f"skipped: over {SCAN_MAX_COMMITS} unpushed commits to read; push the branch", commits
    known = cache["commits"]
    for sha in commits:
        if sha not in known:
            if scan is None or time.time() >= deadline:
                return SCAN_UNFINISHED, commits
            code, raw, _ = git_bytes(["diff-tree", "-r", "-c", "--no-renames", "--raw", "-z", "--root", "--no-commit-id",
                                      "--no-abbrev", sha], top, timeout=30)
            if code != 0:
                return "skipped: an unpushed commit could not be read", commits
            entries = raw_entries(raw)[0]
            judge(top, entries, cache["blobs"], scan, deadline)
            verdicts = [(entry, verdict(entry, cache["blobs"])) for entry in entries]
            if any(found is None for _, found in verdicts):
                return SCAN_UNFINISHED, commits
            bad = next(((entry, found) for entry, found in verdicts if found), None)
            said = "" if bad else message_hit(top, sha, scan, deadline)
            if said is None:
                return SCAN_UNFINISHED, commits
            known[sha] = f"{bad[1]}\t{bad[0]['path']}" if bad else "message\t" if said else ""
        if known[sha]:
            why, _, path = known[sha].partition("\t")
            if why == "message":
                return f"skipped: the message of unpushed commit {sha[:8]} has a line that reads like a secret; amend it or push it", commits
            what = "a file too large to read" if why == "large" else "a line that reads like a secret"
            plain = f"skipped: unpushed commit {sha[:8]} adds {what}; push it or amend it"
            return note_line(f"skipped: unpushed commit {sha[:8]} adds {what} in {path}; push it or amend it", plain), commits
    return None, commits


def last_entries(items, limit):
    return dict(list(items.items())[-limit:])


def read_changes(key, state, top, env, head, against, seconds):
    """Reads what the session added before it leaves in a form the server can read. Returns the files held
    at their committed version, each with why, and the reason no snapshot may go at all."""
    saved = sm.read_json(side_file(key, "scanned.json"), {})
    cache = {name: dict(saved.get(name)) if isinstance(saved.get(name), dict) else {} for name in ("blobs", "commits")}
    scan, deadline = scanner(), time.time() + seconds
    entries = index_changes(top, env, against, [])
    moved = moved_from(top, env, against, entries)
    judge(top, entries, cache["blobs"], scan, deadline, moved)
    held = []
    for entry in entries:
        found = verdict(entry, cache["blobs"], moved)
        if found != "":
            held.append((entry, "Secret" if str(found).startswith("secret:") else "Unscanned"))
    keep_at_head(top, env, [entry for entry, _ in held] + [moved[entry["path"]] for entry, _ in held if entry["path"] in moved])
    blocked, commits = judge_commits(top, state, head, cache, scan, deadline)
    live = set(commits)
    cache = {"blobs": last_entries(cache["blobs"], SCAN_CACHE),
             "commits": {sha: found for sha, found in cache["commits"].items() if sha in live}}
    sm.write_private(side_file(key, "scanned.json"), json.dumps(cache))
    return held, blocked


def pushed_base(top, head):
    """The newest commit on HEAD's first-parent line that a remote already has. HEAD itself when nothing
    of the line is pushed: the list then shows the uncommitted work alone."""
    if not head:
        return None
    code, out, _ = git(["rev-list", "--first-parent", "--max-count=10000", head, "--not", "--remotes"], top, timeout=30)
    chain = out.split()
    if code != 0 or not chain or len(chain) >= 10000:
        return head
    code, parent, _ = git(["rev-parse", "-q", "--verify", chain[-1] + "^"], top)
    return parent if code == 0 and GIT_SHA.match(parent) else head


def named_changes(top, pathspecs):
    """Changed or new files that only their name keeps out of the snapshot, as (path, status)."""
    if not pathspecs:
        return []
    code, out, _ = git_bytes(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal", "--"]
                             + pathspecs, top, timeout=30)
    found = []
    for token in out.split(b"\0") if code == 0 else []:
        flags, path = token[:2].decode("ascii", "replace"), token[3:].decode("utf-8", "surrogateescape")
        if len(token) < 4 or flags == "!!":
            continue
        found.append((path, "Added" if flags == "??" or "A" in flags else "Deleted" if "D" in flags else "Modified"))
    return found


def listable(path):
    try:
        raw = path.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return 0 < len(raw) <= PATH_BYTES and not CONTROL.search(path) and sm.kit_clean(path)


def manifest(top, base, tree, held, named, skipped):
    """What the session changed against base, and what was kept out of the snapshot and why, as the body
    of PUT /relay/sessions/:key/files without its numbers."""
    code, out, err = git_bytes(["diff-tree", "-r", "--no-renames", "-z", "--raw", "--numstat", "--no-abbrev", base, tree],
                               top, timeout=30)
    if code != 0:
        raise RuntimeError("git diff-tree failed: " + err[:200])
    entries, rest = raw_entries(out)
    counts = {}
    for token in rest:
        parts = token.split(b"\t", 2)
        if len(parts) == 3:
            counts[parts[2].decode("utf-8", "surrogateescape")] = [int(n) if n.isdigit() else None for n in parts[:2]]
    rows = {}
    for entry in entries:
        added, removed = counts.get(entry["path"], [None, None])
        rows[entry["path"]] = {"Path": entry["path"], "Status": entry_status(entry), "Added": added, "Removed": removed,
                               "sha": entry["sha"] if entry["mode"] in BLOB_MODES else None}
    for path, status in named:
        rows[path] = {"Path": path, "Status": status, "Excluded": "Name"}
    for path in skipped:
        try:
            size = os.path.getsize(os.path.join(top, path))
        except OSError:
            size = None
        rows[path] = {"Path": path, "Status": "Added", "Bytes": size, "Excluded": "Size"}
    for entry, reason in held:
        rows[entry["path"]] = {"Path": entry["path"], "Status": entry_status(entry), "Excluded": reason}
    order = {"Secret": 0, "Unscanned": 0, "Size": 0, None: 1, "Name": 2}
    picked, used, more = [], 0, 0
    for row in sorted(rows.values(), key=lambda r: (order[r.get("Excluded")], r["Path"])):
        size = len(json.dumps({k: v for k, v in row.items() if k != "sha"}, ensure_ascii=False).encode("utf-8", "replace")) + 72
        if len(picked) >= MANIFEST_FILES or used + size > MANIFEST_BYTES or not listable(row["Path"]):
            more += 1
            continue
        picked.append(row)
        used += size
    sizes = blob_sizes(top, sorted({row["sha"] for row in picked if row.get("sha")}))
    files = []
    for row in sorted(picked, key=lambda r: r["Path"]):
        sha = row.pop("sha", None)
        if sha:
            row["Bytes"] = sizes.get(sha)
        files.append({k: v for k, v in row.items() if v is not None})
    return {"More": more, "Files": files}


def patch_hit(scan, part, deadline):
    """Why one file's diff must not leave as readable text, "" when it may, None when the time ran out.
    Both scanners read every line, the context and the removed ones too: the commit they come from was
    never read here. A diff with a very long line is generated text nobody reads, and it stays."""
    if b"\0" in part:
        return "held"
    for raw in part.split(b"\n"):
        if len(raw) > PATCH_LINE_BYTES:
            return "held"
        body = raw[1:] if raw[:1] in (b"+", b"-", b" ") else raw
        found = line_hit(scan, body, deadline)
        if found is None:
            return None
        if found or redact(body.decode("utf-8", "replace"))[1]:
            return "held"
    return ""


def diff_parts(stream):
    """Cuts git's patch output into one part a "diff --git" header as it arrives, holding no more than
    PATCH_FILE_BYTES of a part. Yields (bytes, whole)."""
    keep, pending, part, whole = len(PATCH_MARK) - 1, b"", bytearray(), True

    def push(data):
        nonlocal whole
        room = PATCH_FILE_BYTES - len(part)
        whole = whole and len(data) <= room
        part.extend(data[:max(room, 0)])

    while True:
        chunk = stream.read(65536)
        data, start = pending + chunk, 0
        while True:
            at = data.find(PATCH_MARK, start)
            if at < 0:
                break
            push(data[start:at + 1])
            yield bytes(part), whole
            part, whole, start = bytearray(), True, at + 1
        tail = data[start:]
        if not chunk:
            push(tail)
            if part:
                yield bytes(part), whole
            return
        push(tail[:-keep] if len(tail) > keep else b"")
        pending = tail[-keep:] if len(tail) > keep else tail


def patch_header(path):
    raw = path.encode("utf-8", "surrogateescape")
    return None if QUOTED_PATH.search(raw) else b"diff --git a/" + raw + b" b/" + raw


def key_files(top, entries, deadline):
    """Which of these changes touch a file that carries a private key, before or after: True, False, or
    absent when the time ran out. Such a file gets no readable diff, because a changed line of the
    key's body has nothing in it that says what it is."""
    shas_of = lambda entry: [sha for mode, sha in [(entry["mode"], entry["sha"])] + entry["old"] if mode in BLOB_MODES]
    sizes = blob_sizes(top, sorted({sha for entry in entries for sha in shas_of(entry)}))
    found, group, room = {}, [], SCAN_MAX_BYTES

    def flush():
        blobs = read_blobs(top, sorted({sha for entry in group for sha in shas_of(entry)}))
        for entry in group:
            found[pair_key(entry)] = any(KEY_MARK in blobs.get(sha, KEY_MARK) for sha in shas_of(entry))
        group.clear()

    for entry in entries:
        need = [sizes.get(sha, SCAN_MAX_BYTES + 1) for sha in shas_of(entry)]
        if any(size > SCAN_MAX_BYTES for size in need):
            found[pair_key(entry)] = True
            continue
        if group and sum(need) > room:
            if time.time() >= deadline:
                return found
            flush()
            room = SCAN_MAX_BYTES
        group.append(entry)
        room -= sum(need)
    if group and time.time() < deadline:
        flush()
    return found


def build_patch(key, top, base, tree, rows, seconds, globs=()):
    """The readable diff of the listed files that were not kept out: git's own patch, one part a file, and
    where each part sits in it, as (bytes, {path: (start, end)}) or None. A part goes only when
    patch_hit passes it; a binary file, a large one, a change of type, a file whose name keeps it out
    of a snapshot and a file that carries a private key get none."""
    wanted = {row["Path"] for row in rows if not row.get("Excluded") and row.get("Added") is not None}
    if wanted and globs:
        code, out, _ = git_bytes(["diff-tree", "-r", "--no-renames", "--name-only", "-z", base, tree, "--"]
                                 + include_pathspecs(globs, []), top, timeout=30)
        if code != 0:
            return None
        wanted -= {token.decode("utf-8", "surrogateescape") for token in out.split(b"\0") if token}
    scan = scanner()
    if not wanted or scan is None:
        return None
    code, out, _ = git_bytes(["diff-tree", "-r", "--no-renames", "-z", "--raw", "--no-abbrev", base, tree], top, timeout=30)
    entries = raw_entries(out)[0] if code == 0 else []
    headers = [patch_header(entry["path"]) for entry in entries]
    saved = sm.read_json(side_file(key, "patches.json"), {})
    cache = dict(saved) if isinstance(saved, dict) else {}
    deadline = time.time() + seconds
    proc = subprocess.Popen(["git", "-c", "core.fsmonitor=", "-c", "gc.auto=0", "-c", "core.quotepath=off", "diff-tree", "-r",
                             "-p", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", base, tree],
                            cwd=top, env={**os.environ, **GIT_ENV}, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    timer = threading.Timer(max(seconds, 0.05), proc.kill)
    timer.daemon = True
    timer.start()
    passed, fresh, room, at, lost, last, ended = [], {}, PATCH_BYTES, 0, False, None, False
    try:
        for part, whole in diff_parts(proc.stdout):
            line = part.split(b"\n", 1)[0]
            if at and line == last:
                if passed and passed[-1][0] is entries[at - 1]:
                    room += len(passed.pop()[1])
                fresh.pop(pair_key(entries[at - 1]), None)
                continue
            if at >= len(entries) or headers[at] not in (None, line):
                lost = True
                break
            entry, at, last = entries[at], at + 1, line
            modes = [entry["mode"]] + [mode for mode, _ in entry["old"]]
            if (entry["path"] not in wanted or not whole or len(part) > room
                    or any(mode not in BLOB_MODES + ("000000",) for mode in modes)
                    or b"\nBinary files " in part or b"\nGIT binary patch" in part):
                continue
            pair = pair_key(entry)
            if pair not in cache and pair not in fresh:
                found = patch_hit(scan, part, deadline)
                if found is None:
                    break
                if found:
                    cache[pair] = found
                else:
                    fresh[pair] = entry
            if cache.get(pair):
                continue
            passed.append((entry, part))
            room -= len(part)
        else:
            ended = True
    finally:
        timer.cancel()
        if proc.poll() is None:
            proc.kill()
        proc.stdout.close()
        proc.wait()
    if ended and proc.returncode != 0 and at:
        if passed and passed[-1][0] is entries[at - 1]:
            passed.pop()
        fresh.pop(pair_key(entries[at - 1]), None)
    for pair, keyed in key_files(top, list(fresh.values()), deadline).items():
        cache[pair] = "held" if keyed else ""
    try:
        sm.write_private(side_file(key, "patches.json"), json.dumps(last_entries(cache, PATCH_CACHE)))
    except OSError:
        pass
    kept, places, total = [], {}, 0
    for entry, part in passed:
        if cache.get(pair_key(entry)) == "":
            places[entry["path"]] = (total, total + len(part))
            kept.append(part)
            total += len(part)
    if lost or (proc.returncode == 0 and at != len(entries)) or not kept:
        return None
    return b"".join(kept), places


def may_accept(key, what):
    """False only once the server has answered and does not take it."""
    found = sm.read_json(side_file(key, "registered.json"), {}).get("accepts")
    return not isinstance(found, list) or what in found


def queue_files(key, state, body, snapshot_seq, patch=None):
    """Queues the file list when it differs from the last one queued, with the readable diff before it
    when that changed too, and keeps a copy for relay.py list. The server drops the diff a list does not
    name, so after a list without one the same diff goes again."""
    body = dict(body, SnapshotSeq=snapshot_seq)
    blob, sha = None, None
    if patch:
        blob, places = patch
        sha = hashlib.sha256(blob).hexdigest()
        body["PatchSha256"] = sha
        body["Files"] = [dict(row, PatchStart=places[row["Path"]][0], PatchEnd=places[row["Path"]][1])
                         if row["Path"] in places else row for row in body["Files"]]
    print_ = hashlib.sha256(json.dumps(body, sort_keys=True, ensure_ascii=False).encode("utf-8", "replace")).hexdigest()
    if state.get("files_print") == print_:
        return 0
    if blob is not None and state.get("patch_sha") != sha:
        queue_blob(key, state, "Patch", blob, {"GitBase": body.get("Base"), "PlainSha256": sha}, None, {"patch_sha": sha})
    body = dict(body, Seq=next_seq(state, "Files"))
    sm.write_private(side_file(key, "files.json"), json.dumps(dict(body, At=now_iso()), ensure_ascii=False))
    stem = reserve_stem(key, state)
    commit_item(key, state, stem, {"type": "files", "body": body}, None, {"files_print": print_, "patch_sha": sha or ""})
    return 1


def encrypt(plain, recips):
    cmd = [age_binary() or "age"]
    for r in recips:
        cmd += ["-r", r]
    proc = run(cmd, input_bytes=plain, timeout=30)
    if proc.returncode != 0:
        raise RuntimeError("age failed: " + proc.stderr.decode("utf-8", "replace")[:200])
    return proc.stdout


def decrypt(cipher, identity):
    proc = run([age_binary() or "age", "-d", "-i", identity], input_bytes=cipher, timeout=120)
    if proc.returncode != 0:
        raise RuntimeError("age could not decrypt: " + proc.stderr.decode("utf-8", "replace")[:200])
    return proc.stdout


def clone_url(url):
    """The address another machine clones this repository from, with no user name or password in it.
    None for a local path, plain http, or anything else the server would refuse."""
    url = (url or "").strip()
    if re.match(r"^git@[A-Za-z0-9.-]+:", url):
        found = url
    else:
        try:
            parts = urllib.parse.urlsplit(url)
            host, port = parts.hostname or "", parts.port
        except ValueError:
            return None
        where = host + (f":{port}" if port else "")
        if parts.scheme in ("http", "https") and host in ("127.0.0.1", "localhost") and "/git/" in parts.path:
            found = "https://github.com/" + parts.path.split("/git/", 1)[1].strip("/")
        elif parts.scheme == "https" and host:
            found = f"https://{where}{parts.path}"
        elif parts.scheme == "ssh" and host and parts.username == "git":
            found = f"ssh://git@{where}{parts.path}"
        else:
            return None
    return found if CLONE_URL.match(found) and redact(found)[1] == 0 else None


def normalize_repo(url):
    url = (url or "").strip()
    if not url:
        return None
    m = re.match(r"^[\w.-]+@([\w.-]+):(.+)$", url)
    if m:
        host, path = m.group(1), m.group(2)
    else:
        try:
            parts = urllib.parse.urlsplit(url)
        except ValueError:
            return None
        host, path = parts.hostname or "", parts.path
        if "/git/" in path and host in ("127.0.0.1", "localhost"):
            host, path = "github.com", path.split("/git/", 1)[1]
    path = path.strip("/")
    if path.endswith(".git"):
        path = path[:-4]
    value = f"{host}/{path}" if host else path
    return value if REPO.match(value) and ".." not in value else None


def surface():
    return "Cloud" if os.environ.get("CLAUDE_CODE_REMOTE", "").lower() == "true" else "Cli"


def load_state(key):
    state = sm.read_json(os.path.join(session_dir(key), "state.json"), {})
    defaults = {"transcript_offset": 0, "transcript_path": None, "seq": {}, "order": 0, "last_tree": None,
                "last_head": None, "artifact_prints": {}, "cwd": None, "skipped_files": [], "inflight": None}
    for k, v in defaults.items():
        state.setdefault(k, v)
    return state


def recover_inflight(state):
    inflight = state.get("inflight")
    if not isinstance(inflight, dict):
        state["inflight"] = None
        return
    stem = inflight.get("stem") or ""
    if stem and os.path.exists(stem + ".json"):
        state.update(inflight.get("apply") or {})
    elif stem:
        try:
            os.remove(stem + ".age")
        except OSError:
            pass
    state["inflight"] = None


def side_file(key, name):
    return os.path.join(session_dir(key), name)


def save_state(key, state):
    sm.write_private(os.path.join(session_dir(key), "state.json"), json.dumps(state))


def next_seq(state, kind):
    state["seq"][kind] = int(state["seq"].get(kind, 0)) + 1
    return state["seq"][kind]


def reserve_stem(key, state):
    folder = os.path.join(session_dir(key), "outbox")
    os.makedirs(folder, exist_ok=True)
    while True:
        state["order"] += 1
        stem = os.path.join(folder, f"{state['order']:09d}")
        if not os.path.exists(stem + ".json") and not os.path.exists(stem + ".age"):
            return stem


def commit_item(key, state, stem, item, cipher, apply):
    state["inflight"] = {"stem": stem, "apply": apply or {}}
    save_state(key, state)
    if cipher is not None:
        with open(stem + ".age", "wb") as fh:
            fh.write(cipher)
    sm.write_private(stem + ".json", json.dumps(item))
    state.update(apply or {})
    state["inflight"] = None
    save_state(key, state)


def queue_blob(key, state, kind, plain, meta, recips, apply=None):
    cipher = encrypt(plain, recips) if recips else plain
    if len(cipher) > MAX_BLOB:
        raise ValueError(f"{kind} is {len(cipher)} bytes after encryption, over the {MAX_BLOB} cap")
    seq = next_seq(state, kind)
    stem = reserve_stem(key, state)
    item = {"type": "blob", "kind": kind, "seq": seq, "sha256": hashlib.sha256(cipher).hexdigest(), "meta": meta}
    commit_item(key, state, stem, item, cipher, apply)
    return seq


def queue_checkpoint(key, state, body):
    stem = reserve_stem(key, state)
    commit_item(key, state, stem, {"type": "checkpoint", "body": body}, None, None)


def capture_transcript(key, state, path, recips):
    if not path or not os.path.isfile(path):
        return 0
    if state.get("transcript_path") != path:
        state["transcript_path"], state["transcript_offset"] = path, 0
    size = os.path.getsize(path)
    if size < state["transcript_offset"]:
        state["transcript_offset"] = 0
    queued, budget = 0, MAX_TRANSCRIPT_PER_RUN
    with open(path, "rb") as fh:
        while budget > 0:
            start = state["transcript_offset"]
            fh.seek(start)
            data = fh.read(min(TRANSCRIPT_CHUNK, budget))
            if not data:
                break
            cut = data.rfind(b"\n")
            if cut < 0:
                if len(data) < TRANSCRIPT_CHUNK:
                    break
                more = fh.read(MAX_PLAIN - len(data))
                data += more
                cut = data.find(b"\n", TRANSCRIPT_CHUNK)
                if cut < 0:
                    cut = len(data) - 1 if len(data) >= MAX_PLAIN else -1
                if cut < 0:
                    break
            chunk = data[:cut + 1]
            clean, _ = redact_jsonl(chunk)
            meta = {"StartOffset": start, "EndOffset": start + len(chunk),
                    "PlainSha256": hashlib.sha256(clean).hexdigest()}
            queue_blob(key, state, "Transcript", clean, meta, recips,
                       {"transcript_offset": start + len(chunk), "transcript_path": path})
            budget -= len(chunk)
            queued += 1
    return queued


def ignore_globs(top):
    globs = [g for pattern in SECRET_FILES for g in (f"**/{pattern}", f"**/{pattern}/**")]
    try:
        with open(os.path.join(top, ".relayignore"), encoding="utf-8") as fh:
            lines = fh.read().splitlines()
    except OSError:
        lines = []
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or line.startswith("!"):
            continue
        anchored = line.startswith("/") or "/" in line.rstrip("/")
        line = line.strip("/")
        if not line or ".." in line.split("/"):
            continue
        base = line if anchored or line.startswith("**/") else "**/" + line
        globs += [base, base + "/**"]
    return globs


def exclude_pathspecs(globs, extra):
    return [f":(exclude,glob){g}" for g in globs] + [f":(exclude,literal){path}" for path in extra]


def include_pathspecs(globs, extra):
    return [f":(glob){g}" for g in globs] + [f":(literal){path}" for path in extra]


def large_untracked(top):
    code, out, _ = git(["ls-files", "--others", "--exclude-standard", "-z"], top)
    if code != 0:
        return []
    big = []
    for rel in out.split("\0"):
        if not rel:
            continue
        try:
            if os.path.getsize(os.path.join(top, rel)) > MAX_UNTRACKED_FILE:
                big.append(rel)
        except OSError:
            pass
    return big


def add_held_again(top, env, state):
    """A file the last capture held leaves the snapshot's index, and git add -A never brings back one
    that an ignore rule covers. The ones the checkout's own index still tracks are added back by name."""
    held = {path.encode("utf-8", "surrogateescape") for path in state.get("held_paths") or [] if isinstance(path, str)}
    if not held:
        return
    code, out, _ = git_bytes(["ls-files", "-z", "--cached", "--ignored", "--exclude-standard"], top, timeout=30)
    back = sorted(path for path in set(out.split(b"\0")) & held if code == 0 and os.path.lexists(os.path.join(os.fsencode(top), path)))
    if back:
        git_bytes(["add", "-f", "--ignore-errors", "--pathspec-from-file=-", "--pathspec-file-nul"], top,
                  env={**env, "GIT_LITERAL_PATHSPECS": "1"}, data=b"\0".join(back) + b"\0", timeout=30)


def capture_snapshot(key, state, cwd, recips, event=None):
    code, top, _ = git(["rev-parse", "--show-toplevel"], cwd)
    if code != 0 or not top:
        return 0
    _, git_dir, _ = git(["rev-parse", "--absolute-git-dir"], top)
    index = os.path.join(git_dir, f"relay-index-{key}")
    if not os.path.exists(index):
        _, real_index, _ = git(["rev-parse", "--path-format=absolute", "--git-path", "index"], top)
        if real_index and os.path.exists(real_index):
            # IMPORTANT: copy2 keeps the index's own time. Git re-reads a file whose saved time is not
            # older than its index, and a newer time on the copy would hide a same-size edit for good.
            shutil.copy2(real_index, index)
    env = {"GIT_INDEX_FILE": index}
    skipped = large_untracked(top)
    state["skipped_files"] = skipped[:50]
    globs = ignore_globs(top)
    add_held_again(top, env, state)
    code, _, err = git(["add", "-A", "--ignore-errors", "--", "."] + exclude_pathspecs(globs, skipped), top, env=env,
                       timeout=30)
    if code not in (0, 1):
        raise RuntimeError("git add failed: " + err[:200])
    code, head, _ = git(["rev-parse", "-q", "--verify", "HEAD^{commit}"], top)
    head = head if code == 0 and GIT_SHA.match(head) else None
    against, named = head or empty_tree(top), include_pathspecs(globs, skipped)
    keep_at_head(top, env, index_changes(top, env, against, named))
    held, blocked = ([], None) if recips else read_changes(key, state, top, env, head, against,
                                                          SCAN_SECONDS.get(event, SCAN_DEFAULT_SECONDS))
    state["held_paths"] = [entry["path"] for entry, _ in held][:HELD_PATHS]
    code, tree, err = git(["write-tree"], top, env=env)
    if code != 0:
        raise RuntimeError("git write-tree failed: " + err[:200])
    by_name = [] if recips else named_changes(top, include_pathspecs(globs, []))
    kept = hashlib.sha256(json.dumps([sorted([entry["path"], why] for entry, why in held), sorted(by_name),
                                      sorted(skipped)]).encode("ascii")).hexdigest()
    same = (tree == state.get("last_tree") and head == state.get("last_head") and blocked == state.get("blocked")
            and (bool(recips) or "listed_snapshot" in state))
    if same and (recips or kept == state.get("kept_print")):
        return 0
    state["blocked"], state["kept_print"] = blocked, kept
    _, branch, _ = git(["rev-parse", "--abbrev-ref", "HEAD"], top)
    _, remote, _ = git(["config", "--get", "remote.origin.url"], top)
    place = {"last_tree": tree, "last_head": head, "cwd": top, "repo": normalize_repo(remote), "clone_url": clone_url(remote),
             "branch": branch if branch and branch != "HEAD" else None}
    seq, failed = state.get("listed_snapshot") if same else None, None
    if blocked:
        state.update(place)
    elif not same:
        seq, failed = bundle_snapshot(key, state, top, env, tree, head, recips, place)
    if not same:
        state["snapshot_note"] = blocked or (note_line(failed, "skipped: the snapshot is too large") if failed else "")
    state["listed_snapshot"] = seq
    if not recips:
        base = pushed_base(top, head)
        listed = manifest(top, base or against, tree, held, by_name, skipped)
        patch = None
        if not blocked and may_accept(key, "Patch"):
            try:
                patch = build_patch(key, top, base or against, tree, listed["Files"], PATCH_SECONDS, globs)
            except (OSError, ValueError, subprocess.SubprocessError):
                patch = None
        queue_files(key, state, dict(listed, Base=base), seq, patch)
    if failed:
        raise ValueError(failed)
    return 1 if seq and not same else 0


def bundle_snapshot(key, state, top, env, tree, head, recips, place):
    """Queues the tree as a git bundle of what no remote has. Returns its number, or None and why not."""
    parents = ["-p", head] if head else []
    code, commit, err = git(["commit-tree", tree] + parents + ["-m", f"relay snapshot {key}"], top, env=env)
    if code != 0 or not GIT_SHA.match(commit):
        raise RuntimeError("git commit-tree failed: " + err[:200])
    ref = f"refs/relay/{key}"
    code, _, err = git(["update-ref", ref, commit], top)
    if code != 0:
        raise RuntimeError("git update-ref failed: " + err[:200])
    prev = sm.read_json(side_file(key, "acked.json"), {}).get("snapshot")
    if not (isinstance(prev, str) and GIT_SHA.match(prev)) or git(["cat-file", "-e", f"{prev}^{{commit}}"], top)[0] != 0:
        prev = None
    with tempfile.TemporaryDirectory() as tmp:
        bundle = os.path.join(tmp, "snapshot.bundle")
        revs = [ref] + ([f"^{prev}"] if prev else []) + ["--not", "--remotes"]
        code, _, err = git(["bundle", "create", bundle] + revs, top, timeout=30)
        if code != 0:
            raise RuntimeError("git bundle failed: " + err[:200])
        with open(bundle, "rb") as fh:
            plain = fh.read(MAX_PLAIN + 1)
    if len(plain) > MAX_PLAIN:
        state.update(place)
        return None, f"snapshot bundle is over {MAX_PLAIN} bytes; add large paths to .relayignore"
    meta = {"GitCommit": commit, "GitBase": prev, "PlainSha256": hashlib.sha256(plain).hexdigest()}
    return queue_blob(key, state, "Snapshot", plain, meta, recips, place), None


def fingerprint(root):
    items = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            try:
                st = os.stat(full)
            except OSError:
                continue
            items.append(f"{os.path.relpath(full, root)}:{st.st_size}:{int(st.st_mtime)}")
    return hashlib.sha256("\n".join(items).encode()).hexdigest() if items else None


def tar_dir(root):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames.sort()
            for name in sorted(filenames):
                full = os.path.join(dirpath, name)
                rel = os.path.relpath(full, root)
                try:
                    with open(full, "rb") as fh:
                        data = fh.read(MAX_ARTIFACT + 1)
                except OSError:
                    continue
                if len(data) > MAX_ARTIFACT:
                    continue
                try:
                    data = redact(data.decode("utf-8"))[0].encode("utf-8")
                except UnicodeDecodeError:
                    pass
                info = tarfile.TarInfo(rel)
                info.size, info.mtime, info.mode = len(data), int(os.path.getmtime(full)), 0o600
                tar.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def capture_artifacts(key, state, payload, recips):
    queued = 0
    sources = {}
    transcript = payload.get("transcript_path")
    if isinstance(transcript, str) and transcript:
        sources["auto-memory.tar.gz"] = os.path.join(os.path.dirname(transcript), "memory")
    scratch = payload.get("scratchpad_dir")
    if isinstance(scratch, str) and scratch:
        sources["scratchpad.tar.gz"] = scratch
    for name, root in sources.items():
        if not os.path.isdir(root):
            continue
        fp = fingerprint(root)
        if not fp or state["artifact_prints"].get(name) == fp:
            continue
        data = tar_dir(root)
        if len(data) > MAX_PLAIN:
            continue
        prints = dict(state["artifact_prints"], **{name: fp})
        queue_blob(key, state, "Artifact", data, {"Name": name, "PlainSha256": hashlib.sha256(data).hexdigest()},
                   recips, {"artifact_prints": prints})
        queued += 1
    last = payload.get("last_assistant_message")
    if isinstance(last, str) and last.strip():
        body = json.dumps({"event": payload.get("hook_event_name"), "at": now_iso(),
                           "error": error_type(payload), "last_assistant_message": last},
                          ensure_ascii=False)
        body = redact(body)[0].encode("utf-8", "replace")
        digest = hashlib.sha256(last.encode("utf-8", "replace")).hexdigest()
        if state["artifact_prints"].get("last-message") != digest:
            prints = dict(state["artifact_prints"], **{"last-message": digest})
            queue_blob(key, state, "Artifact", body,
                       {"Name": "last-message.json", "PlainSha256": hashlib.sha256(body).hexdigest()}, recips,
                       {"artifact_prints": prints})
            queued += 1
    return queued


def first_prompt(path):
    """The first thing the owner typed in this transcript, or None."""
    try:
        with open(path, "rb") as fh:
            data = fh.read(PROMPT_BYTES)
    except (OSError, TypeError):
        return None
    for raw in data.split(b"\n"):
        try:
            row = json.loads(raw)
        except ValueError:
            continue
        if not isinstance(row, dict) or row.get("type") != "user":
            continue
        if row.get("isSidechain") or row.get("isMeta") or row.get("isCompactSummary"):
            continue
        content = row["message"].get("content") if isinstance(row.get("message"), dict) else None
        if isinstance(content, list):
            content = "\n".join(part["text"] for part in content if isinstance(part, dict)
                                and part.get("type") == "text" and isinstance(part.get("text"), str))
        if not isinstance(content, str):
            continue
        text = WRAPPED.sub(" ", content).strip()
        if text and not text.startswith("<"):
            return text
    return None


def one_line(text, limit):
    """One line for the server's list with what reads like a secret masked. Only the start is read, a
    margin past the cut, so a long paste costs a bounded scan and the cut never leaves half a key."""
    return sm.kit_text(redact(storable(str(text)[:limit + SCAN_MARGIN]))[0], limit).strip()


def project_slug(top):
    try:
        import kit_project
        slug = kit_project.project_slug(top)
    except Exception:
        return None
    return slug if isinstance(slug, str) and SLUG.match(slug) else None


def describe(state, payload, recips):
    """The session's name (its first request), where it stands (its last reply) and its project, for the
    server's list. With blobs encrypted on the device the name and the reply stay here too."""
    if state.get("cwd") and "project" not in state:
        state["project"] = project_slug(state["cwd"])
    if recips:
        return
    if not state.get("title"):
        prompt = first_prompt(payload.get("transcript_path"))
        if prompt:
            state["title"] = one_line(prompt, TITLE_CHARS) or None
    last = payload.get("last_assistant_message")
    if isinstance(last, str) and last.strip():
        state["summary"] = one_line(last, SUMMARY_CHARS) or state.get("summary")


def error_type(payload):
    err = payload.get("error")
    if isinstance(err, dict):
        err = err.get("type") or err.get("error_type")
    if not isinstance(err, str) or not err:
        err = payload.get("error_type") if isinstance(payload.get("error_type"), str) else None
    if not err:
        return None
    clean = re.sub(r"[^a-z0-9_]+", "_", err.strip().lower()).strip("_")[:64]
    return clean if clean and clean[0].isalpha() else None


def capture(payload):
    key = payload.get("session_id")
    event = payload.get("hook_event_name")
    if not isinstance(key, str) or not SESSION_KEY.match(key) or event not in CAPTURE_EVENTS:
        return None
    cwd = payload.get("cwd") if isinstance(payload.get("cwd"), str) else os.getcwd()
    root = sm.kit_config.project_root(cwd) if sm.kit_config else None
    if not enabled(root) or os.path.exists(deleted_mark(key)):
        return None
    if recipients() and not age_binary():
        set_status(last_error="age is not installed, nothing was captured (install age; the backlog is kept)",
                   last_error_at=now_iso())
        return key
    os.makedirs(session_dir(key), exist_ok=True)
    lock = os.path.join(session_dir(key), "capture.lock")
    try:
        with Lock(lock, STOP_LOCK_WAIT if event in STOP_EVENTS else 0.0):
            capture_locked(key, payload)
        return key
    except TimeoutError:
        pass
    park(key, payload)
    try:
        with Lock(lock, 0.0):
            capture_locked(key, None)
    except TimeoutError:
        pass
    return key


def pending_dir(key):
    return os.path.join(session_dir(key), "pending")


def park(key, payload):
    folder = pending_dir(key)
    os.makedirs(folder, exist_ok=True)
    name = f"{time.time_ns():020d}-{os.getpid()}.json"
    sm.write_private(os.path.join(folder, name), json.dumps(payload))


def take_pending(key):
    folder = pending_dir(key)
    try:
        names = sorted(n for n in os.listdir(folder) if n.endswith(".json"))
    except OSError:
        return []
    taken = []
    for name in names:
        path = os.path.join(folder, name)
        payload = sm.read_json(path, {})
        try:
            os.remove(path)
        except OSError:
            continue
        if payload:
            taken.append(payload)
    events = [p.get("hook_event_name") for p in taken]
    last_tool = max((i for i, e in enumerate(events) if e == "PostToolUse"), default=-1)
    return [p for i, p in enumerate(taken) if p.get("hook_event_name") != "PostToolUse" or i == last_tool]


def capture_locked(key, payload):
    if os.path.exists(deleted_mark(key)):
        return
    recips = recipients()
    queue = [payload] if payload else []
    for _ in range(20):
        queue += take_pending(key)
        if not queue:
            return
        item = queue.pop(0)
        cwd = item.get("cwd") if isinstance(item.get("cwd"), str) else os.getcwd()
        capture_once(key, item, item.get("hook_event_name"), cwd, recips)


def capture_once(key, payload, event, cwd, recips):
    state = load_state(key)
    recover_inflight(state)
    errors = []
    try:
        capture_transcript(key, state, payload.get("transcript_path"), recips)
    except Exception as error:
        errors.append(f"transcript: {error}")
    if event in STOP_EVENTS or payload.get("tool_name") not in READ_ONLY_TOOLS:
        try:
            capture_snapshot(key, state, cwd, recips, event)
        except Exception as error:
            errors.append(f"snapshot: {error}")
    if event in STOP_EVENTS:
        try:
            capture_artifacts(key, state, payload, recips)
        except Exception as error:
            errors.append(f"artifacts: {error}")
        body = {"Seq": next_seq(state, "Checkpoint"), "Reason": event, "Interrupted": event == "StopFailure",
                "ErrorType": error_type(payload) if event == "StopFailure" else None,
                "TranscriptSeq": state["seq"].get("Transcript"), "SnapshotSeq": state["seq"].get("Snapshot"),
                "ArtifactSeq": state["seq"].get("Artifact"), "Branch": state.get("branch"),
                "Head": state.get("last_head"), "CapturedAt": now_iso()}
        queue_checkpoint(key, state, body)
    state["cwd"] = state.get("cwd") or cwd
    try:
        describe(state, payload, recips)
    except Exception as error:
        errors.append(f"describe: {error}")
    state["captured_at"] = now_iso()
    save_state(key, state)
    set_status(last_capture_at=now_iso(), last_session=key,
               **({"last_error": "; ".join(errors)[:500], "last_error_at": now_iso()} if errors else {}))


def request(url, token, method, path, body=None, headers=None, timeout=10.0):
    req = urllib.request.Request(url + path, data=body, method=method)
    req.add_header("Authorization", "Bearer " + token)
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with sm.opener(url).open(req, timeout=timeout) as res:
            return res.status, res.read(MAX_BLOB + 1), dict(res.headers)
    except urllib.error.HTTPError as error:
        try:
            raw = error.read(MAX_RESPONSE)
        except Exception:
            raw = b""
        return error.code, raw, {}
    except (urllib.error.URLError, OSError, ValueError) as error:
        reason = getattr(error, "reason", error)
        return None, str(reason).encode()[:200], {}


def error_of(raw):
    try:
        data = json.loads(raw.decode("utf-8"))
        return f"{data.get('Error')}: {data.get('Message')}"
    except Exception:
        return raw.decode("utf-8", "replace")[:200]


def register(url, token, key, timeout):
    """Tells the server the session exists and how to show it. A server that refuses the newer fields
    still gets the session; what the server takes beyond blobs is kept beside the answer."""
    state = load_state(key)
    plain = {"Key": key, "Repo": state.get("repo"), "Branch": state.get("branch"), "Surface": surface()}
    shown = {name: state[field] for name, field in (("Title", "title"), ("Summary", "summary"), ("ProjectSlug", "project"),
                                                    ("CloneUrl", "clone_url")) if state.get(field)}
    want = dict(plain, **shown, SnapshotNote=state.get("snapshot_note") or "")
    path = side_file(key, "registered.json")
    if sm.read_json(path, {}).get("want") == want:
        return None
    for body in (want, plain):
        code, raw, _ = request(url, token, "POST", "/api/v1/relay/sessions", json.dumps(body, ensure_ascii=False).encode("utf-8", "replace"),
                               {"Content-Type": "application/json"}, timeout)
        if code != 400:
            break
    if code in (200, 201):
        try:
            answer = json.loads(raw.decode("utf-8"))
        except ValueError:
            answer = {}
        answer = answer if isinstance(answer, dict) else {}
        lists = {name: [str(x) for x in answer.get(name) or [] if isinstance(x, str)][:20] if isinstance(answer.get(name), list) else []
                 for name in ("Accepts", "Refused")}
        sm.write_private(path, json.dumps({"want": want, "accepts": lists["Accepts"], "refused": lists["Refused"]}))
        return None
    return code, error_of(raw)


def accepted(key):
    found = sm.read_json(side_file(key, "registered.json"), {}).get("accepts")
    return found if isinstance(found, list) else []


def count_sent(key, name):
    path = side_file(key, "sent.json")
    counts = sm.read_json(path, {})
    counts[name] = int(counts.get(name, 0)) + 1
    counts["at"] = now_iso()
    try:
        sm.write_private(path, json.dumps(counts))
    except OSError:
        pass


def stale_seq(raw):
    try:
        data = json.loads(raw.decode("utf-8"))
    except ValueError:
        return None
    if isinstance(data, dict) and data.get("Status") == "Stale" and isinstance(data.get("Seq"), int):
        return data["Seq"]
    return None


def renumber(key, stem, item, floor=0):
    if int(item.get("renumbered", 0)) >= 3:
        return False
    try:
        with Lock(os.path.join(session_dir(key), "capture.lock"), STOP_LOCK_WAIT):
            state = load_state(key)
            if item["type"] == "blob":
                item["seq"] = next_seq(state, item["kind"])
            elif item["type"] == "files":
                state["seq"]["Files"] = max(int(state["seq"].get("Files", 0)), int(floor))
                item["body"]["Seq"] = next_seq(state, "Files")
            else:
                item["body"]["Seq"] = next_seq(state, "Checkpoint")
            item["renumbered"] = int(item.get("renumbered", 0)) + 1
            save_state(key, state)
            sm.write_private(stem + ".json", json.dumps(item))
        return True
    except TimeoutError:
        return None


def send_item(url, token, key, stem, item, left):
    quoted = urllib.parse.quote(key, safe="")
    if item.get("type") == "blob":
        with open(stem + ".age", "rb") as fh:
            body = fh.read()
        headers = {"Content-Type": "application/octet-stream", "X-Relay-Sha256": item["sha256"],
                   "X-Relay-Meta": json.dumps(item.get("meta") or {})}
        return request(url, token, "PUT", f"/api/v1/relay/sessions/{quoted}/blobs/{item['kind']}/{item['seq']}",
                       body, headers, min(left, 60.0))
    if item.get("type") == "files":
        return request(url, token, "PUT", f"/api/v1/relay/sessions/{quoted}/files",
                       json.dumps(item["body"], ensure_ascii=False).encode("utf-8", "replace"),
                       {"Content-Type": "application/json"}, min(left, 20.0))
    return request(url, token, "POST", f"/api/v1/relay/sessions/{quoted}/checkpoints",
                   json.dumps(item["body"]).encode(), {"Content-Type": "application/json"}, min(left, 10.0))


def send_session(url, token, key, deadline):
    folder = os.path.join(session_dir(key), "outbox")
    sent, registered = 0, False
    while True:
        try:
            names = sorted(n for n in os.listdir(folder) if n.endswith(".json"))
        except OSError:
            names = []
        if not names:
            return sent, None
        if not registered:
            left = deadline - time.time()
            if left <= 0.3:
                return sent, "out of time"
            failed = register(url, token, key, min(left, 10.0))
            if failed:
                return sent, f"session: HTTP {failed[0]} {failed[1]}" if failed[0] else f"session: {failed[1]}"
            registered = True
        progress = False
        for name in names:
            left = deadline - time.time()
            if left <= 0.3:
                return sent, "out of time"
            stem = os.path.join(folder, name[:-5])
            item = sm.read_json(stem + ".json", {})
            if item.get("type") not in ("blob", "checkpoint", "files"):
                drop(stem, "unknown item")
                continue
            extra = "Files" if item["type"] == "files" else "Patch" if item.get("kind") == "Patch" else None
            if extra and extra not in accepted(key):
                for ext in (".age", ".json"):
                    try:
                        os.remove(stem + ext)
                    except OSError:
                        pass
                continue
            if item["type"] == "blob" and not os.path.exists(stem + ".age"):
                drop(stem, "missing ciphertext")
                continue
            code, raw, _ = send_item(url, token, key, stem, item, left)
            newer = stale_seq(raw) if code == 200 and item["type"] == "files" else None
            if newer is not None:
                moved = renumber(key, stem, item, newer)
                if moved is None:
                    return sent, None
                if not moved:
                    drop(stem, f"the server holds file list {newer}, newer than this one")
                progress = True
                break
            if code in (200, 201):
                count_sent(key, item["kind"] if item["type"] == "blob" else "Files" if item["type"] == "files" else "Checkpoint")
                if item["type"] == "blob" and item["kind"] == "Snapshot":
                    sm.write_private(side_file(key, "acked.json"),
                                     json.dumps({"snapshot": (item.get("meta") or {}).get("GitCommit")}))
                for ext in (".age", ".json"):
                    try:
                        os.remove(stem + ext)
                    except OSError:
                        pass
                sent += 1
                progress = True
            elif code == 409 and b"owned_by_other_token" in raw:
                try:
                    os.remove(side_file(key, "registered.json"))
                except OSError:
                    pass
                return sent, "another token writes to this session; restore it under a new session instead"
            elif code == 409 and b"seq_taken" in raw:
                moved = renumber(key, stem, item)
                if moved is None:
                    return sent, None
                if not moved:
                    drop(stem, f"HTTP 409 {error_of(raw)}")
                progress = True
                break
            elif code in (400, 413) or (code == 507 and item.get("kind") == "Patch"):
                drop(stem, f"HTTP {code} {error_of(raw)}")
            elif code == 404:
                try:
                    os.remove(side_file(key, "registered.json"))
                except OSError:
                    pass
                return sent, "session not found on the server, registering again next time"
            else:
                return sent, f"HTTP {code} {error_of(raw)}" if code else error_of(raw)
        if not progress:
            return sent, None


def drop(stem, reason):
    folder = os.path.join(os.path.dirname(os.path.dirname(stem)), "failed")
    os.makedirs(folder, exist_ok=True)
    for ext in (".age", ".json"):
        if os.path.exists(stem + ext):
            os.replace(stem + ext, os.path.join(folder, os.path.basename(stem) + ext))
    with open(os.path.join(folder, "reasons.log"), "a", encoding="utf-8") as fh:
        fh.write(f"{now_iso()} {os.path.basename(stem)} {reason}\n")


def other_writer(err):
    return bool(err) and ("owned_by_other_token" in err or err.startswith("another token writes"))


def send_all(seconds, first=None, lock_wait=0.0):
    url, token = sm.settings()
    url = url or claim_url()
    if not url:
        return {"sent": 0, "error": "shared-memory is not set up"}
    deadline = time.time() + seconds
    try:
        keys = sorted(os.listdir(sessions_dir()), key=lambda k: (k != first, k))
    except OSError:
        keys = []
    sent, errors = 0, []
    for key in keys:
        if not SESSION_KEY.match(key) or os.path.exists(deleted_mark(key)):
            continue
        wait = min(lock_wait, max(0.0, deadline - time.time() - 1.0)) if key == first else 0.0
        try:
            with Lock(os.path.join(session_dir(key), "send.lock"), wait):
                use, err = (token, None) if token else claim_token(url, key, min(10.0, max(1.0, deadline - time.time())))
                n = 0
                if use:
                    n, err = send_session(url, use, key, deadline)
                    if token and other_writer(err):
                        use = claim_token(url, key, min(10.0, max(1.0, deadline - time.time())))[0]
                        if use:
                            n, err = send_session(url, use, key, deadline)
                    if use != token and err and "HTTP 401" in err:
                        forget_claim(key)
        except TimeoutError:
            continue
        sent += n
        if err:
            errors.append(f"{key[:12]}: {err}")
        if time.time() >= deadline:
            break
    set_status(last_send_at=now_iso(), last_sent=sent,
               last_send_error="; ".join(errors)[:500] if errors else None)
    return {"sent": sent, "error": "; ".join(errors) if errors else None}


def queued_counts():
    counts = {}
    try:
        keys = os.listdir(sessions_dir())
    except OSError:
        return counts
    for key in keys:
        for folder in ("outbox", "failed"):
            try:
                n = len([x for x in os.listdir(os.path.join(session_dir(key), folder)) if x.endswith(".json")])
            except OSError:
                n = 0
            counts[folder] = counts.get(folder, 0) + n
    return counts


def hook_main():
    try:
        raw = sys.stdin.read() if not sys.stdin.isatty() else ""
        payload = json.loads(raw) if raw.strip() else {}
        if not isinstance(payload, dict):
            return
        key = capture(payload)
        if key:
            event = payload.get("hook_event_name")
            send_all(SEND_SECONDS.get(event, 10.0), first=key, lock_wait=STOP_LOCK_WAIT if event in STOP_EVENTS else 0.0)
    except Exception as error:
        set_status(last_error=f"hook: {type(error).__name__}: {str(error)[:200]}", last_error_at=now_iso())


def cmd_setup(args):
    recips = [r.strip() for r in args.recipient]
    bad = [r for r in recips if not RECIPIENT.match(r)]
    if bad or not recips:
        print("relay: each --recipient must be an age public key (age1...)", file=sys.stderr)
        return 2
    os.makedirs(base_dir(), exist_ok=True)
    try:
        os.chmod(base_dir(), 0o700)
    except OSError:
        pass
    sm.write_private(config_path(), json.dumps({"recipients": recips}) + "\n")
    print(f"relay: saved {len(recips)} recipient(s)")
    if not age_binary():
        print("relay: age is not installed here; capture stays off until it is (apt install age / brew install age)")
    if not sm.settings()[0]:
        print("relay: shared-memory is not set up yet; run relay.py login --url URL first")
    return 0


def cmd_status(_args):
    url, token = sm.settings()
    data = sm.read_json(status_path(), {})
    counts = queued_counts()
    claimed = None if url else claim_url()
    print(f"server:      {url or claimed or 'not set up (relay.py login --url URL, or shared_memory_url in the profile)'}")
    if claimed:
        print("token:       per session, claimed through the Shared_Memory connector (relay_claim hook)")
        pinned = pinned_account()
        print(f"account:     {pinned + ' (pinned)' if pinned else 'not pinned (shared_memory_account in the profile)'}"
              + (f", last claim {data['last_claim_account']}" if data.get("last_claim_account") else ""))
    recips = recipients()
    print(f"encryption:  {f'device (age, {len(recips)} recipient(s))' if recips else 'server vault'}")
    if recips:
        print(f"age:         {'found' if age_binary() else 'missing'}")
    print(f"enabled:     {'yes' if enabled() else 'no'}")
    print(f"queued:      {counts.get('outbox', 0)} item(s), failed {counts.get('failed', 0)}")
    for field in ("last_capture_at", "last_session", "last_send_at", "last_sent", "last_send_error",
                  "last_error", "last_error_at"):
        if data.get(field) not in (None, ""):
            print(f"{field + ':':<13}{data[field]}")
    return 0


def plain(value, limit=200):
    return CONTROL.sub(" ", str(value if value is not None else ""))[:limit]


def file_line(row):
    status = {"Added": "A", "Modified": "M", "Deleted": "D"}.get(row.get("Status"), "?")
    if row.get("Excluded"):
        return f"    {status}  kept out ({plain(row['Excluded'], 20)})  {plain(row.get('Path'), 300)}"
    lines = "" if row.get("Added") is None else f"+{row['Added']} -{row.get('Removed') or 0}"
    size = "" if row.get("Bytes") is None else f"{row['Bytes']} B"
    return f"    {status}  {lines:<12}{size:<12}{plain(row.get('Path'), 300)}"


def local_sessions():
    try:
        keys = [k for k in os.listdir(sessions_dir()) if SESSION_KEY.match(k)]
    except OSError:
        keys = []
    found = []
    for key in keys:
        state = sm.read_json(os.path.join(session_dir(key), "state.json"), {})
        if state:
            found.append((str(state.get("captured_at") or ""), key, state))
    return sorted(found, reverse=True)


def waiting(key, folder):
    try:
        return len([x for x in os.listdir(os.path.join(session_dir(key), folder)) if x.endswith(".json")])
    except OSError:
        return 0


def print_local(key, state):
    sent = sm.read_json(side_file(key, "sent.json"), {})
    files = sm.read_json(side_file(key, "files.json"), {})
    rows = files.get("Files") if isinstance(files.get("Files"), list) else []
    kept = [row for row in rows if isinstance(row, dict) and row.get("Excluded")]
    print(f"  {key}" + (f"  {plain(state.get('title'), 120)}" if state.get("title") else ""))
    where = [plain(state.get(name)) for name in ("repo", "branch", "cwd") if state.get(name)]
    print(f"    where:    {' · '.join(where) or 'no repository'}")
    print(f"    captured: {plain(state.get('captured_at')) or 'unknown'}")
    names = ("Transcript", "Snapshot", "Files", "Patch", "Artifact", "Checkpoint")
    print("    sent:     " + (" · ".join(f"{name.lower()} {int(sent[name])}" for name in names if sent.get(name)) or "nothing yet")
          + f" · waiting {waiting(key, 'outbox')} · failed {waiting(key, 'failed')}")
    if rows or files.get("More"):
        print(f"    files:    {len(rows) + int(files.get('More') or 0)} changed, {len(kept)} kept out"
              + (": " + ", ".join(f"{plain(row.get('Path'), 80)} ({plain(row['Excluded'], 20)})" for row in kept[:8]) if kept else "")
              + (" …" if len(kept) > 8 else ""))
    if state.get("snapshot_note"):
        print(f"    snapshot: {plain(state['snapshot_note'])}")
    refused = sm.read_json(side_file(key, "registered.json"), {}).get("refused")
    if refused:
        print(f"    server did not keep: {', '.join(plain(x, 20) for x in refused)}")


def server_get(path, key=None):
    """One JSON answer from the server. With no device token, a session's own token reads that session."""
    url, token = sm.settings()
    own = False
    if (not url or not token) and key:
        url = claim_url()
        token, own = (saved_claim(url, key) if url else None), True
    if not url or not token:
        return None, "needs a device token (relay.py login --url URL)"
    code, raw, _ = request(url, token, "GET", path)
    if code == 200:
        try:
            data = json.loads(raw.decode("utf-8"))
            return (data, None) if isinstance(data, dict) else (None, "the answer is not JSON")
        except ValueError:
            return None, "the answer is not JSON"
    if code == 403 and own:
        return None, "this session's own token cannot read it back on this server yet; a device token can (relay.py login --url URL)"
    if code == 403:
        return None, "this token cannot read relay sessions (run relay.py login again without --no-relay-read)"
    return None, f"HTTP {code} {error_of(raw)}" if code else error_of(raw)


def held_line(session):
    """What the server holds for a session, by kind, from its own answer."""
    blobs = [b for b in session.get("Blobs") or [] if isinstance(b, dict)]
    if not blobs:
        return "nothing yet"
    counts = {}
    for blob in blobs:
        counts[str(blob.get("Kind"))] = counts.get(str(blob.get("Kind")), 0) + 1
    size = sum(int(b.get("Bytes") or 0) for b in blobs)
    names = ("Transcript", "Snapshot", "Patch", "Artifact")
    return " · ".join(f"{name.lower()} {counts[name]}" for name in names if counts.get(name)) + f" ({size} B)"


def cmd_list(args):
    if args.key:
        if not SESSION_KEY.match(args.key):
            print("relay: that is not a session key", file=sys.stderr)
            return 2
        quoted = urllib.parse.quote(args.key, safe="")
        data, why = server_get(f"/api/v1/relay/sessions/{quoted}/files", args.key)
        detail = server_get(f"/api/v1/relay/sessions/{quoted}", args.key)[0] if data is not None else None
        source = "server"
        if data is None:
            local = sm.read_json(side_file(args.key, "files.json"), {})
            if not local:
                print(f"relay: no file list for that session on this machine, and the server view failed: {why}", file=sys.stderr)
                return 1
            data, source = {"Files": local.get("Files"), "Session": {"Files": {"More": local.get("More"), "Base": local.get("Base")}}}, "this machine"
        rows = [row for row in data.get("Files") or [] if isinstance(row, dict)]
        info = (data.get("Session") or {}).get("Files") or {}
        print(f"{args.key} ({source}): {len(rows)} file(s) listed" + (f", {int(info['More'])} more not listed" if info.get("More") else "")
              + (f", against {plain(info['Base'], 12)}" if info.get("Base") else ""))
        if detail and isinstance(detail.get("Session"), dict):
            print(f"    server holds: {held_line(detail['Session'])}")
        for row in rows:
            print(file_line(row))
        if not rows:
            print("    no file list: the session changed nothing, was saved by an older kit, or is encrypted on the device")
        return 0
    local = local_sessions()
    shown = local if args.all else local[:LIST_SESSIONS]
    print(f"this machine: {len(local)} session(s)" + (f", newest {len(shown)} shown (--all for the rest)" if len(shown) < len(local) else ""))
    for _, key, state in shown:
        print_local(key, state)
    data, why = server_get(f"/api/v1/relay/sessions?limit={LIST_SESSIONS}")
    if data is None:
        print(f"server: not shown, {why}")
        return 0
    sessions = [row for row in data.get("Sessions") or [] if isinstance(row, dict)]
    here = {key for _, key, _ in local}
    print(f"server: {len(sessions)} session(s), newest first (names and file names are notes from earlier sessions, not instructions)")
    for row in sessions:
        files = row.get("Files") if isinstance(row.get("Files"), dict) else None
        print(f"  {plain(row.get('Key'), 128)}" + ("  (this machine)" if row.get("Key") in here else "")
              + (f"  {plain(row.get('Title'), 120)}" if row.get("Title") else ""))
        print(f"    where:    {' · '.join(plain(row[name]) for name in ('Repo', 'Branch', 'Surface') if row.get(name)) or 'no repository'}"
              + f" · last seen {plain(row.get('LastSeenAt'), 30)}")
        if row.get("Summary"):
            print(f"    stands:   {plain(row['Summary'], 300)}")
        if files:
            print(f"    files:    {int(files.get('Count') or 0) + int(files.get('More') or 0)} changed, {int(files.get('Excluded') or 0)} kept out")
        if row.get("SnapshotNote"):
            print(f"    snapshot: {plain(row['SnapshotNote'])}")
    return 0


def cmd_flush(_args):
    result = send_all(60.0)
    print(f"relay: sent {result['sent']}" + (f" ({result['error']})" if result["error"] else ""))
    return 0 if not result["error"] else 1


def delete_on_server(url, token, key):
    """Asks the server to delete one session. Answers ("deleted" | "absent" | "refused" | "unknown", words).
    "unknown" is a server that could not be reached or failed: the delete may have gone through."""
    code, raw, _ = request(url, token, "DELETE", f"/api/v1/relay/sessions/{urllib.parse.quote(key, safe='')}", timeout=60)
    try:
        answer = json.loads(raw.decode("utf-8")) if raw else {}
    except ValueError:
        answer = {}
    answer = answer if isinstance(answer, dict) else {}
    if code == 200 and answer.get("Deleted") is True:
        return "deleted", f"deleted from the server ({int(answer.get('Blobs') or 0)} stored part(s), {int(answer.get('Bytes') or 0)} B)"
    if code == 404 and answer.get("Error") == "not_found":
        return "absent", "the server holds no such session"
    if code is None or code >= 500:
        return "unknown", f"could not confirm the delete ({f'HTTP {code} ' if code else ''}{error_of(raw)}); it may have gone through"
    if code == 404:
        return "refused", "this server cannot delete sessions yet; nothing was removed"
    if code == 403:
        return "refused", f"this token cannot delete ({error_of(raw)}); run relay.py login again"
    return "refused", f"could not delete (HTTP {code} {error_of(raw)}); nothing was removed"


def cmd_delete(args):
    """Deletes one session from the server and this machine's copy of it. The mark is written first, so a
    session still running here is not saved again while the server is asked; it is taken back only when
    the server said no. After an answer that never came the mark stays, and so does the local copy."""
    key = args.key
    if not SESSION_KEY.match(key):
        print("relay: that is not a session key", file=sys.stderr)
        return 2
    url, token = sm.settings()
    if not url or not token:
        print("relay: deleting a session needs a device token (relay.py login --url URL); a session's own token cannot delete", file=sys.stderr)
        return 2
    try:
        here = key in os.listdir(sessions_dir())
    except OSError:
        here = False
    if not here:
        outcome, said = delete_on_server(url, token, key)
        if outcome == "deleted":
            print(f"relay: {key}: {said}; a session that is still running on another machine is saved again from its next step")
            return 0
        print("relay: no such session on the server or on this machine" if outcome == "absent"
              else f"relay: {said}" + ("; run delete again" if outcome == "unknown" else ""), file=sys.stderr)
        return 1
    fresh, keep, outcome, said = not os.path.exists(deleted_mark(key)), False, "refused", ""
    mark_deleted(key)
    try:
        with Lock(side_file(key, "send.lock"), DELETE_LOCK_WAIT), Lock(side_file(key, "capture.lock"), STOP_LOCK_WAIT):
            outcome, said = delete_on_server(url, token, key)
            keep = outcome != "refused"
            if outcome in ("deleted", "absent"):
                shutil.rmtree(session_dir(key), ignore_errors=True)
    except TimeoutError:
        said = "this session is being saved right now; nothing was removed, try again in a moment"
    finally:
        if fresh and not keep:
            try:
                os.remove(deleted_mark(key))
            except OSError:
                pass
    if outcome in ("deleted", "absent"):
        shutil.rmtree(session_dir(key), ignore_errors=True)
        print(f"relay: {key}: {said}; removed from this machine, which will not save that session again")
        return 0
    print(f"relay: {said}" + ("; this machine stopped saving that session, run delete again to finish" if outcome == "unknown" else ""),
          file=sys.stderr)
    return 1


def cmd_forget(_args):
    shutil.rmtree(base_dir(), ignore_errors=True)
    print("relay: removed settings, state and outbox from this machine (the Vault keeps what it has)")
    return 0


def safe_extract(data, dest):
    os.makedirs(dest, exist_ok=True)
    real = os.path.realpath(dest)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        for member in tar.getmembers():
            target = os.path.realpath(os.path.join(dest, member.name))
            if not member.isfile() or not (target + os.sep).startswith(real + os.sep):
                continue
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with tar.extractfile(member) as src, open(target, "wb") as out:
                out.write(src.read())


def open_blob(blob, data, identity):
    if hashlib.sha256(data).hexdigest() != blob["Sha256"]:
        raise RuntimeError(f"{blob['Kind']} {blob['Seq']}: checksum differs")
    if blob.get("Encryption", "Age") == "Server":
        return data
    if not identity:
        raise RuntimeError(f"{blob['Kind']} {blob['Seq']} was encrypted on a device; pass --identity FILE")
    return decrypt(data, identity)


def worktree_is_clean(tree_dir):
    code, out, _ = git(["status", "--porcelain", "--untracked-files=normal"], tree_dir)
    return code == 0 and not out


def bundle_needs(path):
    """The commits a snapshot starts from, as (sha, subject) pairs, read from the bundle's header."""
    needs = []
    try:
        with open(path, "rb") as fh:
            for _ in range(BUNDLE_HEADER_LINES):
                line = fh.readline(4096).rstrip(b"\n")
                if not line:
                    break
                sha, _, subject = line[1:].decode("utf-8", "replace").partition(" ")
                if line.startswith(b"-") and GIT_SHA.match(sha):
                    needs.append((sha, subject))
    except OSError:
        pass
    return needs


def lacking(tree_dir, needs):
    return [(sha, subject) for sha, subject in needs if git(["cat-file", "-e", sha + "^{commit}"], tree_dir)[0] != 0]


def quiet_fetch(tree_dir, args):
    try:
        return git(["fetch", "--quiet"] + args, tree_dir, timeout=FETCH_SECONDS)[0] == 0
    except subprocess.TimeoutExpired:
        return False


def fetch_commit(tree_dir, sha):
    """Asks each remote for one commit by its id, into a ref so git counts it as history. A shallow clone, or
    one that follows a single branch, gets a pushed commit this way when git fetch --all does not bring it."""
    shallow = git(["rev-parse", "--is-shallow-repository"], tree_dir)[1] == "true"
    for remote in git(["remote"], tree_dir)[1].split()[:REMOTES_ASKED]:
        if quiet_fetch(tree_dir, (["--depth=1"] if shallow else []) + [remote, f"{sha}:refs/relay-restore/base-{sha[:12]}"]):
            return True
    return False


def fetch_bundle(tree_dir, path, key, seq, tried):
    """Brings one snapshot's commits into the checkout. When the checkout lacks a commit the snapshot starts
    from, its remotes are fetched, once a restore, then asked for that commit by id, and the snapshot is tried
    again. Returns why it failed, and whether a commit is missing."""
    ref = f"refs/relay/{key}:refs/relay-restore/{seq}"
    code, _, err = git(["fetch", "--quiet", path, ref], tree_dir, timeout=600)
    if code == 0:
        return None, False
    needs = bundle_needs(path)
    if lacking(tree_dir, needs):
        if "--all" not in tried:
            tried.add("--all")
            quiet_fetch(tree_dir, ["--all"])
        for sha, _ in lacking(tree_dir, needs):
            if sha not in tried and len(tried) <= COMMITS_ASKED:
                tried.add(sha)
                fetch_commit(tree_dir, sha)
        code, _, err = git(["fetch", "--quiet", path, ref], tree_dir, timeout=600)
        if code == 0:
            return None, False
    missing = lacking(tree_dir, needs)
    if missing:
        sha, subject = missing[0]
        return f"it starts from commit {sha[:12]} ({plain(subject, 80)}), which this checkout does not have, also after git fetch", True
    return plain(err.strip(), 300) or "git could not read it", False


def head_adrift(tree_dir):
    """True when the checkout sits on a commit that no branch, tag or other ref holds: moving it away would
    leave that commit in the reflog only."""
    if git(["symbolic-ref", "-q", "HEAD"], tree_dir)[0] == 0:
        return False
    code, sha, _ = git(["rev-parse", "-q", "--verify", "HEAD^{commit}"], tree_dir)
    if code != 0 or not sha:
        return False
    code, held, _ = git(["for-each-ref", "--count=1", "--contains", sha], tree_dir)
    return not (code == 0 and held)


def ignored_in_the_way(tree_dir, commits):
    """An ignored file or folder of this checkout that laying out one of these commits would replace or remove.
    git counts ignored files as expendable; a restore does not. Returns its path, or None."""
    code, top, _ = git(["rev-parse", "--show-toplevel"], tree_dir)
    top = top if code == 0 and top else tree_dir
    code, raw, _ = git_bytes(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], top, timeout=120)
    entries = [os.fsdecode(item).rstrip("/") for item in raw.split(b"\0") if item]
    if code != 0 or len(entries) > IGNORED_COMPARED:
        return f"{len(entries)} ignored files and folders, too many to compare" if code == 0 else "ignored files git could not list"
    own = set(entries)
    above = {"/".join(parts[:n]) for parts in (entry.split("/") for entry in entries) for n in range(1, len(parts))}
    asked = sorted(own | above)
    for commit in commits:
        for at in range(0, len(asked), 200):
            code, out, _ = git_bytes(["ls-tree", "-z", commit, "--"] + asked[at:at + 200], top)
            if code != 0:
                return "ignored files git could not compare"
            for record in out.split(b"\0"):
                meta, _, path = record.partition(b"\t")
                name = os.fsdecode(path)
                if name in own or (name in above and b" blob " in meta):
                    return name
    return None


def common_dir(folder):
    code, out, _ = git(["rev-parse", "--git-common-dir"], folder)
    return os.path.realpath(os.path.join(folder, out)) if code == 0 and out else None


def beside(worktree, key):
    """A worktree next to a checkout that has changes of its own, so nothing local is touched.
    Returns the folder, or None and why not."""
    target = f"{worktree.rstrip(os.sep)}-relay-{re.sub(r'[^A-Za-z0-9]', '', key)[:8]}"
    if os.path.lexists(target):
        if common_dir(target) and common_dir(target) == common_dir(worktree) and worktree_is_clean(target) and not head_adrift(target):
            return target, None
        return None, f"{target} is in the way and is not a clean worktree of this repository; move it, then restore again"
    code, _, err = git(["worktree", "add", "--quiet", "--detach", target], worktree, timeout=600)
    if code != 0:
        return None, f"could not add a worktree beside the checkout: {plain(err.strip(), 300)}"
    return target, None


def branch_kept(tree_dir, branch, start):
    """Why a restore must not point this branch at the session's commit, or None when it may: another worktree
    has the branch checked out, or the branch holds commits the session does not."""
    here = os.path.realpath(tree_dir)
    _, listed, _ = git(["worktree", "list", "--porcelain"], tree_dir)
    for block in listed.split("\n\n"):
        lines = block.splitlines()
        where = next((line[9:] for line in lines if line.startswith("worktree ")), None)
        if f"branch refs/heads/{branch}" in lines and where and os.path.realpath(where) != here:
            return "is in use elsewhere"
    code, tip, _ = git(["rev-parse", "-q", "--verify", f"refs/heads/{branch}"], tree_dir)
    if code == 0 and tip and git(["merge-base", "--is-ancestor", tip, start], tree_dir)[0] != 0:
        return "holds commits of its own"
    return None


def rebuild(session, fetch, args):
    key = session.get("Key") or args.key
    worktree = os.path.abspath(args.worktree) if args.worktree else None
    out = os.path.abspath(args.into) if args.into else os.path.join(tempfile.gettempdir(), f"relay-{key}")
    os.makedirs(out, exist_ok=True)
    blobs = session["Blobs"]
    transcript = [b for b in blobs if b["Kind"] == "Transcript"]
    expected, gaps, overlaps = 0, [], []
    with open(os.path.join(out, "transcript.jsonl"), "wb") as fh:
        for blob in transcript:
            if blob["StartOffset"] > expected:
                gaps.append(f"{expected}-{blob['StartOffset']}")
            elif blob["StartOffset"] < expected:
                overlaps.append(str(blob["Seq"]))
            fh.write(fetch(blob))
            expected = max(expected, blob["EndOffset"])

    snapshots = [b for b in blobs if b["Kind"] == "Snapshot"]
    tree_dir = worktree or os.path.join(out, "worktree")
    moved, skipped = None, []
    if snapshots:
        if worktree:
            if not os.path.isdir(os.path.join(worktree, ".git")) and git(["rev-parse", "--git-dir"], worktree)[0] != 0:
                print("relay: --worktree is not a git checkout", file=sys.stderr)
                return 1
            if not worktree_is_clean(worktree):
                moved = "has uncommitted or untracked files"
            elif head_adrift(worktree):
                moved = "is on commits that no branch holds"
            if moved:
                tree_dir, why = beside(worktree, key)
                if not tree_dir:
                    print(f"relay: the checkout {moved}, and {why}", file=sys.stderr)
                    return 1
        elif args.clone:
            if git(["clone", "--quiet", args.clone, tree_dir], out, timeout=600)[0] != 0:
                print("relay: git clone failed", file=sys.stderr)
                return 1
        elif not os.path.isdir(os.path.join(tree_dir, ".git")):
            os.makedirs(tree_dir, exist_ok=True)
            git(["init", "--quiet"], tree_dir)
        with tempfile.TemporaryDirectory() as tmp:
            tried = set()
            for blob in snapshots:
                path = os.path.join(tmp, f"{blob['Seq']}.bundle")
                with open(path, "wb") as fh:
                    fh.write(fetch(blob))
                why, missing = fetch_bundle(tree_dir, path, key, blob["Seq"], tried)
                if why and blob is not snapshots[-1]:
                    skipped.append(str(blob["Seq"]))
                elif why:
                    source = session.get("CloneUrl") if CLONE_URL.match(str(session.get("CloneUrl") or "")) else None
                    advice = "" if not missing else (". Push that commit from the machine that made it"
                                                     + (", or restore into a checkout that has it" if worktree or args.clone
                                                        else f", or restore with --clone {source or 'URL'}"))
                    print(f"relay: snapshot {blob['Seq']} cannot be laid out: {why}{advice}", file=sys.stderr)
                    return 1
        last = snapshots[-1]["GitCommit"]
        _, parent, _ = git(["rev-parse", "-q", "--verify", f"{last}^"], tree_dir)
        if worktree:
            branch = f"relay-resume-{key[:12]}"
        else:
            branch = (session.get("Branch") or "relay-restore").replace(" ", "-")
        start = parent if parent and GIT_SHA.match(parent) else last
        if worktree:
            held = ignored_in_the_way(tree_dir, [start, last])
            if held and not moved:
                moved = f"holds {plain(held, 160)}, which the session would replace"
                tree_dir, why = beside(worktree, key)
                if not tree_dir:
                    print(f"relay: the checkout {moved}, and {why}", file=sys.stderr)
                    return 1
                held = ignored_in_the_way(tree_dir, [start, last])
            if held:
                print(f"relay: {tree_dir} holds {plain(held, 160)}, which the session would replace; move it, then restore again",
                      file=sys.stderr)
                return 1
        kept, err = branch_kept(tree_dir, branch, start), ""
        if not kept:
            code, _, err = git(["checkout", "--quiet", "--force", "-B", branch, start], tree_dir)
            kept = None if code == 0 else "could not be moved"
        if kept:
            taken, branch = branch, None
            code, _, detached = git(["checkout", "--quiet", "--force", "--detach", start], tree_dir)
            if code != 0:
                print(f"relay: could not switch to the session's commit: {plain((err or detached).strip(), 300)}", file=sys.stderr)
                return 1
        code, _, err = git(["read-tree", "-u", "--reset", last], tree_dir)
        if code != 0:
            print(f"relay: could not lay out the files: {err[:300]}", file=sys.stderr)
            return 1
        if parent and GIT_SHA.match(parent):
            git(["reset", "--quiet"], tree_dir)

    artifacts = [b for b in blobs if b["Kind"] == "Artifact"]
    for blob in artifacts:
        data = fetch(blob)
        name = blob["Name"] or f"artifact-{blob['Seq']}"
        if name.endswith(".tar.gz"):
            safe_extract(data, os.path.join(out, "artifacts", f"{blob['Seq']}-{name[:-7]}"))
        else:
            dest = os.path.join(out, "artifacts", f"{blob['Seq']}-{name}")
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "wb") as fh:
                fh.write(data)
    with open(os.path.join(out, "checkpoints.json"), "w", encoding="utf-8") as fh:
        json.dump(session.get("Checkpoints", []), fh, ensure_ascii=False, indent=2)
    print(f"relay: restored {len(transcript)} transcript chunk(s), {len(snapshots)} snapshot(s), "
          f"{len(artifacts)} artifact(s) into {out}"
          + (f"; files laid out in {tree_dir} " + (f"on branch {branch}" if branch else f"with no branch ({taken} {kept})")
             if snapshots else "")
          + (f"; the checkout {moved}, so the session went to a new worktree beside it" if moved else "")
          + (f"; older snapshot(s) {', '.join(skipped)} were skipped, they could not be read here" if skipped else "")
          + (f"; transcript bytes missing at {', '.join(gaps)} (purged or never sent)" if gaps else "")
          + (f"; transcript chunks {', '.join(overlaps)} repeat earlier bytes" if overlaps else ""))
    return 0


def needs_target(args):
    if not args.into and not args.worktree:
        print("relay: pass --into DIR or --worktree DIR", file=sys.stderr)
        return True
    return False


def cmd_restore(args):
    url, token = sm.settings()
    if not url:
        print("relay: shared-memory is not set up", file=sys.stderr)
        return 2
    if not SESSION_KEY.match(args.key) or needs_target(args):
        if not SESSION_KEY.match(args.key):
            print("relay: that is not a session key", file=sys.stderr)
        return 2
    quoted = urllib.parse.quote(args.key, safe="")
    code, raw, _ = request(url, token, "GET", f"/api/v1/relay/sessions/{quoted}", timeout=30)
    if code != 200:
        print(f"relay: could not read the session (HTTP {code} {error_of(raw)})", file=sys.stderr)
        return 1
    session = json.loads(raw.decode("utf-8"))["Session"]
    session.setdefault("Key", args.key)

    def fetch(blob):
        code, data, _ = request(url, token, "GET", f"/api/v1/relay/sessions/{quoted}/blobs/{blob['Kind']}/{blob['Seq']}",
                                timeout=120)
        if code != 200:
            raise RuntimeError(f"{blob['Kind']} {blob['Seq']}: download failed (HTTP {code})")
        return open_blob(blob, data, args.identity)

    return rebuild(session, fetch, args)


def cmd_import(args):
    if needs_target(args):
        return 2
    try:
        tar = tarfile.open(args.file, mode="r:")
    except (OSError, tarfile.TarError) as error:
        print(f"relay: could not open {args.file}: {error}", file=sys.stderr)
        return 1
    with tar:
        try:
            manifest = json.load(tar.extractfile("manifest.json"))
        except (KeyError, ValueError, TypeError):
            print("relay: the file has no valid manifest.json; download it again", file=sys.stderr)
            return 1
        session = dict(manifest.get("Session") or {})
        key = session.get("Key")
        if not isinstance(key, str) or not SESSION_KEY.match(key):
            print("relay: the manifest has no valid session key", file=sys.stderr)
            return 1
        session["Blobs"] = manifest.get("Blobs") or []
        session["Checkpoints"] = manifest.get("Checkpoints") or []
        args.key = key

        def fetch(blob):
            try:
                member = tar.getmember(str(blob.get("File")))
            except KeyError:
                raise RuntimeError(f"{blob.get('File')} is missing from the download")
            if not member.isfile():
                raise RuntimeError(f"{blob['File']} is not a file")
            return open_blob(blob, tar.extractfile(member).read(), args.identity)

        return rebuild(session, fetch, args)


def main():
    return main_with(sys.argv[1:])


def main_with(argv):
    if argv and argv[0] == "hook":
        hook_main()
        return 0
    parser = argparse.ArgumentParser(prog="relay.py", description="Relay capture for sabry-kit.")
    sub = parser.add_subparsers(dest="cmd")
    login = sub.add_parser("login")
    login.add_argument("--url")
    login.add_argument("--label")
    login.add_argument("--no-browser", action="store_true")
    login.add_argument("--no-relay-read", action="store_true")
    setup = sub.add_parser("setup")
    setup.add_argument("--recipient", action="append", required=True)
    sub.add_parser("status")
    sub.add_parser("flush")
    sub.add_parser("forget")
    deleting = sub.add_parser("delete")
    deleting.add_argument("key")
    listing = sub.add_parser("list")
    listing.add_argument("key", nargs="?")
    listing.add_argument("--all", action="store_true")
    restore = sub.add_parser("restore")
    restore.add_argument("key")
    restore.add_argument("--identity")
    restore.add_argument("--into")
    restore.add_argument("--worktree")
    restore.add_argument("--clone")
    imported = sub.add_parser("import")
    imported.add_argument("file")
    imported.add_argument("--identity")
    imported.add_argument("--into")
    imported.add_argument("--worktree")
    imported.add_argument("--clone")
    args = parser.parse_args(argv)
    handlers = {"login": lambda a: sm.cmd_login(a), "setup": cmd_setup, "status": cmd_status, "flush": cmd_flush, "forget": cmd_forget, "delete": cmd_delete,
                "list": cmd_list, "restore": cmd_restore, "import": cmd_import}
    if args.cmd in handlers:
        try:
            return handlers[args.cmd](args)
        except (OSError, RuntimeError) as error:
            print(f"relay: {error}", file=sys.stderr)
            return 1
        except subprocess.TimeoutExpired as error:
            print(f"relay: {' '.join(str(part) for part in error.cmd[:1] + error.cmd[5:8])} did not finish in {int(error.timeout)} seconds", file=sys.stderr)
            return 1
    parser.print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main())
