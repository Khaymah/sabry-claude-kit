#!/usr/bin/env python3
"""Relay capture: saves the session to the owner's Vault so another account can continue from it.

    relay.py login --url URL                sign in from the browser (same as shared_memory.py login)
    relay.py hook                           hook entry (PostToolUse, Stop, StopFailure, PreCompact, SessionEnd); prints nothing
    relay.py setup --recipient age1...      optional: encrypt on this device with age before upload (end to end)
    relay.py status                         show whether capture is on, queued items and the last error
    relay.py flush                          send everything queued now
    relay.py restore KEY (--into DIR | --worktree DIR) [--identity FILE] [--clone REPO]
                                            download a session and rebuild transcript, files and artifacts
    relay.py import FILE (--into DIR | --worktree DIR) [--identity FILE] [--clone REPO]
                                            the same from the tar that the relay_resume tool's link downloads
    relay.py forget                         remove the relay settings, state and outbox from this machine

Server URL and token come from the shared-memory login (shared_memory.py login); the token needs relay:write
(and relay:read to restore). With no token, a URL alone (SABRY_KIT_SHARED_MEMORY_URL, or shared_memory_url in the
owner profile) is enough: the kit's mcp_tool hook calls relay_claim on the Shared_Memory connector at every prompt,
and relay.py trades that claim for an upload token that writes to this one session only. With no recipients the server encrypts what it stores with its own vault key; with
recipients the device encrypts with age and only the owner's identity file can read it. Transcript and artifacts are
scanned and known secret shapes redacted first; snapshot files are not scanned, they are kept out by name (.env, keys,
.relayignore).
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
    sm.write_private(os.path.join(session_dir(key), "state.json"), json.dumps(state, ensure_ascii=False))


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


def capture_snapshot(key, state, cwd, recips):
    code, top, _ = git(["rev-parse", "--show-toplevel"], cwd)
    if code != 0 or not top:
        return 0
    _, git_dir, _ = git(["rev-parse", "--absolute-git-dir"], top)
    index = os.path.join(git_dir, f"relay-index-{key}")
    if not os.path.exists(index):
        _, real_index, _ = git(["rev-parse", "--path-format=absolute", "--git-path", "index"], top)
        if real_index and os.path.exists(real_index):
            shutil.copyfile(real_index, index)
    env = {"GIT_INDEX_FILE": index}
    skipped = large_untracked(top)
    state["skipped_files"] = skipped[:50]
    globs = ignore_globs(top)
    code, _, err = git(["add", "-A", "--ignore-errors", "--", "."] + exclude_pathspecs(globs, skipped), top, env=env,
                       timeout=30)
    if code not in (0, 1):
        raise RuntimeError("git add failed: " + err[:200])
    code, _, err = git(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--"] + include_pathspecs(globs, skipped),
                       top, env=env, timeout=30)
    if code != 0:
        raise RuntimeError("git rm --cached failed: " + err[:200])
    code, tree, err = git(["write-tree"], top, env=env)
    if code != 0:
        raise RuntimeError("git write-tree failed: " + err[:200])
    code, head, _ = git(["rev-parse", "-q", "--verify", "HEAD^{commit}"], top)
    head = head if code == 0 and GIT_SHA.match(head) else None
    if tree == state.get("last_tree") and head == state.get("last_head"):
        return 0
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
        state.update({"last_tree": tree, "last_head": head})
        raise ValueError(f"snapshot bundle is over {MAX_PLAIN} bytes; add large paths to .relayignore")
    _, branch, _ = git(["rev-parse", "--abbrev-ref", "HEAD"], top)
    _, remote, _ = git(["config", "--get", "remote.origin.url"], top)
    meta = {"GitCommit": commit, "GitBase": prev, "PlainSha256": hashlib.sha256(plain).hexdigest()}
    queue_blob(key, state, "Snapshot", plain, meta, recips,
               {"last_tree": tree, "last_head": head, "cwd": top, "repo": normalize_repo(remote),
                "branch": branch if branch and branch != "HEAD" else None})
    return 1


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
        body = redact(body)[0].encode("utf-8")
        digest = hashlib.sha256(last.encode("utf-8", "replace")).hexdigest()
        if state["artifact_prints"].get("last-message") != digest:
            prints = dict(state["artifact_prints"], **{"last-message": digest})
            queue_blob(key, state, "Artifact", body,
                       {"Name": "last-message.json", "PlainSha256": hashlib.sha256(body).hexdigest()}, recips,
                       {"artifact_prints": prints})
            queued += 1
    return queued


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
    if not enabled(root):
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
            capture_snapshot(key, state, cwd, recips)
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
    state = load_state(key)
    want = {"Key": key, "Repo": state.get("repo"), "Branch": state.get("branch"), "Surface": surface()}
    path = side_file(key, "registered.json")
    if sm.read_json(path, {}) == want:
        return None
    code, raw, _ = request(url, token, "POST", "/api/v1/relay/sessions", json.dumps(want).encode(),
                           {"Content-Type": "application/json"}, timeout)
    if code in (200, 201):
        sm.write_private(path, json.dumps(want))
        return None
    return code, error_of(raw)


def renumber(key, stem, item):
    if int(item.get("renumbered", 0)) >= 3:
        return False
    try:
        with Lock(os.path.join(session_dir(key), "capture.lock"), STOP_LOCK_WAIT):
            state = load_state(key)
            if item["type"] == "blob":
                item["seq"] = next_seq(state, item["kind"])
            else:
                item["body"]["Seq"] = next_seq(state, "Checkpoint")
            item["renumbered"] = int(item.get("renumbered", 0)) + 1
            save_state(key, state)
            sm.write_private(stem + ".json", json.dumps(item))
        return True
    except TimeoutError:
        return False


def send_item(url, token, key, stem, item, left):
    quoted = urllib.parse.quote(key, safe="")
    if item.get("type") == "blob":
        with open(stem + ".age", "rb") as fh:
            body = fh.read()
        headers = {"Content-Type": "application/octet-stream", "X-Relay-Sha256": item["sha256"],
                   "X-Relay-Meta": json.dumps(item.get("meta") or {})}
        return request(url, token, "PUT", f"/api/v1/relay/sessions/{quoted}/blobs/{item['kind']}/{item['seq']}",
                       body, headers, min(left, 60.0))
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
            if item.get("type") not in ("blob", "checkpoint"):
                drop(stem, "unknown item")
                continue
            if item["type"] == "blob" and not os.path.exists(stem + ".age"):
                drop(stem, "missing ciphertext")
                continue
            code, raw, _ = send_item(url, token, key, stem, item, left)
            if code in (200, 201):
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
                return sent, "another token writes to this session; restore it under a new session instead"
            elif code == 409 and b"seq_taken" in raw:
                if not renumber(key, stem, item):
                    drop(stem, f"HTTP 409 {error_of(raw)}")
                progress = True
                break
            elif code in (400, 413):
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
        if not SESSION_KEY.match(key):
            continue
        wait = min(lock_wait, max(0.0, deadline - time.time() - 1.0)) if key == first else 0.0
        try:
            with Lock(os.path.join(session_dir(key), "send.lock"), wait):
                use, err = (token, None) if token else claim_token(url, key, min(10.0, max(1.0, deadline - time.time())))
                n = 0
                if use:
                    n, err = send_session(url, use, key, deadline)
                    if not token and err and "HTTP 401" in err:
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


def cmd_flush(_args):
    result = send_all(60.0)
    print(f"relay: sent {result['sent']}" + (f" ({result['error']})" if result["error"] else ""))
    return 0 if not result["error"] else 1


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
    if snapshots:
        if worktree:
            if not os.path.isdir(os.path.join(worktree, ".git")) and git(["rev-parse", "--git-dir"], worktree)[0] != 0:
                print("relay: --worktree is not a git checkout", file=sys.stderr)
                return 1
            if not worktree_is_clean(worktree):
                print("relay: the checkout has uncommitted or untracked files; commit, stash or move them first", file=sys.stderr)
                return 1
        elif args.clone:
            if git(["clone", "--quiet", args.clone, tree_dir], out, timeout=600)[0] != 0:
                print("relay: git clone failed", file=sys.stderr)
                return 1
        elif not os.path.isdir(os.path.join(tree_dir, ".git")):
            os.makedirs(tree_dir, exist_ok=True)
            git(["init", "--quiet"], tree_dir)
        with tempfile.TemporaryDirectory() as tmp:
            for blob in snapshots:
                path = os.path.join(tmp, f"{blob['Seq']}.bundle")
                with open(path, "wb") as fh:
                    fh.write(fetch(blob))
                code, _, err = git(["fetch", "--quiet", path, f"refs/relay/{key}:refs/relay-restore/{blob['Seq']}"],
                                   tree_dir, timeout=600)
                if code != 0:
                    print(f"relay: snapshot {blob['Seq']} needs commits this clone lacks: {err.strip()[:300]}",
                          file=sys.stderr)
                    return 1
        last = snapshots[-1]["GitCommit"]
        _, parent, _ = git(["rev-parse", "-q", "--verify", f"{last}^"], tree_dir)
        if worktree:
            branch = f"relay-resume-{key[:12]}"
        else:
            branch = (session.get("Branch") or "relay-restore").replace(" ", "-")
        start = parent if parent and GIT_SHA.match(parent) else last
        git(["checkout", "--quiet", "--force", "-B", branch, start], tree_dir)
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
          + (f"; files laid out in {tree_dir} on branch {branch}" if snapshots else "")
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
    handlers = {"login": lambda a: sm.cmd_login(a), "setup": cmd_setup, "status": cmd_status, "flush": cmd_flush, "forget": cmd_forget,
                "restore": cmd_restore, "import": cmd_import}
    if args.cmd in handlers:
        try:
            return handlers[args.cmd](args)
        except (OSError, RuntimeError) as error:
            print(f"relay: {error}", file=sys.stderr)
            return 1
    parser.print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main())
