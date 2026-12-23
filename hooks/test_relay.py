"""Unit tests for relay.py in a throwaway HOME, with no server. The end-to-end run against a real server is
kit/relay_e2e.py."""
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import relay

TOKEN = "smk_" + "A" * 43


@unittest.skipUnless(shutil.which("age-keygen"), "age is not installed")
class Home(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="relay-test-")
        self.env = mock.patch.dict(os.environ, {"HOME": self.root}, clear=False)
        self.env.start()
        for key in [k for k in os.environ if k.startswith("SABRY_KIT_")]:
            os.environ.pop(key)
        self.identity = os.path.join(self.root, "id.txt")
        subprocess.run(["age-keygen", "-o", self.identity], capture_output=True, check=True)
        self.recipient = subprocess.run(["age-keygen", "-y", self.identity], capture_output=True, text=True,
                                        check=True).stdout.strip()

    def tearDown(self):
        self.env.stop()
        shutil.rmtree(self.root, ignore_errors=True)

    def configure(self):
        os.environ.update({"SABRY_KIT_SHARED_MEMORY_URL": "http://127.0.0.1:9", "SABRY_KIT_SHARED_MEMORY_TOKEN": TOKEN,
                           "SABRY_KIT_RELAY_RECIPIENTS": self.recipient})


class Redaction(unittest.TestCase):
    def test_known_tokens_are_replaced_with_a_stable_mark(self):
        samples = {
            "anthropic": "sk-ant-api03-" + "x1Y2" * 10,
            "github": "ghp_" + "a1B2" * 9,
            "aws_key_id": "AKIAABCDEFGHIJKLMNOP",
            "stripe": "sk_live_" + "Zq9" * 8,
            "shared_memory": "smk_" + "Ab3_" * 11,
            "age_key": "AGE-SECRET-KEY-1" + "QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L" * 2,
        }
        for kind, secret in samples.items():
            clean, found = relay.redact(f"use {secret} now")
            self.assertNotIn(secret, clean, kind)
            self.assertIn(f"[REDACTED:{kind}:", clean, kind)
            self.assertEqual(found, 1, kind)
            self.assertEqual(clean, relay.redact(f"use {secret} now")[0])

    def test_relay_export_link_is_redacted_raw_and_inside_json(self):
        token = "Zx9_" * 10 + "abc"
        command = '-d \'{"Token":"' + token + '"}\''
        for text in (command, json.dumps({"command": command})):
            clean, found = relay.redact(text)
            self.assertNotIn(token, clean)
            self.assertIn("[REDACTED:relay_link:", clean)
            self.assertEqual(found, 1)

    def test_url_password_and_named_secret(self):
        clean, _ = relay.redact("postgres://mem:S3cr3t-Pass@db:5432/x")
        self.assertNotIn("S3cr3t-Pass", clean)
        self.assertTrue(clean.startswith("postgres://mem:[REDACTED:url_password:"))
        clean, _ = relay.redact('API_TOKEN="q8Zr4LmP2xVt9KsW7nBc"')
        self.assertNotIn("q8Zr4LmP2xVt9KsW7nBc", clean)

    def test_bearer_and_punctuated_named_secret(self):
        clean, _ = relay.redact("Authorization: Bearer 0paqueT0kenValue-With.Dots_and~more")
        self.assertNotIn("0paqueT0kenValue", clean)
        self.assertIn("Bearer [REDACTED:bearer:", clean)
        clean, _ = relay.redact("PASSWORD=Xk9!q@Lm#2Vb$7Zt%Rw")
        self.assertNotIn("Xk9!q@Lm#2Vb$7Zt%Rw", clean)

    def test_ordinary_text_is_left_alone(self):
        text = "TOKEN_LIMIT=1000000000000000 and monkey business, sha 3f786850e387550fdab836ed7e6dc881de23001b"
        self.assertEqual(relay.redact(text), (text, 0))

    def test_jsonl_stays_valid_json(self):
        line = json.dumps({"content": "key\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\"kqhkiG9w0BAQEFAASC\n"})
        out, found = relay.redact_jsonl((line + "\n" + '{"plain":1}' + "\n").encode())
        rows = [json.loads(x) for x in out.decode().splitlines()]
        self.assertGreaterEqual(found, 1)
        self.assertNotIn("MIIEvQIBADANBg", out.decode())
        self.assertEqual(rows[1], {"plain": 1})


class Helpers(unittest.TestCase):
    def test_normalize_repo(self):
        self.assertEqual(relay.normalize_repo("git@github.com:Sabry/app.git"), "github.com/Sabry/app")
        self.assertEqual(relay.normalize_repo("https://user:pw@gitlab.com/a/b.git"), "gitlab.com/a/b")
        self.assertEqual(relay.normalize_repo("http://127.0.0.1:41231/git/Sabry/app"), "github.com/Sabry/app")
        self.assertIsNone(relay.normalize_repo("https://x.com/../../etc"))
        self.assertIsNone(relay.normalize_repo(""))

    def test_error_type(self):
        self.assertEqual(relay.error_type({"error": {"type": "Rate-Limit Error"}}), "rate_limit_error")
        self.assertEqual(relay.error_type({"error": "overloaded_error"}), "overloaded_error")
        self.assertIsNone(relay.error_type({"error": "123"}))
        self.assertIsNone(relay.error_type({}))

    def test_safe_extract_skips_paths_outside(self):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            for name in ("ok/a.txt", "../evil.txt", "/abs.txt"):
                info = tarfile.TarInfo(name)
                info.size = 2
                tar.addfile(info, io.BytesIO(b"hi"))
        root = tempfile.mkdtemp()
        try:
            dest = os.path.join(root, "out")
            relay.safe_extract(buf.getvalue(), dest)
            self.assertTrue(os.path.isfile(os.path.join(dest, "ok", "a.txt")))
            self.assertFalse(os.path.exists(os.path.join(root, "evil.txt")))
            self.assertFalse(os.path.exists(os.path.join(dest, "abs.txt")))
        finally:
            shutil.rmtree(root)


class Capture(Home):
    def payload(self, transcript, event="PostToolUse"):
        return {"session_id": "test-session-1", "hook_event_name": event, "tool_name": "Edit",
                "transcript_path": transcript, "cwd": self.root}

    def write_transcript(self, text):
        path = os.path.join(self.root, "t.jsonl")
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(text)
        return path

    def configure_plain(self):
        os.environ.update({"SABRY_KIT_SHARED_MEMORY_URL": "http://127.0.0.1:9", "SABRY_KIT_SHARED_MEMORY_TOKEN": TOKEN})

    def test_on_with_a_server_and_off_by_switch(self):
        self.assertFalse(relay.enabled())
        os.environ["SABRY_KIT_RELAY_RECIPIENTS"] = self.recipient
        self.assertFalse(relay.enabled())
        os.environ.pop("SABRY_KIT_RELAY_RECIPIENTS")
        self.configure_plain()
        self.assertTrue(relay.enabled())
        os.environ["SABRY_KIT_RELAY"] = "0"
        self.assertFalse(relay.enabled())

    def test_without_recipients_blobs_go_plain_for_the_server_vault(self):
        self.configure_plain()
        path = self.write_transcript('{"a":1}\n')
        with mock.patch.object(relay, "age_binary", return_value=None):
            self.assertEqual(relay.capture(self.payload(path)), "test-session-1")
        outbox = os.path.join(relay.session_dir("test-session-1"), "outbox")
        item = json.load(open(os.path.join(outbox, sorted(n for n in os.listdir(outbox) if n.endswith(".json"))[0])))
        body = open(os.path.join(outbox, sorted(n for n in os.listdir(outbox) if n.endswith(".json"))[0][:-5] + ".age"),
                    "rb").read()
        self.assertEqual(body, b'{"a":1}\n')
        self.assertEqual(item["sha256"], relay.hashlib.sha256(body).hexdigest())

    def test_bad_recipient_is_ignored(self):
        os.environ["SABRY_KIT_RELAY_RECIPIENTS"] = "age1short,not-a-key"
        self.assertEqual(relay.recipients(), [])

    def test_only_complete_lines_are_queued_and_offsets_advance(self):
        self.configure()
        path = self.write_transcript('{"a":1}\n{"b":2}\n{"partial"')
        self.assertEqual(relay.capture(self.payload(path)), "test-session-1")
        state = relay.load_state("test-session-1")
        self.assertEqual(state["transcript_offset"], len('{"a":1}\n{"b":2}\n'))
        self.write_transcript(':3}\n')
        relay.capture(self.payload(path))
        state = relay.load_state("test-session-1")
        self.assertEqual(state["seq"]["Transcript"], 2)
        self.assertEqual(state["transcript_offset"], os.path.getsize(path))
        outbox = os.path.join(relay.session_dir("test-session-1"), "outbox")
        items = sorted(n for n in os.listdir(outbox) if n.endswith(".json"))
        metas = [json.load(open(os.path.join(outbox, n))) for n in items]
        self.assertEqual([m["meta"]["StartOffset"] for m in metas], [0, len('{"a":1}\n{"b":2}\n')])
        plain = relay.decrypt(open(os.path.join(outbox, items[1][:-5] + ".age"), "rb").read(), self.identity)
        self.assertEqual(plain, b'{"partial":3}\n')

    def test_missing_age_keeps_offsets(self):
        self.configure()
        path = self.write_transcript('{"a":1}\n')
        with mock.patch.object(relay, "age_binary", return_value=None):
            relay.capture(self.payload(path))
        self.assertEqual(relay.load_state("test-session-1")["transcript_offset"], 0)
        status = json.load(open(relay.status_path()))
        self.assertIn("age is not installed", status["last_error"])

    def test_stop_queues_a_checkpoint_and_last_message_once(self):
        self.configure()
        path = self.write_transcript('{"a":1}\n')
        payload = dict(self.payload(path, "StopFailure"), error={"type": "rate_limit_error"},
                       last_assistant_message="halfway")
        relay.capture(payload)
        relay.capture(dict(payload, hook_event_name="SessionEnd"))
        outbox = os.path.join(relay.session_dir("test-session-1"), "outbox")
        items = [json.load(open(os.path.join(outbox, n))) for n in sorted(os.listdir(outbox)) if n.endswith(".json")]
        checkpoints = [i["body"] for i in items if i["type"] == "checkpoint"]
        self.assertEqual([c["Reason"] for c in checkpoints], ["StopFailure", "SessionEnd"])
        self.assertTrue(checkpoints[0]["Interrupted"])
        self.assertEqual(checkpoints[0]["ErrorType"], "rate_limit_error")
        self.assertIsNone(checkpoints[1]["ErrorType"])
        names = [i["meta"].get("Name") for i in items if i["type"] == "blob" and i["kind"] == "Artifact"]
        self.assertEqual(names, ["last-message.json"])

    def test_hook_is_silent_on_garbage(self):
        proc = subprocess.run([sys.executable, os.path.join(HERE, "relay.py"), "hook"], input="not json",
                              capture_output=True, text=True, env=dict(os.environ))
        self.assertEqual((proc.returncode, proc.stdout, proc.stderr), (0, "", ""))

    def test_unknown_session_key_is_ignored(self):
        self.configure()
        self.assertIsNone(relay.capture({"session_id": "../../x", "hook_event_name": "Stop"}))
        self.assertFalse(os.path.exists(relay.sessions_dir()))


class Concurrency(Home):
    def git(self, *args, cwd=None):
        return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@x", *args], cwd=cwd or self.repo,
                              capture_output=True, text=True, check=True).stdout.strip()

    def make_repo(self):
        self.repo = os.path.join(self.root, "repo")
        os.makedirs(self.repo)
        self.git("init", "-q")
        with open(os.path.join(self.repo, "a.txt"), "w") as fh:
            fh.write("a\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "one")

    def items(self, key="test-session-1"):
        outbox = os.path.join(relay.session_dir(key), "outbox")
        out = []
        for name in sorted(n for n in os.listdir(outbox) if n.endswith(".json")):
            with open(os.path.join(outbox, name)) as fh:
                out.append(json.load(fh))
        return out

    def test_lock_is_exclusive_and_released(self):
        path = os.path.join(self.root, "x.lock")
        with relay.Lock(path, 0):
            with self.assertRaises(TimeoutError):
                with relay.Lock(path, 0.1):
                    pass
        with relay.Lock(path, 0):
            pass

    def test_parked_stop_event_is_replayed_with_its_own_payload(self):
        self.configure()
        path = os.path.join(self.root, "t.jsonl")
        with open(path, "w") as fh:
            fh.write('{"a":1}\n')
        key = "test-session-1"
        os.makedirs(relay.session_dir(key), exist_ok=True)
        stop = {"session_id": key, "hook_event_name": "SessionEnd", "transcript_path": path, "cwd": self.root,
                "last_assistant_message": "bye"}
        with mock.patch.object(relay, "STOP_LOCK_WAIT", 0.1):
            with relay.Lock(os.path.join(relay.session_dir(key), "capture.lock"), 0):
                relay.capture(stop)
            self.assertEqual(len(os.listdir(relay.pending_dir(key))), 1)
            relay.capture({"session_id": key, "hook_event_name": "PostToolUse", "tool_name": "Edit",
                           "transcript_path": path, "cwd": self.root})
        reasons = [i["body"]["Reason"] for i in self.items() if i["type"] == "checkpoint"]
        self.assertEqual(reasons, ["SessionEnd"])
        self.assertIn("last-message.json", [i["meta"].get("Name") for i in self.items() if i["type"] == "blob"])
        self.assertEqual(os.listdir(relay.pending_dir(key)), [])

    def test_sender_never_writes_state(self):
        self.configure()
        path = os.path.join(self.root, "t.jsonl")
        with open(path, "w") as fh:
            fh.write('{"a":1}\n')
        relay.capture({"session_id": "test-session-1", "hook_event_name": "Stop", "transcript_path": path,
                       "cwd": self.root})
        with mock.patch.object(relay, "save_state", side_effect=AssertionError("sender wrote state")), \
                mock.patch.object(relay, "request", return_value=(201, b"{}", {})):
            sent, err = relay.send_session("http://127.0.0.1:9", TOKEN, "test-session-1", relay.time.time() + 5)
        self.assertIsNone(err)
        self.assertEqual(sent, 2)

    def test_seq_clash_takes_a_new_seq(self):
        self.configure()
        path = os.path.join(self.root, "t.jsonl")
        with open(path, "w") as fh:
            fh.write('{"a":1}\n')
        relay.capture({"session_id": "test-session-1", "hook_event_name": "PostToolUse", "tool_name": "Edit",
                       "transcript_path": path, "cwd": self.root})
        seen = []

        def fake(url, token, method, route, body=None, headers=None, timeout=10.0):
            seen.append(route)
            if "/blobs/" in route and route.endswith("/1"):
                return 409, b'{"Error":"seq_taken","Message":"x"}', {}
            return 201, b"{}", {}

        with mock.patch.object(relay, "request", side_effect=fake):
            sent, err = relay.send_session("http://127.0.0.1:9", TOKEN, "test-session-1", relay.time.time() + 5)
        self.assertEqual((sent, err), (1, None))
        self.assertTrue(seen[-1].endswith("/blobs/Transcript/2"), seen)
        self.assertEqual(relay.load_state("test-session-1")["seq"]["Transcript"], 2)

    def test_inflight_item_is_recovered(self):
        state = relay.load_state("k")
        stem = os.path.join(self.root, "000000001")
        state["inflight"] = {"stem": stem, "apply": {"transcript_offset": 99}}
        with open(stem + ".json", "w") as fh:
            fh.write("{}")
        relay.recover_inflight(state)
        self.assertEqual((state["transcript_offset"], state["inflight"]), (99, None))
        state["inflight"] = {"stem": stem + "x", "apply": {"transcript_offset": 500}}
        relay.recover_inflight(state)
        self.assertEqual(state["transcript_offset"], 99)

    def test_staged_secret_and_ignored_paths_stay_out_of_the_snapshot(self):
        self.configure()
        self.make_repo()
        for name, text in ((".env", "S=1\n"), ("build/out.js", "x\n"), ("keep.txt", "k\n"), ("sub/build/y", "y\n")):
            os.makedirs(os.path.dirname(os.path.join(self.repo, name)), exist_ok=True)
            with open(os.path.join(self.repo, name), "w") as fh:
                fh.write(text)
        with open(os.path.join(self.repo, ".relayignore"), "w") as fh:
            fh.write("/build/\n!keep.txt\n")
        self.git("add", "-f", ".env")
        relay.capture({"session_id": "test-session-1", "hook_event_name": "Stop", "cwd": self.repo})
        files = self.git("ls-tree", "-r", "--name-only", "refs/relay/test-session-1").splitlines()
        self.assertNotIn(".env", files)
        self.assertNotIn("build/out.js", files)
        self.assertIn("sub/build/y", files)
        self.assertIn("keep.txt", files)
        status = relay.sm.read_json(relay.status_path(), {})
        self.assertFalse(status.get("last_error"), status)

    def test_snapshot_base_is_the_last_acknowledged_one(self):
        self.configure()
        self.make_repo()
        key = "test-session-1"
        relay.capture({"session_id": key, "hook_event_name": "Stop", "cwd": self.repo})
        first = [i for i in self.items() if i.get("kind") == "Snapshot"][0]["meta"]
        with open(os.path.join(self.repo, "a.txt"), "a") as fh:
            fh.write("b\n")
        relay.capture({"session_id": key, "hook_event_name": "Stop", "cwd": self.repo})
        second = [i for i in self.items() if i.get("kind") == "Snapshot"][1]["meta"]
        self.assertIsNone(second["GitBase"])
        relay.sm.write_private(relay.side_file(key, "acked.json"), json.dumps({"snapshot": first["GitCommit"]}))
        with open(os.path.join(self.repo, "a.txt"), "a") as fh:
            fh.write("c\n")
        relay.capture({"session_id": key, "hook_event_name": "Stop", "cwd": self.repo})
        third = [i for i in self.items() if i.get("kind") == "Snapshot"][2]["meta"]
        self.assertEqual(third["GitBase"], first["GitCommit"])

    def export_tar(self, key="test-session-1"):
        outbox = os.path.join(relay.session_dir(key), "outbox")
        blobs, files = [], {}
        for name in sorted(n for n in os.listdir(outbox) if n.endswith(".json")):
            item = json.load(open(os.path.join(outbox, name)))
            if item.get("type") != "blob":
                continue
            entry = f"blobs/{item['kind'].lower()}-{item['seq']}.bin"
            files[entry] = open(os.path.join(outbox, name[:-5] + ".age"), "rb").read()
            meta = item.get("meta") or {}
            blobs.append({"Kind": item["kind"], "Seq": item["seq"], "Sha256": item["sha256"], "Encryption": "Server",
                          "File": entry, "Name": meta.get("Name"), "StartOffset": meta.get("StartOffset"),
                          "EndOffset": meta.get("EndOffset"), "GitCommit": meta.get("GitCommit")})
        blobs.sort(key=lambda b: (b["Kind"], b["Seq"]))
        manifest = json.dumps({"Version": 1, "Session": {"Key": key, "Branch": "main"}, "Blobs": blobs,
                               "Checkpoints": []}).encode()
        path = os.path.join(self.root, "export.tar")
        with tarfile.open(path, mode="w") as tar:
            for name, data in [("manifest.json", manifest)] + list(files.items()):
                info = tarfile.TarInfo(name)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
        return path

    def test_import_lays_the_session_into_a_clean_checkout(self):
        os.environ.update({"SABRY_KIT_SHARED_MEMORY_URL": "http://127.0.0.1:9", "SABRY_KIT_SHARED_MEMORY_TOKEN": TOKEN})
        self.make_repo()
        other = os.path.join(self.root, "other")
        self.git("clone", "-q", self.repo, other, cwd=self.root)
        with open(os.path.join(self.repo, "a.txt"), "a") as fh:
            fh.write("work in progress\n")
        transcript = os.path.join(self.root, "t.jsonl")
        with open(transcript, "w") as fh:
            fh.write('{"type":"user","message":{"content":"hi"}}\n')
        relay.capture({"session_id": "test-session-1", "hook_event_name": "Stop", "cwd": self.repo,
                       "transcript_path": transcript})
        tar_path = self.export_tar()
        out = os.path.join(self.root, "restored")
        with open(os.path.join(other, "a.txt"), "a") as fh:
            fh.write("dirty\n")
        with mock.patch("sys.stderr", new_callable=io.StringIO) as err:
            self.assertEqual(relay.main_with(["import", tar_path, "--worktree", other, "--into", out]), 1)
        self.assertIn("uncommitted", err.getvalue())
        self.git("checkout", "--", "a.txt", cwd=other)
        with open(os.path.join(other, "notes.txt"), "w") as fh:
            fh.write("mine\n")
        with mock.patch("sys.stderr", new_callable=io.StringIO) as err:
            self.assertEqual(relay.main_with(["import", tar_path, "--worktree", other, "--into", out]), 1)
        self.assertIn("untracked", err.getvalue())
        os.remove(os.path.join(other, "notes.txt"))
        with mock.patch("sys.stdout", new_callable=io.StringIO):
            self.assertEqual(relay.main_with(["import", tar_path, "--worktree", other, "--into", out]), 0)
        self.assertEqual(open(os.path.join(other, "a.txt")).read(), "a\nwork in progress\n")
        self.assertTrue(self.git("rev-parse", "--abbrev-ref", "HEAD", cwd=other).startswith("relay-resume-"))
        self.assertEqual(open(os.path.join(out, "transcript.jsonl")).read(), '{"type":"user","message":{"content":"hi"}}\n')

    def test_import_refuses_device_encrypted_blobs_without_identity(self):
        path = os.path.join(self.root, "x.tar")
        data = b"age-encryption.org/v1\nstub"
        manifest = json.dumps({"Session": {"Key": "test-session-1"}, "Blobs": [
            {"Kind": "Transcript", "Seq": 1, "Sha256": relay.hashlib.sha256(data).hexdigest(), "Encryption": "Age",
             "File": "blobs/transcript-1.bin", "StartOffset": 0, "EndOffset": 5}]}).encode()
        with tarfile.open(path, mode="w") as tar:
            for name, body in (("manifest.json", manifest), ("blobs/transcript-1.bin", data)):
                info = tarfile.TarInfo(name)
                info.size = len(body)
                tar.addfile(info, io.BytesIO(body))
        with mock.patch("sys.stderr", new_callable=io.StringIO) as err:
            self.assertEqual(relay.main_with(["import", path, "--into", os.path.join(self.root, "o")]), 1)
        self.assertIn("--identity", err.getvalue())


class FakeServer:
    def __init__(self, redeem_status=200, upload_status=201):
        import http.server
        import threading
        owner = self
        self.redeem_status, self.upload_status = redeem_status, upload_status
        self.calls = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def answer(self, code, body):
                raw = json.dumps(body).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def handle_any(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                owner.calls.append((self.command, self.path, self.headers.get("Authorization"), body))
                if self.path == "/relay/claims/redeem":
                    key = json.loads(body.decode()).get("SessionId")
                    if owner.redeem_status != 200:
                        return self.answer(owner.redeem_status, {"Error": "not_found", "Message": "no claim"})
                    return self.answer(200, {"Token": "smr_" + "B" * 43, "Key": key, "Account": "0123456789abcdef",
                                             "ExpiresAt": "2099-01-01T00:00:00.000Z"})
                if owner.upload_status != 201:
                    return self.answer(owner.upload_status, {"Error": "invalid_token", "Message": "expired"})
                return self.answer(201, {"Status": "Created"})

            do_POST = do_PUT = handle_any

        self.httpd = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()

    def paths(self):
        return [call[1] for call in self.calls]


class ConnectorClaim(Home):
    key = "0f6b2c1e-4d3a-4b8e-9c7d-2a1b3c4d5e6f"

    def queue(self, server):
        os.environ["SABRY_KIT_SHARED_MEMORY_URL"] = server.url
        path = os.path.join(self.root, "t.jsonl")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write('{"a":1}\n')
        payload = {"session_id": self.key, "hook_event_name": "PostToolUse", "tool_name": "Edit",
                   "transcript_path": path, "cwd": self.root}
        with mock.patch.object(relay, "age_binary", return_value=None):
            self.assertEqual(relay.capture(payload), self.key)

    def outbox(self):
        folder = os.path.join(relay.session_dir(self.key), "outbox")
        return [n for n in os.listdir(folder) if n.endswith(".json")] if os.path.isdir(folder) else []

    def test_url_alone_turns_capture_on_and_profile_url_counts(self):
        self.assertFalse(relay.enabled())
        with mock.patch.object(relay.sm.kit_config, "user_level_profile", return_value={"shared_memory_url": "https://mem.example.com/"}):
            self.assertEqual(relay.claim_url(), "https://mem.example.com")
            self.assertTrue(relay.enabled())
        with mock.patch.object(relay.sm.kit_config, "user_level_profile", return_value={"shared_memory_url": "http://mem.example.com"}):
            self.assertIsNone(relay.claim_url())

    def test_no_claim_yet_keeps_the_outbox_and_waits_before_asking_again(self):
        server = FakeServer(redeem_status=404)
        try:
            self.queue(server)
            first = relay.send_all(5.0, first=self.key)
            self.assertEqual(first["sent"], 0)
            self.assertIn("no connector claim yet", first["error"])
            relay.send_all(5.0, first=self.key)
            self.assertEqual(server.paths().count("/relay/claims/redeem"), 1)
            self.assertTrue(self.outbox())
        finally:
            server.close()

    def test_claim_token_uploads_this_session_and_is_kept(self):
        server = FakeServer()
        try:
            self.queue(server)
            result = relay.send_all(5.0, first=self.key)
            self.assertIsNone(result["error"])
            self.assertGreater(result["sent"], 0)
            self.assertEqual(self.outbox(), [])
            auths = {call[2] for call in server.calls if call[1] != "/relay/claims/redeem"}
            self.assertEqual(auths, {"Bearer smr_" + "B" * 43})
            redeem = [call for call in server.calls if call[1] == "/relay/claims/redeem"]
            self.assertIsNone(redeem[0][2])
            saved = json.load(open(relay.claim_path(self.key)))
            self.assertEqual(saved["url"], server.url)
            self.assertEqual(oct(os.stat(relay.claim_path(self.key)).st_mode & 0o777), "0o600")
        finally:
            server.close()

    def test_a_claim_from_another_account_is_refused_when_one_is_pinned(self):
        server = FakeServer()
        try:
            self.queue(server)
            with mock.patch.object(relay.sm.kit_config, "user_level_profile",
                                   return_value={"shared_memory_account": "ffffffffffffffff"}):
                result = relay.send_all(5.0, first=self.key)
            self.assertIn("not the pinned ffffffffffffffff", result["error"])
            self.assertFalse(os.path.exists(relay.claim_path(self.key)))
            self.assertEqual([p for p in server.paths() if p != "/relay/claims/redeem"], [])
            with mock.patch.object(relay.sm.kit_config, "user_level_profile",
                                   return_value={"shared_memory_account": "0123456789ABCDEF"}):
                os.remove(relay.side_file(self.key, "claim-tried.json"))
                self.assertIsNone(relay.send_all(5.0, first=self.key)["error"])
        finally:
            server.close()

    def test_rejected_claim_token_is_forgotten(self):
        server = FakeServer(upload_status=401)
        try:
            self.queue(server)
            result = relay.send_all(5.0, first=self.key)
            self.assertIn("HTTP 401", result["error"])
            self.assertFalse(os.path.exists(relay.claim_path(self.key)))
            self.assertTrue(self.outbox())
        finally:
            server.close()

    def test_a_real_token_wins_over_the_claim(self):
        server = FakeServer()
        try:
            os.environ["SABRY_KIT_SHARED_MEMORY_TOKEN"] = TOKEN
            self.queue(server)
            relay.send_all(5.0, first=self.key)
            self.assertNotIn("/relay/claims/redeem", server.paths())
            self.assertIn("Bearer " + TOKEN, {call[2] for call in server.calls})
        finally:
            server.close()

    def test_claim_token_is_redacted(self):
        clean, found = relay.redact("token smr_" + "Cd3_" * 10 + "xyz")
        self.assertEqual(found, 1)
        self.assertNotIn("smr_Cd3_", clean)


if __name__ == "__main__":
    unittest.main()
