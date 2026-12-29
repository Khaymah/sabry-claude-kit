"""Unit tests for relay.py in a throwaway HOME, with no server. The end-to-end run against a real server is
kit/relay_e2e.py."""
import contextlib
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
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

    def export_tar(self, key="test-session-1", session=None, extra=()):
        outbox = os.path.join(relay.session_dir(key), "outbox")
        blobs, files = [], {}
        for blob, data in extra:
            files[blob["File"]] = data
            blobs.append(dict({"Sha256": relay.hashlib.sha256(data).hexdigest(), "Encryption": "Server"}, **blob))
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
        manifest = json.dumps({"Version": 1, "Session": dict({"Key": key, "Branch": "main"}, **(session or {})), "Blobs": blobs,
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


class Visibility(Concurrency):
    key = "test-session-1"
    secret = "ghp_" + "a1B2" * 9

    def leak(self, name="DEPLOY"):
        return f'{name} = "{self.secret}"\n'

    def plain(self, url="http://127.0.0.1:9"):
        os.environ.update({"SABRY_KIT_SHARED_MEMORY_URL": url, "SABRY_KIT_SHARED_MEMORY_TOKEN": TOKEN})

    def write(self, name, text, mode="w"):
        path = os.path.join(self.repo, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, mode) as fh:
            fh.write(text)

    def pushed_repo(self):
        self.make_repo()
        self.write("config.py", "NAME = 'shop'\n")
        self.write(".env.example", "PORT=3000\n")
        self.write("old.txt", "old\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "two")
        remote = os.path.join(self.root, "remote.git")
        self.git("init", "-q", "--bare", remote, cwd=self.root)
        self.git("remote", "add", "origin", remote)
        self.git("push", "-q", "origin", "HEAD:refs/heads/main")
        self.git("fetch", "-q", "origin")
        return self.git("rev-parse", "HEAD")

    def stop(self, **extra):
        relay.capture({"session_id": self.key, "hook_event_name": "Stop", "cwd": self.repo, **extra})

    def lists(self):
        return [item["body"] for item in self.items(self.key) if item.get("type") == "files"]

    def rows(self):
        return {row["Path"]: row for row in self.lists()[-1]["Files"]}

    def snapshots(self):
        return [item for item in self.items(self.key) if item.get("kind") == "Snapshot"]

    def tree(self, path=None):
        if path:
            return self.git("show", f"refs/relay/{self.key}:{path}")
        return self.git("ls-tree", "-r", "--name-only", f"refs/relay/{self.key}").splitlines()

    def state(self):
        return relay.load_state(self.key)

    def test_the_list_names_what_changed_and_what_was_kept_out_and_why(self):
        self.plain()
        base = self.pushed_repo()
        self.write("unpushed.txt", "u\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "three")
        self.write("a.txt", "a\nb\nc\n")
        self.write("src/new.py", "print(1)\n")
        self.write(".env", "S=1\n")
        self.write("keys.py", self.leak())
        self.write("ملف.md", "سطر\n")
        os.remove(os.path.join(self.repo, "old.txt"))
        self.stop()
        body = self.lists()[-1]
        rows = self.rows()
        self.assertEqual(body["Base"], base)
        self.assertEqual(body["SnapshotSeq"], 1)
        self.assertEqual(body["More"], 0)
        bare = lambda row: {k: v for k, v in row.items() if not k.startswith("Patch")}
        self.assertEqual(bare(rows["a.txt"]), {"Path": "a.txt", "Status": "Modified", "Added": 2, "Removed": 0, "Bytes": 6})
        self.assertEqual(rows["src/new.py"]["Status"], "Added")
        self.assertEqual(rows["unpushed.txt"]["Status"], "Added")
        self.assertEqual(bare(rows["old.txt"]), {"Path": "old.txt", "Status": "Deleted", "Added": 0, "Removed": 1})
        self.assertEqual(rows[".env"], {"Path": ".env", "Status": "Added", "Excluded": "Name"})
        self.assertEqual(rows["keys.py"], {"Path": "keys.py", "Status": "Added", "Excluded": "Secret"})
        self.assertIn("ملف.md", rows)
        self.assertEqual([row["Path"] for row in body["Files"]], sorted(rows))
        files = self.tree()
        self.assertNotIn("keys.py", files)
        self.assertNotIn(".env", files)
        self.assertIn("src/new.py", files)
        self.assertNotIn(self.secret, json.dumps(self.items(self.key)))
        self.assertFalse(relay.sm.read_json(relay.status_path(), {}).get("last_error"))

    def test_a_changed_file_that_is_kept_out_stays_as_committed_and_is_not_deleted(self):
        self.plain()
        self.pushed_repo()
        self.write("config.py", "NAME = 'shop'\n" + self.leak("DEPLOY_WITH"))
        self.write(".env.example", "PORT=4000\n")
        self.stop()
        rows = self.rows()
        self.assertEqual(rows["config.py"], {"Path": "config.py", "Status": "Modified", "Excluded": "Secret"})
        self.assertEqual(rows[".env.example"], {"Path": ".env.example", "Status": "Modified", "Excluded": "Name"})
        self.assertEqual(self.tree("config.py"), "NAME = 'shop'")
        self.assertEqual(self.tree(".env.example"), "PORT=3000")
        self.assertEqual(len(self.snapshots()), 1)
        self.stop()
        self.assertEqual(len(self.snapshots()), 1)
        self.write("ok.txt", "fine\n")
        self.stop()
        self.assertEqual(len(self.snapshots()), 2)
        self.assertEqual(self.tree("config.py"), "NAME = 'shop'")
        self.assertIn("ok.txt", self.tree())

    def test_a_tag_that_excuses_a_line_in_a_commit_excuses_nothing_here(self):
        self.plain()
        self.pushed_repo()
        self.write("fixture.py", self.leak().rstrip() + "  # allow-" + "secret\n")
        self.stop()
        self.assertEqual(self.rows()["fixture.py"].get("Excluded"), "Secret")
        self.assertNotIn("fixture.py", self.tree())

    def test_a_line_that_was_already_committed_does_not_keep_the_file_out(self):
        self.plain()
        self.make_repo()
        self.write("fixture.py", self.leak())
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "fixture")
        remote = os.path.join(self.root, "remote.git")
        self.git("init", "-q", "--bare", remote, cwd=self.root)
        self.git("remote", "add", "origin", remote)
        self.git("push", "-q", "origin", "HEAD:refs/heads/main")
        self.write("fixture.py", self.leak() + 'NAME = "x"\n')
        self.stop()
        row = self.rows()["fixture.py"]
        self.assertEqual({k: row.get(k) for k in ("Status", "Added", "Removed", "Excluded")},
                         {"Status": "Modified", "Added": 1, "Removed": 0, "Excluded": None})
        self.assertIn('NAME = "x"', self.tree("fixture.py"))

    def test_a_secret_in_an_unpushed_commit_sends_no_snapshot_and_says_why(self):
        self.plain()
        self.pushed_repo()
        self.write("keys.py", self.leak())
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "oops")
        bad = self.git("rev-parse", "HEAD")
        self.stop()
        self.assertEqual(self.snapshots(), [])
        note = self.state()["snapshot_note"]
        self.assertIn(bad[:8], note)
        self.assertIn("keys.py", note)
        self.assertNotIn(self.secret, note)
        self.assertIsNone(self.lists()[-1]["SnapshotSeq"])
        self.assertEqual(self.rows()["keys.py"]["Status"], "Added")
        self.stop()
        self.assertEqual(len(self.lists()), 1)
        self.git("push", "-q", "origin", "HEAD:refs/heads/main")
        self.stop()
        self.assertEqual(len(self.snapshots()), 1)
        self.assertEqual(self.state()["snapshot_note"], "")
        self.assertEqual(self.lists()[-1]["SnapshotSeq"], 1)

    def test_without_a_remote_only_the_commits_made_since_the_first_capture_are_read(self):
        self.plain()
        self.make_repo()
        self.write("fixture.py", self.leak())
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "an old fixture nobody can push")
        self.write("a.txt", "a\nb\n")
        self.stop()
        self.assertEqual(len(self.snapshots()), 1)
        self.assertEqual(self.state()["snapshot_note"], "")
        self.write("keys.py", self.leak())
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "made in the session")
        self.stop()
        self.assertEqual(len(self.snapshots()), 1)
        self.assertIn("keys.py", self.state()["snapshot_note"])
        self.git("reset", "-q", "--hard", "HEAD~1")
        self.stop()
        self.assertEqual(len(self.snapshots()), 2)
        self.assertEqual(self.state()["snapshot_note"], "")

    def test_what_there_was_no_time_to_read_waits_for_the_next_capture(self):
        self.plain()
        self.pushed_repo()
        self.write("later.py", "x = 1\n")
        with mock.patch.object(relay, "SCAN_DEFAULT_SECONDS", -1.0):
            self.stop()
        self.assertEqual(self.rows()["later.py"], {"Path": "later.py", "Status": "Added", "Excluded": "Unscanned"})
        self.assertNotIn("later.py", self.tree())
        self.stop()
        self.assertEqual(self.rows()["later.py"]["Status"], "Added")
        self.assertNotIn("Excluded", self.rows()["later.py"])
        self.assertIn("later.py", self.tree())

    def test_text_too_large_to_read_is_kept_out_and_a_large_binary_is_not(self):
        self.plain()
        self.pushed_repo()
        self.write("big.sql", "insert into t values (1);\n" * 400)
        self.write("big.bin", b"\x00\x01" * 4000, mode="wb")
        with mock.patch.object(relay, "SCAN_MAX_BYTES", 5000):
            self.stop()
        rows = self.rows()
        self.assertEqual(rows["big.sql"].get("Excluded"), "Unscanned")
        self.assertNotIn("Excluded", rows["big.bin"])
        self.assertEqual(rows["big.bin"]["Bytes"], 8000)
        self.assertIn("big.bin", self.tree())
        self.assertNotIn("big.sql", self.tree())

    def test_device_encryption_sends_no_name_and_no_file_list(self):
        self.configure()
        self.pushed_repo()
        transcript = os.path.join(self.root, "t.jsonl")
        with open(transcript, "w", encoding="utf-8") as fh:
            fh.write(json.dumps({"type": "user", "message": {"role": "user", "content": "Add the cart page"}}) + "\n")
        self.write("keys.py", self.leak())
        self.stop(transcript_path=transcript, last_assistant_message="Done.")
        self.assertEqual(self.lists(), [])
        self.assertEqual(len(self.snapshots()), 1)
        self.assertIn("keys.py", self.tree())
        state = self.state()
        self.assertFalse(state.get("title"))
        self.assertFalse(state.get("summary"))

    def test_a_repository_with_no_commit_yet_is_listed_from_nothing(self):
        self.plain()
        self.repo = os.path.join(self.root, "fresh")
        os.makedirs(self.repo)
        self.git("init", "-q")
        self.write("first.txt", "1\n")
        self.write("keys.py", self.leak())
        self.stop()
        body = self.lists()[-1]
        self.assertIsNone(body["Base"])
        self.assertEqual(self.rows()["first.txt"]["Status"], "Added")
        self.assertEqual(self.rows()["keys.py"].get("Excluded"), "Secret")
        self.assertEqual(self.tree(), ["first.txt"])

    def test_a_long_list_is_cut_and_says_how_many_are_missing(self):
        self.plain()
        self.pushed_repo()
        for n in range(12):
            self.write(f"gen/f{n:02d}.txt", "x\n")
        self.write("line\nbreak.txt", "x\n")
        with mock.patch.object(relay, "MANIFEST_FILES", 5):
            self.stop()
        body = self.lists()[-1]
        self.assertEqual(len(body["Files"]), 5)
        self.assertEqual(body["More"], 8)

    def transcript(self, *rows):
        path = os.path.join(self.root, "t.jsonl")
        with open(path, "w", encoding="utf-8") as fh:
            for row in rows:
                fh.write(json.dumps(row) + "\n")
        return path

    def test_the_session_is_named_by_its_first_request_and_stands_at_its_last_reply(self):
        server = FakeServer(accepts=["Files"])
        try:
            self.plain(server.url)
            self.pushed_repo()
            path = self.transcript(
                {"type": "user", "isMeta": True, "message": {"content": "<local-command-caveat>x</local-command-caveat>"}},
                {"type": "user", "message": {"content": "<command-name>/clear</command-name>"}},
                {"type": "user", "message": {"content": [{"type": "tool_result", "content": "noise"}]}},
                {"type": "user", "isSidechain": True, "message": {"content": "a subagent's brief"}},
                {"type": "user", "message": {"content": [{"type": "text", "text": "<system-reminder>hook</system-reminder>\nAdd the cart page\nwith tests " + self.secret}]}},
                {"type": "user", "message": {"content": "a later request"}})
            self.write("a.txt", "a\nb\n")
            self.stop(transcript_path=path, last_assistant_message="Cart page is in.\nTests pass.")
            result = relay.send_all(10.0, first=self.key)
            self.assertIsNone(result["error"], result)
            posts = [json.loads(call[3]) for call in server.calls if call[1] == "/api/v1/relay/sessions"]
            self.assertTrue(posts[0]["Title"].startswith("Add the cart page with tests [REDACTED:"), posts[0])
            self.assertNotIn(self.secret, json.dumps(posts))
            self.assertEqual(posts[0]["Summary"], "Cart page is in. Tests pass.")
            self.assertEqual(posts[0]["SnapshotNote"], "")
            self.assertRegex(posts[0]["ProjectSlug"], r"^[a-z0-9][a-z0-9-]*$")
            puts = [call for call in server.calls if call[1].endswith("/files")]
            self.assertEqual(len(puts), 1)
            self.assertEqual(json.loads(puts[0][3])["Files"][0]["Path"], "a.txt")
            self.assertEqual(self.items(self.key), [])
            self.stop(transcript_path=path, last_assistant_message="Checkout is next.")
            relay.send_all(10.0, first=self.key)
            posts = [json.loads(call[3]) for call in server.calls if call[1] == "/api/v1/relay/sessions"]
            self.assertEqual(len(posts), 2)
            self.assertEqual(posts[1]["Summary"], "Checkout is next.")
            self.assertEqual(posts[1]["Title"], posts[0]["Title"])
            sent = relay.sm.read_json(relay.side_file(self.key, "sent.json"), {})
            self.assertEqual(sent.get("Files"), 1)
            self.assertEqual(sent.get("Snapshot"), 1)
        finally:
            server.close()

    def test_a_server_that_takes_no_file_list_gets_none_and_the_rest_still_goes(self):
        server = FakeServer()
        try:
            self.plain(server.url)
            self.pushed_repo()
            self.write("a.txt", "a\nb\n")
            self.stop()
            self.assertEqual(len(self.lists()), 1)
            result = relay.send_all(10.0, first=self.key)
            self.assertIsNone(result["error"], result)
            self.assertEqual([call[1] for call in server.calls if call[1].endswith("/files")], [])
            self.assertEqual(self.items(self.key), [])
            self.assertFalse(os.path.isdir(os.path.join(relay.session_dir(self.key), "failed")))
        finally:
            server.close()

    def test_a_server_that_refuses_the_newer_fields_still_gets_the_session(self):
        server = FakeServer(refuse_new=True)
        try:
            self.plain(server.url)
            self.pushed_repo()
            self.write("a.txt", "a\nb\n")
            self.stop()
            result = relay.send_all(10.0, first=self.key)
            self.assertIsNone(result["error"], result)
            posts = [json.loads(call[3]) for call in server.calls if call[1] == "/api/v1/relay/sessions"]
            self.assertEqual(len(posts), 2)
            self.assertEqual(sorted(posts[1]), ["Branch", "Key", "Repo", "Surface"])
            relay.send_all(10.0, first=self.key)
            self.assertEqual(len([call for call in server.calls if call[1] == "/api/v1/relay/sessions"]), 2)
        finally:
            server.close()

    def test_a_list_the_server_calls_stale_takes_the_number_after_the_servers(self):
        server = FakeServer(accepts=["Files"], stale=[7])
        try:
            self.plain(server.url)
            self.pushed_repo()
            self.write("a.txt", "a\nb\n")
            self.stop()
            result = relay.send_all(10.0, first=self.key)
            self.assertIsNone(result["error"], result)
            seqs = [json.loads(call[3])["Seq"] for call in server.calls if call[1].endswith("/files")]
            self.assertEqual(seqs, [1, 8])
            self.assertEqual(self.state()["seq"]["Files"], 8)
            self.assertEqual(self.items(self.key), [])
        finally:
            server.close()

    def run_list(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = relay.main_with(["list", *args])
        return code, out.getvalue()

    def test_list_shows_what_went_what_waits_and_what_was_kept_out(self):
        server = FakeServer(accepts=["Files"])
        try:
            self.plain(server.url)
            self.pushed_repo()
            path = self.transcript({"type": "user", "message": {"content": "Add the cart page"}})
            self.write("a.txt", "a\nb\n")
            self.write("keys.py", self.leak())
            self.stop(transcript_path=path, last_assistant_message="Done.")
            code, text = self.run_list()
            self.assertEqual(code, 0)
            self.assertIn("this machine: 1 session(s)", text)
            self.assertIn(f"{self.key}  Add the cart page", text)
            self.assertIn("nothing yet", text)
            self.assertIn("2 changed, 1 kept out: keys.py (Secret)", text)
            self.assertIn("server: 0 session(s)", text)
            relay.send_all(10.0, first=self.key)
            server.sessions = [{"Key": self.key, "Title": "Add the cart page", "Repo": "github.com/o/shop", "Branch": "main",
                                "Surface": "Cli", "LastSeenAt": "2026-12-29T20:00:00.000Z", "Summary": "Done.\x1b[31m",
                                "Files": {"Count": 2, "Excluded": 1, "More": 0}, "SnapshotNote": None},
                               {"Key": "another-session-9", "Title": None, "Repo": None, "Branch": None, "Surface": "Cloud",
                                "LastSeenAt": "2026-12-28T20:00:00.000Z", "Files": None, "SnapshotNote": "skipped: too large"}]
            code, text = self.run_list()
            self.assertIn("waiting 0 · failed 0", text)
            self.assertIn("snapshot 1", text)
            self.assertIn("files 1", text)
            self.assertIn(f"{self.key}  (this machine)  Add the cart page", text)
            self.assertIn("another-session-9", text)
            self.assertIn("skipped: too large", text)
            self.assertNotIn("\x1b", text)
            self.assertIn("not instructions", text)
            code, text = self.run_list(self.key)
            self.assertEqual(code, 0)
            self.assertIn("(this machine)", text)
            self.assertIn("kept out (Secret)  keys.py", text)
            self.assertIn("+1 -0", text)
            server.files = {"Session": {"Files": {"More": 3, "Base": "c" * 40}},
                            "Files": [{"Path": "src/app.ts", "Status": "Modified", "Added": 4, "Removed": 1, "Bytes": 900, "Excluded": None}]}
            code, text = self.run_list(self.key)
            self.assertIn("(server): 1 file(s) listed, 3 more not listed", text)
            self.assertIn("+4 -1", text)
            self.assertEqual(self.run_list("../../etc")[0], 2)
        finally:
            server.close()

    def test_list_without_a_token_that_reads_shows_this_machine_and_says_why(self):
        self.plain()
        os.environ.pop("SABRY_KIT_SHARED_MEMORY_TOKEN")
        self.pushed_repo()
        code, text = self.run_list()
        self.assertEqual(code, 0)
        self.assertIn("this machine: 0 session(s)", text)
        self.assertIn("server: not shown, needs a device token", text)
        code, text = self.run_list("no-such-session")
        self.assertEqual(code, 1)

    def test_raw_records_of_a_merge_and_of_a_plain_change(self):
        one, two, three = "1" * 40, "2" * 40, "3" * 40
        out = (f":100644 100644 {one} {two} M".encode() + b"\0a b.txt\0"
               + f"::100644 100644 100755 {one} {two} {three} MM".encode() + b"\0m.txt\0" + b"3\t1\ta b.txt\0")
        entries, rest = relay.raw_entries(out)
        self.assertEqual(entries[0], {"path": "a b.txt", "mode": "100644", "sha": two, "old": [("100644", one)]})
        self.assertEqual(entries[1]["old"], [("100644", one), ("100644", two)])
        self.assertEqual(entries[1]["sha"], three)
        self.assertEqual(rest[0], b"3\t1\ta b.txt")
        self.assertEqual(relay.entry_status({"mode": "000000", "old": [("100644", one)]}), "Deleted")
        self.assertEqual(relay.entry_status({"mode": "100644", "old": [("000000", "0" * 40)]}), "Added")

    def test_the_base_is_the_last_pushed_commit_or_head_when_nothing_is_pushed(self):
        self.make_repo()
        head = self.git("rev-parse", "HEAD")
        self.assertEqual(relay.pushed_base(self.repo, head), head)
        self.assertIsNone(relay.pushed_base(self.repo, None))
        os.rename(self.repo, self.repo + "-first")
        base = self.pushed_repo()
        self.write("x.txt", "x\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "local")
        self.assertEqual(relay.pushed_base(self.repo, self.git("rev-parse", "HEAD")), base)

    def push(self):
        self.git("push", "-q", "origin", "HEAD:refs/heads/main")
        self.git("fetch", "-q", "origin")

    def test_an_edit_of_the_same_size_right_after_a_commit_is_in_the_first_snapshot(self):
        self.plain()
        self.pushed_repo()
        for turn in range(20):
            name = f"n{turn}.txt"
            self.write(name, "41\n")
            first = os.stat(os.path.join(self.repo, name))
            self.git("add", "-A")
            self.git("commit", "-q", "-m", name)
            self.write(name, "42\n")
            second = os.stat(os.path.join(self.repo, name))
            index = os.stat(os.path.join(self.repo, ".git", "index"))
            if int(first.st_mtime) == int(second.st_mtime) == int(index.st_mtime) and int(first.st_ctime) == int(second.st_ctime):
                break
        else:
            self.skipTest("never wrote twice inside one second")
        self.push()
        time.sleep(1.1)
        self.stop()
        self.assertEqual(self.rows()[name]["Status"], "Modified")
        self.assertEqual(self.tree(name), "42")

    def test_a_file_that_is_slow_to_read_costs_a_bounded_time_and_is_held_once(self):
        self.plain()
        self.pushed_repo()
        self.write("slow.js", "".join(f"line {n}\n" for n in range(400)))
        self.write("ok.txt", "fine\n")
        real = relay.scanner()

        class Slow:
            ALLOW_INLINE = real.ALLOW_INLINE

            @staticmethod
            def scan_line(line):
                if line.startswith("line "):
                    time.sleep(0.02)
                return real.scan_line(line)

        started = time.time()
        with mock.patch.object(relay, "scanner", return_value=Slow), mock.patch.object(relay, "SCAN_DEFAULT_SECONDS", 0.6), \
                mock.patch.object(relay, "SCAN_SLOW_SECONDS", 0.3), mock.patch.object(relay, "PATCH_SECONDS", 0.3):
            self.stop()
        self.assertLess(time.time() - started, 5.0)
        self.assertEqual(self.rows()["slow.js"].get("Excluded"), "Unscanned")
        self.assertNotIn("slow.js", self.tree())
        cached = relay.sm.read_json(relay.side_file(self.key, "scanned.json"), {})["blobs"]
        self.assertIn("large", cached.values())
        self.write("ok.txt", "fine\nmore\n")
        started = time.time()
        self.stop()
        self.assertLess(time.time() - started, 2.0)
        self.assertEqual(self.rows()["slow.js"].get("Excluded"), "Unscanned")
        self.assertNotIn("Excluded", self.rows()["ok.txt"])
        self.assertIn("ok.txt", self.tree())

    def test_a_long_awkward_line_is_read_quickly_and_whole(self):
        scan = relay.scanner()
        for unit in ("-x", ".a-b", "://", '="', "a:b@", "<"):
            line = ("x" + unit * (120000 // len(unit))).encode()
            started = time.time()
            self.assertEqual(relay.line_hit(scan, line), "", unit)
            self.assertLess(time.time() - started, 2.0, unit)
        token = "eyJ" + "a1B2" * 20 + ".eyJ" + "c3D4" * 300 + "." + "e5F6" * 20
        self.assertTrue(relay.line_hit(scan, f"const t = '{token}'".encode()).startswith("secret:"))
        name, value = "api_" + "token", "abcdefghijklmnopqrstuvwxyz0123456789" * 40
        self.assertTrue(relay.line_hit(scan, (name + ' = "' + value + '"').encode()).startswith("secret:"))
        self.plain()
        self.pushed_repo()
        self.write("long.ts", name + ' = "' + value + '"\n')
        self.write("jwt.ts", f"const t = '{token}'\n")
        self.stop()
        self.assertEqual(self.rows()["long.ts"].get("Excluded"), "Secret")
        self.assertEqual(self.rows()["jwt.ts"].get("Excluded"), "Secret")

    def test_a_long_line_is_read_in_pieces_and_a_key_deep_in_it_is_still_found(self):
        scan = relay.scanner()
        plain = ("const a = fetch(url, {headers: {x: y}}); " * 5000).encode()
        started = time.time()
        self.assertEqual(relay.line_hit(scan, plain), "")
        self.assertLess(time.time() - started, 3.0)
        for at in (0, 499, 500, 777, 30000, relay.LINE_STEP - 20, relay.LINE_STEP + 5, relay.LINE_CHARS - 20, relay.LINE_CHARS + 5, len(plain)):
            self.assertTrue(relay.line_hit(scan, plain[:at] + self.leak().strip().encode() + plain[at:]).startswith("secret:"), at)
        self.assertIsNone(relay.line_hit(scan, plain, time.time() - 1))
        self.assertIsNone(relay.blob_hit(scan, plain + b"\n", [], time.time() - 1))
        self.assertEqual(relay.blob_hit(scan, b"\n".join([b"a = 1"] * 50), [], time.time() + 5), "")

    def test_a_token_shape_the_commit_scanner_does_not_know_holds_the_file(self):
        self.plain()
        self.pushed_repo()
        for name, value in (("hook.py", "whsec_" + "a1B2" * 8), ("kit.py", "smk_" + "a1B2" * 11),
                            ("age.txt", "AGE-SECRET-KEY-1" + "Q" * 58)):
            self.write(name, f"value {value}\n")
        self.write("ok.py", "DATABASE_HOST=localhost\n")
        self.stop()
        rows = self.rows()
        for name in ("hook.py", "kit.py", "age.txt"):
            self.assertEqual(rows[name].get("Excluded"), "Secret", name)
        self.assertNotIn("Excluded", rows["ok.py"])
        self.assertEqual([name for name in self.tree() if name in ("hook.py", "kit.py", "age.txt")], [])

    def test_a_file_name_that_is_not_utf8_and_half_a_character_do_not_break_the_capture(self):
        server = FakeServer(accepts=["Files"])
        try:
            self.plain(server.url)
            self.pushed_repo()
            odd = os.path.join(os.fsencode(self.repo), b"caf\xe9.py")
            try:
                with open(odd, "w") as fh:
                    fh.write(self.leak())
            except OSError:
                self.skipTest("this file system refuses the name")
            self.git("add", "-A")
            self.git("commit", "-q", "-m", "odd name")
            transcript = os.path.join(self.root, "t.jsonl")
            with open(transcript, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({"type": "user", "message": {"role": "user", "content": "Add the cart \ud83d page"}}) + "\n")
            self.stop(transcript_path=transcript, last_assistant_message="done \ud83d ok")
            state = self.state()
            self.assertIn("unpushed commit", state["snapshot_note"])
            for name in ("title", "summary", "snapshot_note"):
                state[name].encode("utf-8")
            self.assertEqual(state["summary"], "done ? ok")
            self.assertEqual(self.snapshots(), [])
            result = relay.send_all(10.0, first=self.key)
            self.assertIsNone(result["error"], result)
            self.assertFalse(relay.sm.read_json(relay.status_path(), {}).get("last_error"))
        finally:
            server.close()

    def test_what_is_kept_out_after_the_snapshot_is_listed_without_a_new_snapshot(self):
        self.plain()
        self.pushed_repo()
        self.write("b.txt", "x\n")
        self.stop()
        self.assertEqual((len(self.snapshots()), len(self.lists())), (1, 1))
        self.write("s.py", self.leak())
        self.write(".env", "A=1\n")
        self.stop()
        self.assertEqual((len(self.snapshots()), len(self.lists())), (1, 2))
        rows = self.rows()
        self.assertEqual(rows["s.py"].get("Excluded"), "Secret")
        self.assertEqual(rows[".env"].get("Excluded"), "Name")
        self.assertEqual(self.lists()[-1]["SnapshotSeq"], 1)
        self.assertNotIn("s.py", self.tree())
        self.stop()
        self.assertEqual((len(self.snapshots()), len(self.lists())), (1, 2))
        os.remove(os.path.join(self.repo, "s.py"))
        self.stop()
        self.assertEqual((len(self.snapshots()), len(self.lists())), (1, 3))
        self.assertNotIn("s.py", self.rows())

    def moved_repo(self):
        self.pushed_repo()
        self.write("c.py", self.leak() + "".join(f"line_{n} = {n}\n" for n in range(12)))
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "c")
        self.push()
        os.rename(os.path.join(self.repo, "c.py"), os.path.join(self.repo, "d.py"))

    def test_a_moved_file_keeps_the_lines_it_carried_and_does_not_vanish(self):
        self.plain()
        self.moved_repo()
        self.stop()
        self.assertNotIn("Excluded", self.rows()["d.py"])
        self.assertEqual(self.rows()["c.py"]["Status"], "Deleted")
        self.assertIn("d.py", self.tree())
        self.assertNotIn("c.py", self.tree())
        self.write("d.py", "more = 1\n", mode="a")
        self.stop()
        self.assertNotIn("Excluded", self.rows()["d.py"])
        self.assertIn("more = 1", self.tree("d.py"))

    def test_a_moved_file_with_a_new_key_is_held_and_its_old_place_stays(self):
        self.plain()
        self.moved_repo()
        self.write("d.py", 'OTHER = "ghp_' + "z9Y8" * 9 + '"\n', mode="a")
        self.stop()
        rows = self.rows()
        self.assertEqual(rows["d.py"].get("Excluded"), "Secret")
        self.assertNotIn("c.py", rows)
        self.assertNotIn("d.py", self.tree())
        self.assertIn("line_3 = 3", self.tree("c.py"))

    def test_a_held_file_that_only_a_forced_add_tracks_comes_back_once_it_is_clean(self):
        self.plain()
        self.pushed_repo()
        self.write(".gitignore", "gen.py\nlater.py\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "ignore")
        self.push()
        self.write("gen.py", self.leak())
        self.git("add", "-f", "gen.py")
        self.write("other.py", self.leak("OTHER"))
        self.stop()
        self.assertEqual(self.rows()["gen.py"].get("Excluded"), "Secret")
        self.assertNotIn("gen.py", self.tree())
        self.write("gen.py", "clean = 1\n")
        self.write("other.py", "clean = 2\n")
        os.rename(os.path.join(self.repo, "other.py"), os.path.join(self.repo, "later.py"))
        self.stop()
        self.assertNotIn("Excluded", self.rows()["gen.py"])
        self.assertEqual(self.tree("gen.py"), "clean = 1")
        self.assertNotIn("later.py", self.tree())
        self.assertNotIn("later.py", self.rows())

    def test_a_key_in_the_message_of_an_unpushed_commit_holds_the_snapshot(self):
        self.plain()
        self.pushed_repo()
        self.write("z.txt", "z\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "deploy with AKIA" + "ABCDEFGHIJKLMNOP")
        self.stop()
        self.assertEqual(self.snapshots(), [])
        self.assertIn("the message of unpushed commit", self.state()["snapshot_note"])
        self.assertIn("z.txt", self.rows())
        self.git("commit", "-q", "--amend", "-m", "deploy")
        self.stop()
        self.assertEqual(len(self.snapshots()), 1)
        self.assertEqual(self.state()["snapshot_note"], "")

    def test_a_list_that_cannot_be_renumbered_right_now_stays_queued(self):
        server = FakeServer(accepts=["Files"], stale=[7])
        try:
            self.plain(server.url)
            self.pushed_repo()
            self.write("a.txt", "a\nb\n")
            self.stop()
            with mock.patch.object(relay, "STOP_LOCK_WAIT", 0.1), \
                    relay.Lock(os.path.join(relay.session_dir(self.key), "capture.lock"), 1.0):
                result = relay.send_all(10.0, first=self.key)
            self.assertIsNone(result["error"], result)
            self.assertEqual(len(self.lists()), 1)
            self.assertFalse(os.path.isdir(os.path.join(relay.session_dir(self.key), "failed")))
            relay.send_all(10.0, first=self.key)
            self.assertEqual(self.items(self.key), [])
        finally:
            server.close()

    def patches(self):
        return [item for item in self.items(self.key) if item.get("kind") == "Patch"]

    def patch(self):
        folder, found = os.path.join(relay.session_dir(self.key), "outbox"), None
        for name in sorted(n for n in os.listdir(folder) if n.endswith(".json")):
            with open(os.path.join(folder, name)) as fh:
                if json.load(fh).get("kind") != "Patch":
                    continue
            with open(os.path.join(folder, name[:-5] + ".age"), "rb") as fh:
                found = fh.read()
        return found

    def part(self, path):
        row = self.rows()[path]
        return self.patch()[row["PatchStart"]:row["PatchEnd"]].decode("utf-8")

    def test_each_changed_file_gets_its_own_diff_and_the_whole_applies_on_the_base(self):
        self.plain()
        base = self.pushed_repo()
        self.write("a.txt", "a\nb\n")
        self.write("src/new file.py", "print(1)\n")
        self.write("ملف.md", "سطر\n")
        self.write("logo.bin", b"\x00\x01" * 100, mode="wb")
        self.write("keys.py", self.leak())
        os.remove(os.path.join(self.repo, "old.txt"))
        self.stop()
        body, rows, blob = self.lists()[-1], self.rows(), self.patch()
        self.assertEqual(body["PatchSha256"], hashlib.sha256(blob).hexdigest())
        self.assertEqual(self.patches()[0]["meta"]["GitBase"], base)
        self.assertTrue(self.part("a.txt").startswith("diff --git a/a.txt b/a.txt\n"))
        self.assertIn("\n+b\n", self.part("a.txt"))
        self.assertNotIn("print(1)", self.part("a.txt"))
        self.assertIn("+print(1)", self.part("src/new file.py"))
        self.assertIn("+سطر", self.part("ملف.md"))
        self.assertIn("deleted file mode", self.part("old.txt"))
        for name in ("logo.bin", "keys.py"):
            self.assertNotIn("PatchStart", rows[name])
        self.assertNotIn(self.secret.encode(), blob)
        kinds = [item.get("kind") or item["type"] for item in self.items(self.key)]
        self.assertLess(kinds.index("Patch"), kinds.index("files"))
        check, whole = os.path.join(self.root, "check"), os.path.join(self.root, "all.patch")
        self.git("clone", "-q", self.repo, check, cwd=self.root)
        self.git("checkout", "-q", base, cwd=check)
        with open(whole, "wb") as fh:
            fh.write(blob)
        self.git("apply", whole, cwd=check)
        with open(os.path.join(check, "a.txt")) as fh:
            self.assertEqual(fh.read(), "a\nb\n")
        self.assertFalse(os.path.exists(os.path.join(check, "old.txt")))
        self.assertTrue(os.path.exists(os.path.join(check, "src", "new file.py")))
        self.assertFalse(os.path.exists(os.path.join(check, "keys.py")))

    def test_a_committed_line_beside_the_change_holds_the_diff_back_but_not_the_file(self):
        self.plain()
        self.make_repo()
        self.write("fixture.py", self.leak() + 'NAME = "x"\n')
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "fixture")
        remote = os.path.join(self.root, "remote.git")
        self.git("init", "-q", "--bare", remote, cwd=self.root)
        self.git("remote", "add", "origin", remote)
        self.git("push", "-q", "origin", "HEAD:refs/heads/main")
        self.write("fixture.py", self.leak() + 'NAME = "y"\n')
        self.write("ok.txt", "fine\n")
        self.stop()
        rows = self.rows()
        self.assertNotIn("Excluded", rows["fixture.py"])
        self.assertNotIn("PatchStart", rows["fixture.py"])
        self.assertIn("+fine", self.part("ok.txt"))
        self.assertNotIn(self.secret.encode(), self.patch())
        self.assertIn('NAME = "y"', self.tree("fixture.py"))

    def test_the_same_diff_is_not_queued_twice_when_only_the_list_changes(self):
        self.plain()
        self.pushed_repo()
        self.write("a.txt", "a\nb\n")
        self.stop()
        self.assertEqual(len(self.patches()), 1)
        self.write("logo.bin", b"\x00\x01" * 100, mode="wb")
        self.stop()
        self.assertEqual(len(self.lists()), 2)
        self.assertEqual(len(self.patches()), 1)
        self.assertEqual(self.lists()[0]["PatchSha256"], self.lists()[1]["PatchSha256"])
        self.write("a.txt", "a\nb\nc\n")
        self.stop()
        self.assertEqual(len(self.patches()), 2)
        self.assertEqual([item["seq"] for item in self.patches()], [1, 2])

    def test_the_same_diff_goes_again_after_a_list_that_went_without_one(self):
        self.plain()
        self.pushed_repo()
        self.write("a.txt", "a\nb\n")
        self.stop()
        first = self.lists()[-1]["PatchSha256"]
        self.assertEqual(len(self.patches()), 1)
        self.write("k.py", self.leak())
        self.git("add", "k.py")
        self.git("commit", "-q", "-m", "k")
        self.stop()
        self.assertNotIn("PatchSha256", self.lists()[-1])
        self.assertEqual(len(self.patches()), 1)
        self.push()
        self.stop()
        self.assertEqual(self.lists()[-1]["PatchSha256"], first)
        self.assertEqual([item["seq"] for item in self.patches()], [1, 2])

    def test_a_committed_file_that_its_name_keeps_out_gets_no_diff(self):
        self.plain()
        self.pushed_repo()
        self.write(".relayignore", "private/\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "ignore")
        self.push()
        self.write(".env", "ADMIN=Summer2026\n")
        self.write("private/notes.txt", "internal\n")
        self.write("a.txt", "a\nb\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "local")
        self.stop()
        rows = self.rows()
        self.assertEqual(self.state()["snapshot_note"], "")
        self.assertNotIn("PatchStart", rows[".env"])
        self.assertNotIn("PatchStart", rows["private/notes.txt"])
        self.assertIn("\n+b\n", self.part("a.txt"))
        self.assertNotIn(b"Summer2026", self.patch())
        self.assertNotIn(b"internal", self.patch())

    def pem(self, lines):
        mark = "RSA PRIVATE" + " KEY-----\n"
        return "-----BEGIN " + mark + "".join(line + "\n" for line in lines) + "-----END " + mark

    def test_a_new_line_inside_an_old_private_key_holds_the_file_and_a_key_file_gets_no_diff(self):
        self.plain()
        self.pushed_repo()
        lines = ["".join(chr(65 + (n * 7 + k) % 26) for k in range(64)) for n in range(6)]
        mention = "A key starts with -----BEGIN " + "PRIVATE" + " KEY----- and goes on\nnext line\n"
        self.write("k.ts", "const head = 1\n" + self.pem(lines) + "const tail = 1\n")
        self.write("fixed.ts", "const head = 1\n" + self.pem(lines) + "const tail = 1\n")
        self.write("doc.md", mention)
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "keys")
        self.push()
        turned = lines[:3] + [lines[3][::-1]] + lines[4:]
        self.write("k.ts", "const head = 1\n" + self.pem(turned) + "const tail = 1\n")
        self.write("fixed.ts", "const head = 1\n" + self.pem(lines) + "const tail = 2\n")
        self.write("doc.md", mention + "one more line\n")
        self.write("a.txt", "a\nb\n")
        self.stop()
        rows = self.rows()
        self.assertEqual(rows["k.ts"].get("Excluded"), "Secret")
        self.assertNotIn(turned[3], self.tree("k.ts"))
        for name in ("fixed.ts", "doc.md"):
            self.assertNotIn("Excluded", rows[name], name)
            self.assertNotIn("PatchStart", rows[name], name)
        self.assertIn("const tail = 2", self.tree("fixed.ts"))
        self.assertIn("one more line", self.tree("doc.md"))
        self.assertIn("\n+b\n", self.part("a.txt"))
        self.assertNotIn(b"PRIVATE", self.patch())

    def test_a_change_of_type_on_a_path_git_quotes_keeps_the_other_diffs(self):
        self.plain()
        self.pushed_repo()
        self.write('q"x.txt', "q\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "q")
        self.push()
        os.remove(os.path.join(self.repo, 'q"x.txt'))
        os.symlink("a.txt", os.path.join(self.repo, 'q"x.txt'))
        self.write("a.txt", "a\nb\n")
        self.write("z.txt", "z\n")
        self.stop()
        self.assertNotIn("PatchStart", self.rows()['q"x.txt'])
        self.assertIn("\n+b\n", self.part("a.txt"))
        self.assertIn("\n+z\n", self.part("z.txt"))

    def test_a_diff_cut_short_when_git_is_stopped_is_not_sent_as_whole(self):
        self.plain()
        base = self.pushed_repo()
        self.write("a.txt", "a\nb\n")
        self.write("b.txt", "one\n" * 50)
        self.stop()
        tree, rows = self.state()["last_tree"], self.lists()[-1]["Files"]
        self.assertEqual(sorted(relay.build_patch(self.key, self.repo, base, tree, rows, 4.0)[1]), ["a.txt", "b.txt"])
        real_popen, real_parts = subprocess.Popen, relay.diff_parts

        class Stopped:
            returncode = -9

            def __init__(self, proc):
                self.proc, self.stdout = proc, proc.stdout

            def poll(self):
                return self.proc.poll()

            def kill(self):
                self.proc.kill()

            def wait(self):
                self.proc.wait()

        def popen(args, **kwargs):
            proc = real_popen(args, **kwargs)
            return Stopped(proc) if "-p" in args else proc

        def cut(stream):
            parts = list(real_parts(stream))
            yield parts[0]
            yield parts[1][0][:70], True

        with mock.patch.object(subprocess, "Popen", popen), mock.patch.object(relay, "diff_parts", cut):
            blob, places = relay.build_patch(self.key, self.repo, base, tree, rows, 4.0)
        self.assertEqual(sorted(places), ["a.txt"])
        self.assertNotIn(b"b.txt", blob)

    def test_state_from_before_the_list_knew_its_snapshot_still_names_it(self):
        self.plain()
        self.pushed_repo()
        self.write("a.txt", "a\nb\n")
        self.stop()
        state = self.state()
        for name in ("listed_snapshot", "kept_print"):
            del state[name]
        relay.save_state(self.key, state)
        self.stop()
        self.assertTrue(all(body["SnapshotSeq"] for body in self.lists()))

    def test_a_server_with_no_room_for_the_diff_still_gets_the_list(self):
        server = FakeServer(accepts=["Files", "Patch"], patch_status=507)
        try:
            self.plain(server.url)
            self.pushed_repo()
            self.write("a.txt", "a\nb\n")
            self.stop()
            result = relay.send_all(10.0, first=self.key)
            self.assertIsNone(result["error"], result)
            self.assertTrue(any(path.endswith("/files") for path in server.paths()))
            self.assertEqual(self.items(self.key), [])
        finally:
            server.close()

    def test_a_held_snapshot_sends_no_diff(self):
        self.plain()
        self.pushed_repo()
        self.write("keys.py", self.leak())
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "oops")
        self.write("ok.txt", "fine\n")
        self.stop()
        self.assertEqual(self.patches(), [])
        self.assertNotIn("PatchSha256", self.lists()[-1])
        self.assertIn("ok.txt", self.rows())

    def test_device_encryption_sends_no_diff(self):
        self.configure()
        self.pushed_repo()
        self.write("a.txt", "a\nb\n")
        self.stop()
        self.assertEqual(self.patches(), [])

    def test_a_change_of_type_gets_no_diff_and_the_files_after_it_keep_theirs(self):
        self.plain()
        self.pushed_repo()
        os.remove(os.path.join(self.repo, "old.txt"))
        os.symlink("a.txt", os.path.join(self.repo, "old.txt"))
        self.write("a.txt", "a\nb\n")
        self.write('we"ird.txt', "w\n")
        self.write("z.txt", "z\n")
        self.stop()
        rows = self.rows()
        self.assertNotIn("PatchStart", rows["old.txt"])
        self.assertIn("\n+b\n", self.part("a.txt"))
        self.assertIn("\n+w\n", self.part('we"ird.txt'))
        self.assertTrue(self.part("z.txt").startswith("diff --git a/z.txt b/z.txt\n"))
        self.assertIn("\n+z\n", self.part("z.txt"))

    def test_a_large_diff_and_what_is_over_the_total_get_none(self):
        self.plain()
        self.pushed_repo()
        self.write("a.txt", "a\nb\n")
        self.write("big.txt", "line\n" * 200)
        self.write("c.txt", "c\n")
        self.write("d.txt", "d\n")
        with mock.patch.object(relay, "PATCH_FILE_BYTES", 400), mock.patch.object(relay, "PATCH_BYTES", 250):
            self.stop()
        rows = self.rows()
        self.assertIn("PatchStart", rows["a.txt"])
        self.assertNotIn("PatchStart", rows["big.txt"])
        self.assertIn("PatchStart", rows["c.txt"])
        self.assertNotIn("PatchStart", rows["d.txt"])
        self.assertLessEqual(len(self.patch()), 250)
        self.assertIn("big.txt", self.tree())

    def test_out_of_time_sends_the_list_without_a_diff_and_the_next_change_brings_it(self):
        self.plain()
        self.pushed_repo()
        self.write("a.txt", "a\nb\n")
        with mock.patch.object(relay, "PATCH_SECONDS", -1.0):
            self.stop()
        self.assertEqual(self.patches(), [])
        self.assertNotIn("PatchSha256", self.lists()[-1])
        self.assertEqual(self.rows()["a.txt"]["Status"], "Modified")
        self.write("a.txt", "a\nb\nc\n")
        self.stop()
        self.assertIn("\n+c\n", self.part("a.txt"))

    def test_git_output_that_does_not_match_the_changed_files_sends_no_diff(self):
        self.plain()
        base = self.pushed_repo()
        self.write("a.txt", "a\nb\n")
        self.stop()
        tree, rows = self.state()["last_tree"], self.lists()[-1]["Files"]
        self.assertIsNotNone(relay.build_patch(self.key, self.repo, base, tree, rows, 4.0))
        with mock.patch.object(relay, "diff_parts", lambda stream: iter([(b"diff --git a/zzz b/zzz\n+x\n", True)])):
            self.assertIsNone(relay.build_patch(self.key, self.repo, base, tree, rows, 4.0))
        with mock.patch.object(relay, "diff_parts", lambda stream: iter([])):
            self.assertIsNone(relay.build_patch(self.key, self.repo, base, tree, rows, 4.0))

    def test_parts_are_cut_at_the_header_wherever_the_read_ends(self):
        class Drip:
            def __init__(self, data, step):
                self.data, self.step = data, step

            def read(self, _size):
                out, self.data = self.data[:self.step], self.data[self.step:]
                return out

        one = b"diff --git a/a b/a\n@@ -1 +1 @@\n-x\n+y\n"
        two = b"diff --git a/b b/b\n" + b"+long line\n" * 40
        three = b"diff --git a/c b/c\n+ diff --git inside a line\n"
        for step in (1, 5, 11, 12, 13, 64, 4096):
            with mock.patch.object(relay, "PATCH_FILE_BYTES", 120):
                parts = list(relay.diff_parts(Drip(one + two + three, step)))
            self.assertEqual([whole for _, whole in parts], [True, False, True], step)
            self.assertEqual(parts[0][0], one)
            self.assertEqual(parts[1][0], two[:120])
            self.assertEqual(parts[2][0], three)
        self.assertEqual(list(relay.diff_parts(Drip(b"", 5))), [])

    def test_a_server_that_takes_the_diff_gets_it_before_the_list(self):
        server = FakeServer(accepts=["Files", "Patch"])
        try:
            self.plain(server.url)
            self.pushed_repo()
            self.write("a.txt", "a\nb\n")
            self.stop()
            result = relay.send_all(10.0, first=self.key)
            self.assertIsNone(result["error"], result)
            paths = server.paths()
            patch_at = next(at for at, path in enumerate(paths) if path.endswith("/blobs/Patch/1"))
            list_at = next(at for at, path in enumerate(paths) if path.endswith("/files"))
            self.assertLess(patch_at, list_at)
            sent = json.loads(server.calls[list_at][3])
            self.assertEqual(sent["PatchSha256"], hashlib.sha256(server.calls[patch_at][3]).hexdigest())
            row = next(row for row in sent["Files"] if row["Path"] == "a.txt")
            self.assertIn(b"\n+b\n", server.calls[patch_at][3][row["PatchStart"]:row["PatchEnd"]])
            self.assertEqual(self.items(self.key), [])
            self.assertIn("patch 1", self.run_list()[1])
        finally:
            server.close()

    def test_a_server_that_takes_no_diff_gets_none_and_none_is_built_after_it_answered(self):
        server = FakeServer(accepts=["Files"])
        try:
            self.plain(server.url)
            self.pushed_repo()
            self.write("a.txt", "a\nb\n")
            self.stop()
            self.assertEqual(len(self.patches()), 1)
            result = relay.send_all(10.0, first=self.key)
            self.assertIsNone(result["error"], result)
            self.assertFalse(any("/blobs/Patch/" in path for path in server.paths()))
            self.assertTrue(any(path.endswith("/files") for path in server.paths()))
            self.assertEqual(self.items(self.key), [])
            self.assertEqual([n for n in os.listdir(os.path.join(relay.session_dir(self.key), "outbox"))], [])
            self.assertFalse(os.path.isdir(os.path.join(relay.session_dir(self.key), "failed")))
            self.write("a.txt", "a\nb\nc\n")
            self.stop()
            self.assertEqual(self.patches(), [])
            self.assertNotIn("PatchSha256", self.lists()[-1])
        finally:
            server.close()


    def run_import(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = relay.main_with(["import", *args])
        return code, out.getvalue()

    def clone_of(self, source, name="other", *args):
        folder = os.path.join(self.root, name)
        self.git("clone", "-q", *args, source, folder, cwd=self.root)
        return folder

    def read(self, folder, name):
        with open(os.path.join(folder, name)) as fh:
            return fh.read()

    def test_import_into_a_checkout_with_changes_of_its_own_goes_to_a_worktree_beside_it(self):
        self.plain()
        self.make_repo()
        other, out = self.clone_of(self.repo), os.path.join(self.root, "restored")
        branch = self.git("rev-parse", "--abbrev-ref", "HEAD", cwd=other)
        self.write("a.txt", "a\nwork in progress\n")
        self.stop()
        tar_path = self.export_tar()
        with open(os.path.join(other, "a.txt"), "a") as fh:
            fh.write("mine\n")
        with open(os.path.join(other, "notes.txt"), "w") as fh:
            fh.write("mine too\n")
        code, text = self.run_import(tar_path, "--worktree", other, "--into", out)
        self.assertEqual(code, 0, text)
        side = other + "-relay-testsess"
        self.assertIn("new worktree beside it", text)
        self.assertIn(side, text)
        self.assertEqual(self.read(other, "a.txt"), "a\nmine\n")
        self.assertEqual(self.read(other, "notes.txt"), "mine too\n")
        self.assertEqual(self.git("rev-parse", "--abbrev-ref", "HEAD", cwd=other), branch)
        self.assertEqual(self.read(side, "a.txt"), "a\nwork in progress\n")
        self.assertTrue(self.git("rev-parse", "--abbrev-ref", "HEAD", cwd=side).startswith("relay-resume-"))
        self.assertEqual(self.git("status", "--porcelain", cwd=side), "M a.txt")
        code, text = self.run_import(tar_path, "--worktree", other, "--into", out)
        self.assertEqual(code, 1)
        self.assertIn("is in the way", text)
        self.assertEqual(self.read(side, "a.txt"), "a\nwork in progress\n")

    def test_a_folder_in_the_way_of_the_new_worktree_is_left_alone(self):
        self.plain()
        self.make_repo()
        other = self.clone_of(self.repo)
        self.write("a.txt", "a\nwork in progress\n")
        self.stop()
        tar_path = self.export_tar()
        with open(os.path.join(other, "notes.txt"), "w") as fh:
            fh.write("mine\n")
        side = other + "-relay-testsess"
        os.makedirs(side)
        with open(os.path.join(side, "keep.txt"), "w") as fh:
            fh.write("keep\n")
        code, text = self.run_import(tar_path, "--worktree", other, "--into", os.path.join(self.root, "restored"))
        self.assertEqual(code, 1)
        self.assertIn("is in the way", text)
        self.assertEqual(os.listdir(side), ["keep.txt"])
        self.assertEqual(self.read(other, "a.txt"), "a\n")

    def test_a_session_branch_in_use_by_the_checkout_leaves_the_new_worktree_without_a_branch(self):
        self.plain()
        self.make_repo()
        other, out = self.clone_of(self.repo), os.path.join(self.root, "restored")
        self.write("a.txt", "a\nwork in progress\n")
        self.stop()
        tar_path = self.export_tar()
        self.assertEqual(self.run_import(tar_path, "--worktree", other, "--into", out)[0], 0)
        branch = self.git("rev-parse", "--abbrev-ref", "HEAD", cwd=other)
        self.assertTrue(branch.startswith("relay-resume-"))
        code, text = self.run_import(tar_path, "--worktree", other, "--into", out)
        self.assertEqual(code, 0, text)
        side = other + "-relay-testsess"
        self.assertIn(f"with no branch ({branch} is in use elsewhere)", text)
        self.assertEqual(self.git("rev-parse", "--abbrev-ref", "HEAD", cwd=side), "HEAD")
        self.assertEqual(self.read(side, "a.txt"), "a\nwork in progress\n")
        self.assertEqual(self.git("rev-parse", "--abbrev-ref", "HEAD", cwd=other), branch)

    def test_a_session_branch_with_commits_of_its_own_is_not_moved(self):
        self.plain()
        self.make_repo()
        other, out = self.clone_of(self.repo), os.path.join(self.root, "restored")
        self.write("a.txt", "a\nwork in progress\n")
        self.stop()
        tar_path = self.export_tar()
        self.assertEqual(self.run_import(tar_path, "--worktree", other, "--into", out)[0], 0)
        branch = self.git("rev-parse", "--abbrev-ref", "HEAD", cwd=other)
        self.git("commit", "-q", "-am", "carried on", cwd=other)
        mine = self.git("rev-parse", "HEAD", cwd=other)
        code, text = self.run_import(tar_path, "--worktree", other, "--into", out)
        self.assertEqual(code, 0, text)
        self.assertIn(f"with no branch ({branch} holds commits of its own)", text)
        self.assertEqual(self.git("rev-parse", branch, cwd=other), mine)
        self.assertEqual(self.git("rev-parse", "--abbrev-ref", "HEAD", cwd=other), "HEAD")
        self.assertEqual(self.read(other, "a.txt"), "a\nwork in progress\n")
        self.assertEqual(self.git("status", "--porcelain", cwd=other), "M a.txt")

    def hide(self, folder, *patterns):
        with open(os.path.join(folder, self.git("rev-parse", "--git-common-dir", cwd=folder), "info", "exclude"), "a") as fh:
            fh.write("\n".join(patterns) + "\n")

    def put(self, folder, name, text):
        os.makedirs(os.path.dirname(os.path.join(folder, name)), exist_ok=True)
        with open(os.path.join(folder, name), "w") as fh:
            fh.write(text)

    def session_with_settings(self):
        """A session whose snapshot tracks cfg/local.json and a file named build."""
        self.plain()
        self.make_repo()
        other = self.clone_of(self.repo)
        self.write("cfg/local.json", "theirs\n")
        self.write("build", "a file\n")
        self.stop()
        return other, self.export_tar()

    def test_an_ignored_file_the_session_would_replace_sends_the_session_beside_the_checkout(self):
        other, tar_path = self.session_with_settings()
        self.hide(other, "cfg/local.json", "build/", "cache/")
        self.put(other, "cfg/local.json", "mine\n")
        self.put(other, "build/mine.db", "rows\n")
        self.put(other, "cache/x", "kept\n")
        self.assertEqual(self.git("status", "--porcelain", cwd=other), "")
        head = self.git("rev-parse", "--abbrev-ref", "HEAD", cwd=other)
        code, text = self.run_import(tar_path, "--worktree", other, "--into", os.path.join(self.root, "restored"))
        self.assertEqual(code, 0, text)
        self.assertIn("which the session would replace, so the session went to a new worktree beside it", text)
        self.assertEqual(self.read(other, "cfg/local.json"), "mine\n")
        self.assertEqual(self.read(other, "build/mine.db"), "rows\n")
        self.assertEqual(self.git("rev-parse", "--abbrev-ref", "HEAD", cwd=other), head)
        side = other + "-relay-testsess"
        self.assertEqual(self.read(side, "cfg/local.json"), "theirs\n")
        self.assertEqual(self.read(side, "build"), "a file\n")

    def test_an_ignored_file_under_a_folder_the_session_turns_into_a_file_is_kept(self):
        other, tar_path = self.session_with_settings()
        self.hide(other, "*.db")
        self.put(other, "build/deep/mine.db", "rows\n")
        self.assertEqual(self.git("status", "--porcelain", cwd=other), "")
        code, text = self.run_import(tar_path, "--worktree", other, "--into", os.path.join(self.root, "restored"))
        self.assertEqual(code, 0, text)
        self.assertIn("the checkout holds build, which the session would replace", text)
        self.assertEqual(self.read(other, "build/deep/mine.db"), "rows\n")
        self.assertEqual(self.read(other + "-relay-testsess", "build"), "a file\n")

    def test_ignored_files_the_session_does_not_touch_stay_and_the_checkout_is_used(self):
        other, tar_path = self.session_with_settings()
        self.hide(other, "cache/", "*.log", "cfg/mine.json")
        self.put(other, "cache/x", "kept\n")
        self.put(other, "cfg/mine.json", "mine\n")
        self.put(other, "run.log", "log\n")
        code, text = self.run_import(tar_path, "--worktree", other, "--into", os.path.join(self.root, "restored"))
        self.assertEqual(code, 0, text)
        self.assertNotIn("beside it", text)
        self.assertEqual(self.read(other, "cfg/local.json"), "theirs\n")
        self.assertEqual([self.read(other, name) for name in ("cache/x", "cfg/mine.json", "run.log")], ["kept\n", "mine\n", "log\n"])

    def test_an_ignored_file_in_the_worktree_beside_the_checkout_stops_the_restore(self):
        other, tar_path = self.session_with_settings()
        side = other + "-relay-testsess"
        self.git("worktree", "add", "-q", "--detach", side, cwd=other)
        self.hide(other, "cfg/local.json")
        self.put(side, "cfg/local.json", "mine\n")
        self.put(other, "notes.txt", "mine too\n")
        code, text = self.run_import(tar_path, "--worktree", other, "--into", os.path.join(self.root, "restored"))
        self.assertEqual(code, 1, text)
        self.assertIn("holds cfg/local.json, which the session would replace; move it", text)
        self.assertEqual(self.read(side, "cfg/local.json"), "mine\n")
        self.assertFalse(os.path.exists(os.path.join(side, "build")))

    def test_a_checkout_on_commits_that_no_branch_holds_is_left_alone(self):
        self.plain()
        self.make_repo()
        other = self.clone_of(self.repo)
        self.write("a.txt", "a\nwork in progress\n")
        self.stop()
        tar_path = self.export_tar()
        self.git("checkout", "-q", "--detach", cwd=other)
        self.put(other, "mine.txt", "mine\n")
        self.git("add", "-A", cwd=other)
        self.git("commit", "-q", "-m", "mine", cwd=other)
        mine = self.git("rev-parse", "HEAD", cwd=other)
        code, text = self.run_import(tar_path, "--worktree", other, "--into", os.path.join(self.root, "restored"))
        self.assertEqual(code, 0, text)
        self.assertIn("the checkout is on commits that no branch holds, so the session went to a new worktree beside it", text)
        self.assertEqual(self.git("rev-parse", "HEAD", cwd=other), mine)
        self.assertEqual(self.read(other + "-relay-testsess", "a.txt"), "a\nwork in progress\n")
        self.git("checkout", "-q", "-b", "kept", cwd=other)
        self.git("checkout", "-q", "--detach", cwd=other)
        code, text = self.run_import(tar_path, "--worktree", other, "--into", os.path.join(self.root, "again"))
        self.assertEqual(code, 0, text)
        self.assertNotIn("beside it", text)
        self.assertEqual(self.git("rev-parse", "kept", cwd=other), mine)

    def test_a_worktree_beside_the_checkout_on_commits_of_its_own_is_not_reused(self):
        self.plain()
        self.make_repo()
        other = self.clone_of(self.repo)
        self.write("a.txt", "a\nwork in progress\n")
        self.stop()
        side = other + "-relay-testsess"
        self.git("worktree", "add", "-q", "--detach", side, cwd=other)
        self.put(side, "mine.txt", "mine\n")
        self.git("add", "-A", cwd=side)
        self.git("commit", "-q", "-m", "mine", cwd=side)
        mine = self.git("rev-parse", "HEAD", cwd=side)
        self.put(other, "notes.txt", "mine too\n")
        code, text = self.run_import(self.export_tar(), "--worktree", other, "--into", os.path.join(self.root, "restored"))
        self.assertEqual(code, 1, text)
        self.assertIn("is in the way", text)
        self.assertEqual(self.git("rev-parse", "HEAD", cwd=side), mine)

    def slow(self, when):
        """git calls that match are answered like a remote that never replies."""
        real = relay.git

        def fake(args, cwd, env=None, timeout=60):
            if when(args):
                raise subprocess.TimeoutExpired(["git", "-c", "a", "-c", "b"] + args, timeout)
            return real(args, cwd, env, timeout)

        relay.git = fake
        self.addCleanup(setattr, relay, "git", real)

    def test_a_remote_that_never_answers_still_ends_with_the_missing_commit_named(self):
        other, pushed = self.behind()
        self.slow(lambda args: args[:2] == ["fetch", "--quiet"] and not args[2].endswith(".bundle"))
        code, text = self.run_import(self.export_tar(), "--worktree", other, "--into", os.path.join(self.root, "restored"))
        self.assertEqual(code, 1, text)
        self.assertIn(f"it starts from commit {pushed[:12]} (three: the cart)", text)
        self.assertIn("Push that commit from the machine that made it", text)
        self.assertNotIn("Traceback", text)

    def test_git_that_never_finishes_is_reported_in_one_line(self):
        other, _ = self.behind()
        self.slow(lambda args: args[:2] == ["fetch", "--quiet"] and args[2].endswith(".bundle"))
        code, text = self.run_import(self.export_tar(), "--worktree", other, "--into", os.path.join(self.root, "restored"))
        self.assertEqual(code, 1, text)
        self.assertRegex(text, r"^relay: git fetch --quiet \S+ did not finish in 600 seconds\n$")

    def test_a_snapshot_git_cannot_read_is_not_blamed_on_a_missing_commit(self):
        self.plain()
        self.make_repo()
        other = self.clone_of(self.repo)
        self.write("a.txt", "a\nwork in progress\n")
        self.stop()
        broken = ({"Kind": "Snapshot", "Seq": 9, "File": "blobs/snapshot-9.bin", "GitCommit": "0" * 40}, b"not a bundle")
        code, text = self.run_import(self.export_tar(extra=[broken]), "--worktree", other, "--into", os.path.join(self.root, "restored"))
        self.assertEqual(code, 1, text)
        self.assertIn("snapshot 9 cannot be laid out", text)
        self.assertNotIn("Push that commit", text)

    def test_import_into_a_shallow_clone_of_one_branch_asks_for_the_commit_by_id(self):
        self.plain()
        self.pushed_repo()
        remote = os.path.join(self.root, "remote.git")
        self.git("checkout", "-q", "-b", "feat")
        self.write("b.txt", "b\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "three: the cart")
        self.git("push", "-q", "origin", "HEAD:refs/heads/feat")
        self.git("fetch", "-q", "origin")
        pushed = self.git("rev-parse", "HEAD")
        self.write("a.txt", "a\nwork in progress\n")
        self.stop()
        other = self.clone_of("file://" + remote, "other", "--depth", "1", "--single-branch", "-b", "main")
        self.git("fetch", "-q", "--all", cwd=other)
        self.assertNotEqual(subprocess.run(["git", "cat-file", "-e", pushed], cwd=other, capture_output=True).returncode, 0)
        code, text = self.run_import(self.export_tar(), "--worktree", other, "--into", os.path.join(self.root, "restored"))
        self.assertEqual(code, 0, text)
        self.assertEqual(self.read(other, "a.txt"), "a\nwork in progress\n")
        self.assertEqual(self.read(other, "b.txt"), "b\n")
        self.assertEqual(self.git("rev-parse", f"refs/relay-restore/base-{pushed[:12]}", cwd=other), pushed)

    def behind(self):
        """A checkout that stopped one pushed commit before the one the session's snapshot starts from."""
        self.plain()
        self.pushed_repo()
        other = self.clone_of(os.path.join(self.root, "remote.git"), "other", "-b", "main")
        self.write("b.txt", "b\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "three: the cart")
        self.git("push", "-q", "origin", "HEAD:refs/heads/main")
        self.git("fetch", "-q", "origin")
        self.write("a.txt", "a\nwork in progress\n")
        self.stop()
        return other, self.git("rev-parse", "HEAD")

    def test_import_fetches_the_commit_the_snapshot_starts_from(self):
        other, _ = self.behind()
        self.assertFalse(os.path.exists(os.path.join(other, "b.txt")))
        code, text = self.run_import(self.export_tar(), "--worktree", other, "--into", os.path.join(self.root, "restored"))
        self.assertEqual(code, 0, text)
        self.assertEqual(self.read(other, "a.txt"), "a\nwork in progress\n")
        self.assertEqual(self.read(other, "b.txt"), "b\n")

    def test_import_names_the_commit_that_no_remote_of_the_checkout_has(self):
        other, pushed = self.behind()
        self.git("remote", "remove", "origin", cwd=other)
        head = self.git("rev-parse", "HEAD", cwd=other)
        code, text = self.run_import(self.export_tar(), "--worktree", other, "--into", os.path.join(self.root, "restored"))
        self.assertEqual(code, 1)
        self.assertIn(f"it starts from commit {pushed[:12]} (three: the cart)", text)
        self.assertIn("also after git fetch", text)
        self.assertIn("restore into a checkout that has it", text)
        self.assertEqual(self.git("rev-parse", "HEAD", cwd=other), head)
        self.assertEqual(self.git("status", "--porcelain", cwd=other), "")

    def test_import_into_an_empty_folder_says_where_to_clone_from(self):
        self.behind()
        address = "https://github.com/o/shop.git"
        code, text = self.run_import(self.export_tar(session={"CloneUrl": address}), "--into", os.path.join(self.root, "one"))
        self.assertEqual(code, 1)
        self.assertIn(f"or restore with --clone {address}", text)
        code, text = self.run_import(self.export_tar(session={"CloneUrl": "x; id"}), "--into", os.path.join(self.root, "two"))
        self.assertEqual(code, 1)
        self.assertIn("or restore with --clone URL", text)
        self.assertNotIn("x; id", text)

    def test_an_older_snapshot_that_cannot_be_read_does_not_stop_the_newest(self):
        self.plain()
        self.make_repo()
        other = self.clone_of(self.repo)
        self.write("a.txt", "a\nwork in progress\n")
        self.stop()
        stray = os.path.join(self.root, "stray")
        os.makedirs(stray)
        self.git("init", "-q", cwd=stray)
        for name in ("one", "two"):
            with open(os.path.join(stray, name), "w") as fh:
                fh.write(name)
            self.git("add", "-A", cwd=stray)
            self.git("commit", "-q", "-m", name, cwd=stray)
        self.git("update-ref", f"refs/relay/{self.key}", "HEAD", cwd=stray)
        bundle = os.path.join(self.root, "old.bundle")
        self.git("bundle", "create", "-q", bundle, f"refs/relay/{self.key}", "^HEAD~1", cwd=stray)
        with open(bundle, "rb") as fh:
            old = ({"Kind": "Snapshot", "Seq": 0, "File": "blobs/snapshot-0.bin", "GitCommit": self.git("rev-parse", "HEAD", cwd=stray)},
                   fh.read())
        code, text = self.run_import(self.export_tar(extra=[old]), "--worktree", other, "--into", os.path.join(self.root, "restored"))
        self.assertEqual(code, 0, text)
        self.assertIn("older snapshot(s) 0 were skipped, they could not be read here", text)
        self.assertEqual(self.read(other, "a.txt"), "a\nwork in progress\n")

    def test_the_clone_address_carries_no_user_name_or_password(self):
        word = "p4ss" + "w0rdvalue"
        cases = {
            "https://github.com/o/shop.git": "https://github.com/o/shop.git",
            "https://user:" + word + "@github.com/o/shop.git": "https://github.com/o/shop.git",
            "https://" + word + "@git.example.com:8443/team/shop": "https://git.example.com:8443/team/shop",
            "git@github.com:o/shop.git": "git@github.com:o/shop.git",
            "ssh://git@github.com/o/shop.git": "ssh://git@github.com/o/shop.git",
            "ssh://git@git.example.com:2222/o/shop.git": "ssh://git@git.example.com:2222/o/shop.git",
            "http://local_proxy@127.0.0.1:41813/git/Owner/shop": "https://github.com/Owner/shop",
            "ssh://deploy@github.com/o/shop.git": None,
            "http://github.com/o/shop.git": None,
            "/srv/git/shop.git": None,
            "file:///srv/git/shop.git": None,
            "https://github.com/o/shop.git?token=" + word: "https://github.com/o/shop.git",
            "https://git.example.com/gh" + "p_" + "a1B2c3D4e5" * 4 + "/shop.git": None,
            "https://github.com/o/sh op.git": None,
            "https://github.com:x/o/shop.git": None,
            "": None,
            None: None,
        }
        for remote, want in cases.items():
            with self.subTest(remote=remote):
                found = relay.clone_url(remote)
                self.assertEqual(found, want)
                self.assertNotIn(word, found or "")

    def test_the_session_is_registered_with_a_clone_address_that_holds_no_password(self):
        server = FakeServer(accepts=["Files"])
        try:
            self.plain(server.url)
            self.pushed_repo()
            word = "p4ss" + "w0rdvalue"
            self.git("remote", "set-url", "origin", "https://user:" + word + "@github.com/o/shop.git")
            self.write("a.txt", "a\nb\n")
            self.stop()
            relay.send_all(10.0, first=self.key)
            body = json.loads([call[3] for call in server.calls if call[1] == "/api/v1/relay/sessions"][0])
            self.assertEqual(body["CloneUrl"], "https://github.com/o/shop.git")
            self.assertFalse([call for call in server.calls if word.encode() in call[3]])
        finally:
            server.close()

    def own_token(self, server):
        os.environ["SABRY_KIT_SHARED_MEMORY_URL"] = server.url
        token = "smr_" + "B" * 43
        relay.sm.write_private(relay.claim_path(self.key), json.dumps({"url": server.url, "token": token, "account": "0123456789abcdef",
                                                                      "expires_at": "2099-01-01T00:00:00.000Z"}))
        return token

    def test_list_of_one_session_reads_it_back_with_the_sessions_own_token(self):
        server = FakeServer(accepts=["Files"])
        try:
            token = self.own_token(server)
            server.files = {"Session": {"Files": {"More": 0, "Base": "c" * 40}},
                            "Files": [{"Path": "src/app.ts", "Status": "Modified", "Added": 4, "Removed": 1, "Bytes": 900, "Excluded": None}]}
            server.detail = {"Session": {"Key": self.key, "Blobs": [{"Kind": "Transcript", "Seq": 1, "Bytes": 120},
                                                                   {"Kind": "Transcript", "Seq": 2, "Bytes": 80},
                                                                   {"Kind": "Snapshot", "Seq": 1, "Bytes": 900},
                                                                   {"Kind": "Patch", "Seq": 1, "Bytes": 100}]}}
            code, text = self.run_list(self.key)
            self.assertEqual(code, 0, text)
            self.assertIn("(server): 1 file(s) listed", text)
            self.assertIn("server holds: transcript 2 · snapshot 1 · patch 1 (1200 B)", text)
            gets = [call for call in server.calls if call[0] == "GET"]
            self.assertEqual([call[1] for call in gets], [f"/api/v1/relay/sessions/{self.key}/files", f"/api/v1/relay/sessions/{self.key}"])
            self.assertEqual({call[2] for call in gets}, {f"Bearer {token}"})
            code, text = self.run_list()
            self.assertIn("server: not shown, needs a device token", text)
            self.assertEqual(len([call for call in server.calls if call[0] == "GET"]), 2)
        finally:
            server.close()

    def run_delete(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = relay.main_with(["delete", *args])
        return code, out.getvalue()

    def saved_session(self, server):
        self.plain(server.url)
        self.make_repo()
        self.write("a.txt", "a\nwork in progress\n")
        self.stop()
        self.assertTrue(os.path.isdir(relay.session_dir(self.key)))

    def test_delete_removes_the_session_from_the_server_and_this_machine_and_stops_saving_it(self):
        server = FakeServer()
        try:
            self.saved_session(server)
            server.deleting = (200, {"Deleted": True, "Key": self.key, "Blobs": 3, "Bytes": 420})
            code, text = self.run_delete(self.key)
            self.assertEqual(code, 0, text)
            self.assertEqual(text, f"relay: {self.key}: deleted from the server (3 stored part(s), 420 B); removed from this machine, "
                                   "which will not save that session again\n")
            self.assertEqual([(call[0], call[1], call[2]) for call in server.calls],
                             [("DELETE", f"/api/v1/relay/sessions/{self.key}", f"Bearer {TOKEN}")])
            self.assertFalse(os.path.exists(relay.session_dir(self.key)))
            self.write("a.txt", "a\nmore work\n")
            self.assertIsNone(relay.capture({"session_id": self.key, "hook_event_name": "Stop", "cwd": self.repo}))
            self.assertFalse(os.path.exists(relay.session_dir(self.key)))
            other = "another-session-1"
            self.assertEqual(relay.capture({"session_id": other, "hook_event_name": "Stop", "cwd": self.repo}), other)
            self.assertTrue(os.path.isdir(relay.session_dir(other)))
            self.assertEqual(relay.send_all(5.0)["error"], None)
            self.assertFalse(any(self.key in path for path in server.paths()[1:]))
        finally:
            server.close()

    def test_delete_on_a_server_that_cannot_delete_yet_removes_nothing(self):
        server = FakeServer()
        try:
            self.saved_session(server)
            code, text = self.run_delete(self.key)
            self.assertEqual(code, 1)
            self.assertIn("this server cannot delete sessions yet; nothing was removed", text)
            self.assertTrue(os.path.isdir(relay.session_dir(self.key)))
            self.assertFalse(os.path.exists(relay.deleted_mark(self.key)))
        finally:
            server.close()

    def test_delete_refused_or_unreachable_removes_nothing_and_says_why(self):
        server = FakeServer()
        try:
            self.saved_session(server)
            server.deleting = (403, {"Error": "insufficient_scope", "Message": "Needs relay:write"})
            code, text = self.run_delete(self.key)
            self.assertEqual(code, 1)
            self.assertIn("this token cannot delete (insufficient_scope: Needs relay:write)", text)
            self.assertFalse(os.path.exists(relay.deleted_mark(self.key)))
            server.deleting = (409, {"Error": "busy", "Message": "later"})
            code, text = self.run_delete(self.key)
            self.assertEqual(code, 1)
            self.assertIn("could not delete (HTTP 409 busy: later); nothing was removed", text)
            self.assertTrue(os.path.isfile(os.path.join(relay.session_dir(self.key), "state.json")))
            self.assertFalse(os.path.exists(relay.deleted_mark(self.key)))
        finally:
            server.close()

    def test_a_delete_whose_answer_never_came_stops_saving_and_is_finished_by_running_it_again(self):
        server = FakeServer()
        try:
            self.saved_session(server)
            server.deleting = (502, {"Error": "bad_gateway", "Message": "upstream"})
            code, text = self.run_delete(self.key)
            self.assertEqual(code, 1)
            self.assertIn("could not confirm the delete (HTTP 502 bad_gateway: upstream); it may have gone through; "
                          "this machine stopped saving that session, run delete again to finish", text)
            self.assertTrue(os.path.isfile(os.path.join(relay.session_dir(self.key), "state.json")))
            self.assertTrue(os.path.exists(relay.deleted_mark(self.key)))
            self.write("a.txt", "a\nlater work\n")
            self.assertIsNone(relay.capture({"session_id": self.key, "hook_event_name": "Stop", "cwd": self.repo}))
            before = len(server.calls)
            relay.send_all(5.0, first=self.key)
            self.assertEqual(len(server.calls), before)
            server.deleting = (404, {"Error": "not_found", "Message": "No such session"})
            code, text = self.run_delete(self.key)
            self.assertEqual(code, 0, text)
            self.assertIn("the server holds no such session; removed from this machine", text)
            self.assertFalse(os.path.exists(relay.session_dir(self.key)))
            self.assertTrue(os.path.exists(relay.deleted_mark(self.key)))
        finally:
            server.close()
        code, text = self.run_delete("a-session-held-elsewhere")
        self.assertEqual(code, 1)
        self.assertIn("could not confirm the delete (", text)
        self.assertIn("run delete again", text)
        self.assertFalse(os.path.exists(relay.deleted_mark("a-session-held-elsewhere")))

    def test_a_delete_that_is_interrupted_goes_on_saving_the_session(self):
        server = FakeServer()
        try:
            self.saved_session(server)
            with mock.patch.object(relay, "delete_on_server", side_effect=KeyboardInterrupt):
                with self.assertRaises(KeyboardInterrupt):
                    self.run_delete(self.key)
            self.assertFalse(os.path.exists(relay.deleted_mark(self.key)))
            self.assertTrue(os.path.isfile(os.path.join(relay.session_dir(self.key), "state.json")))
        finally:
            server.close()

    def test_delete_of_a_session_the_server_does_not_hold_clears_this_machine_only_when_it_is_here(self):
        server = FakeServer()
        try:
            self.saved_session(server)
            server.deleting = (404, {"Error": "not_found", "Message": "No such session"})
            code, text = self.run_delete("some-other-session")
            self.assertEqual(code, 1)
            self.assertIn("no such session on the server or on this machine", text)
            self.assertFalse(os.path.exists(relay.deleted_mark("some-other-session")))
            server.deleting = (200, {"Deleted": True, "Key": "some-other-session", "Blobs": 1, "Bytes": 9})
            code, text = self.run_delete("some-other-session")
            self.assertEqual(code, 0, text)
            self.assertIn("deleted from the server (1 stored part(s), 9 B); a session that is still running on another machine is saved again", text)
            self.assertFalse(os.path.exists(relay.deleted_mark("some-other-session")))
            server.deleting = (404, {"Error": "not_found", "Message": "No such session"})
            code, text = self.run_delete(self.key)
            self.assertEqual(code, 0, text)
            self.assertIn("the server holds no such session; removed from this machine", text)
            self.assertFalse(os.path.exists(relay.session_dir(self.key)))
        finally:
            server.close()

    def test_delete_waits_for_a_save_in_progress_and_removes_nothing_when_it_does_not_end(self):
        server = FakeServer()
        try:
            self.saved_session(server)
            server.deleting = (200, {"Deleted": True, "Key": self.key, "Blobs": 1, "Bytes": 9})
            with relay.Lock(relay.side_file(self.key, "send.lock"), 0.0), mock.patch.object(relay, "DELETE_LOCK_WAIT", 0.2):
                code, text = self.run_delete(self.key)
            self.assertEqual(code, 1)
            self.assertIn("is being saved right now; nothing was removed", text)
            self.assertEqual([call for call in server.calls if call[0] == "DELETE"], [])
            self.assertTrue(os.path.isfile(os.path.join(relay.session_dir(self.key), "state.json")))
            self.assertFalse(os.path.exists(relay.deleted_mark(self.key)))
            self.assertEqual(relay.capture({"session_id": self.key, "hook_event_name": "Stop", "cwd": self.repo}), self.key)
        finally:
            server.close()

    def test_what_a_running_save_leaves_behind_after_a_delete_is_never_sent(self):
        server = FakeServer()
        try:
            self.saved_session(server)
            server.deleting = (200, {"Deleted": True, "Key": self.key, "Blobs": 1, "Bytes": 9})
            self.assertEqual(self.run_delete(self.key)[0], 0)
            relay.capture_locked(self.key, {"session_id": self.key, "hook_event_name": "Stop", "cwd": self.repo})
            self.assertFalse(os.path.exists(os.path.join(relay.session_dir(self.key), "state.json")))
            folder = os.path.join(relay.session_dir(self.key), "outbox")
            os.makedirs(folder)
            with open(os.path.join(folder, "000001-checkpoint.json"), "w", encoding="utf-8") as fh:
                json.dump({"type": "checkpoint", "body": {"Seq": 1}}, fh)
            before = len(server.calls)
            self.assertIsNone(relay.send_all(5.0, first=self.key)["error"])
            self.assertEqual(len(server.calls), before)
        finally:
            server.close()

    def test_marks_of_sessions_deleted_long_ago_are_cleared(self):
        old = relay.deleted_mark("an-old-session")
        relay.sm.write_private(old, "x\n")
        long_ago = time.time() - (relay.DELETED_MARK_DAYS + 1) * 86400
        os.utime(old, (long_ago, long_ago))
        relay.mark_deleted("recent-session")
        relay.mark_deleted(self.key)
        self.assertEqual(sorted(os.listdir(os.path.dirname(old))), sorted(["recent-session", self.key]))

    def test_delete_needs_a_device_token_and_a_session_key(self):
        server = FakeServer()
        try:
            self.own_token(server)
            os.environ.pop("SABRY_KIT_SHARED_MEMORY_TOKEN", None)
            code, text = self.run_delete(self.key)
            self.assertEqual(code, 2)
            self.assertIn("needs a device token", text)
            self.plain(server.url)
            code, text = self.run_delete("../x")
            self.assertEqual(code, 2)
            self.assertIn("not a session key", text)
            self.assertEqual(server.calls, [])
        finally:
            server.close()

    def test_a_device_token_refused_for_a_session_its_own_token_holds_sends_with_that_token(self):
        server = FakeServer(accepts=["Files"], held_from=[f"Bearer {TOKEN}"])
        try:
            own = self.own_token(server)
            self.saved_session(server)
            result = relay.send_all(10.0, first=self.key)
            self.assertIsNone(result["error"], result)
            self.assertGreater(result["sent"], 0)
            writes = [(call[0], call[1], call[2]) for call in server.calls if call[0] != "GET"]
            self.assertEqual(writes[0], ("POST", "/api/v1/relay/sessions", f"Bearer {TOKEN}"))
            self.assertEqual({call[2] for call in writes[1:]}, {f"Bearer {own}"})
            self.assertEqual(self.items(self.key), [])
            self.write("a.txt", "a\nmore\n")
            self.stop()
            self.assertIsNone(relay.send_all(10.0, first=self.key)["error"])
            self.assertEqual(self.items(self.key), [])
        finally:
            server.close()

    def test_a_session_that_passed_to_another_token_is_registered_again_before_its_own_token_writes(self):
        server = FakeServer(accepts=["Files"], one_writer=True)
        try:
            self.saved_session(server)
            self.assertIsNone(relay.send_all(10.0, first=self.key)["error"])
            self.assertEqual(server.writer, f"Bearer {TOKEN}")
            own = self.own_token(server)
            server.writer = "Bearer someone-else"
            self.write("a.txt", "a\nmore\n")
            before = len(server.calls)
            self.stop()
            result = relay.send_all(10.0, first=self.key)
            self.assertIsNone(result["error"], result)
            self.assertEqual(self.items(self.key), [])
            writes = [(call[0], call[1], call[2]) for call in server.calls[before:] if call[0] != "GET"]
            self.assertEqual((writes[0][0], writes[0][2]), ("PUT", f"Bearer {TOKEN}"))
            self.assertIn(("POST", "/api/v1/relay/sessions", f"Bearer {own}"), writes)
            self.assertEqual(server.writer, f"Bearer {own}")
        finally:
            server.close()

    def test_a_session_token_the_server_no_longer_takes_is_dropped_after_the_fallback(self):
        own = "Bearer smr_" + "B" * 43
        server = FakeServer(held_from=[f"Bearer {TOKEN}"], dead=[own])
        try:
            self.own_token(server)
            self.saved_session(server)
            result = relay.send_all(10.0, first=self.key)
            self.assertIn("HTTP 401", result["error"])
            self.assertIsNone(relay.saved_claim(server.url, self.key))
            self.assertTrue(self.items(self.key))
        finally:
            server.close()

    def test_a_device_token_refused_with_no_session_token_to_be_had_keeps_the_queue(self):
        server = FakeServer(redeem_status=404, held_from=[f"Bearer {TOKEN}"])
        try:
            self.saved_session(server)
            result = relay.send_all(10.0, first=self.key)
            self.assertIn("owned_by_other_token", result["error"])
            self.assertEqual(result["sent"], 0)
            self.assertTrue(self.items(self.key))
        finally:
            server.close()

    def test_list_says_when_the_server_does_not_let_a_session_read_itself_back(self):
        server = FakeServer(upload_status=403)
        try:
            self.own_token(server)
            code, text = self.run_list(self.key)
            self.assertEqual(code, 1)
            self.assertIn("this session's own token cannot read it back on this server yet", text)
        finally:
            server.close()


class FakeServer:
    def __init__(self, redeem_status=200, upload_status=201, accepts=(), stale=(), refuse_new=False, patch_status=201, held_from=(),
                 one_writer=False, dead=()):
        import http.server
        import threading
        owner = self
        self.redeem_status, self.upload_status = redeem_status, upload_status
        self.accepts, self.stale, self.refuse_new, self.patch_status = list(accepts), list(stale), refuse_new, patch_status
        self.calls, self.sessions, self.files, self.detail = [], [], {}, None
        self.held_from, self.deleting = list(held_from), (404, None)
        self.one_writer, self.writer, self.dead = one_writer, None, list(dead)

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
                if self.command == "DELETE":
                    code, said = owner.deleting
                    if said is not None:
                        return self.answer(code, said)
                    self.send_response(code)
                    self.send_header("Content-Type", "text/plain")
                    self.send_header("Content-Length", "13")
                    self.end_headers()
                    return self.wfile.write(b"404 Not Found")
                sender = self.headers.get("Authorization")
                if sender in owner.dead:
                    return self.answer(401, {"Error": "invalid_token", "Message": "expired"})
                if self.command != "GET" and sender in owner.held_from:
                    return self.answer(409, {"Error": "owned_by_other_token", "Message": "Another token writes to this session"})
                if owner.one_writer and self.command != "GET":
                    if self.path == "/api/v1/relay/sessions":
                        owner.writer = sender
                    elif owner.writer != sender:
                        return self.answer(409, {"Error": "owned_by_other_token", "Message": "Another token writes to this session"})
                if self.command == "GET" and self.path.startswith("/api/v1/relay/sessions?"):
                    return self.answer(200, {"Sessions": owner.sessions})
                if self.command == "GET":
                    found = owner.files if self.path.endswith("/files") else owner.detail
                    return self.answer(200, found) if found else self.answer(404, {"Error": "not_found", "Message": "No such session"})
                if self.path == "/api/v1/relay/sessions":
                    if owner.refuse_new and b"SnapshotNote" in body:
                        return self.answer(400, {"Error": "invalid_request", "Message": "unknown field"})
                    return self.answer(201, {"Created": True, "Accepts": owner.accepts, "Refused": []})
                if self.path.endswith("/files"):
                    if owner.stale:
                        return self.answer(200, {"Status": "Stale", "Seq": owner.stale.pop(0)})
                    return self.answer(200, {"Status": "Replaced", "Refused": 0})
                if "/blobs/Patch/" in self.path and owner.patch_status != 201:
                    return self.answer(owner.patch_status, {"Error": "quota_exceeded", "Message": "no room"})
                return self.answer(201, {"Status": "Created"})

            do_POST = do_PUT = do_GET = do_DELETE = handle_any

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
