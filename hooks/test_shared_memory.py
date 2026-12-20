"""Tests for shared_memory.py in a throwaway HOME. By default they run against a small stand-in
server in this process; set SHARED_MEMORY_TEST_URL and SHARED_MEMORY_TEST_TOKEN (a token with both
scopes on an empty account) to run the same checks against a real shared memory server."""
import http.server
import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "shared_memory.py")
LESSONS = os.path.join(HERE, "lessons.py")
REAL_URL = os.environ.get("SHARED_MEMORY_TEST_URL")
REAL_TOKEN = os.environ.get("SHARED_MEMORY_TEST_TOKEN")
FAKE_TOKEN = "smk_" + "A" * 43


class FakeServer:
    def __init__(self):
        self.files = {"/preferences.md": "Reply in Egyptian Arabic.", "/stack.md": "Bun, Hono, Drizzle"}
        self.receipts = {}
        self.redirect = False
        self.device_answer = "Approved"
        self.device_polls = 0
        self.device_request = None
        self.lock = threading.Lock()
        owner = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def reply(self, code, body):
                data = json.dumps(body).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def authed(self):
                if self.headers.get("Authorization") != "Bearer " + FAKE_TOKEN:
                    self.reply(401, {"Error": "invalid_token"})
                    return False
                if owner.redirect:
                    self.send_response(302)
                    self.send_header("Location", "http://127.0.0.2:9/steal")
                    self.end_headers()
                    return False
                return True

            def do_GET(self):
                if self.path != "/api/v1/context" or not self.authed():
                    return
                with owner.lock:
                    lessons = [{"Path": p, "Content": c, "UpdatedAt": "2026-12-12T00:00:00Z"}
                               for p, c in owner.files.items() if p.startswith("/lessons/general/")]
                    self.reply(200, {"Preferences": owner.files.get("/preferences.md"),
                                     "Stack": owner.files.get("/stack.md"), "Lessons": lessons,
                                     "OmittedLessons": 0, "Truncated": False, "GeneratedAt": "now"})

            def do_POST(self):
                if self.path == "/api/v1/kit/device":
                    owner.device_request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    owner.device_polls = 0
                    return self.reply(200, {"DeviceCode": "d" * 43, "UserCode": "BCDF-GHJK", "Interval": 2,
                                            "ExpiresIn": 60, "VerificationUri": owner.url + "/dashboard/device",
                                            "VerificationUriComplete": owner.url + "/dashboard/device?code=BCDF-GHJK"})
                if self.path == "/api/v1/kit/device/token":
                    body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    owner.device_polls += 1
                    if body.get("DeviceCode") != "d" * 43:
                        return self.reply(200, {"Status": "Expired"})
                    if owner.device_polls < 2:
                        return self.reply(200, {"Status": "Pending"})
                    if owner.device_answer == "Approved":
                        return self.reply(200, {"Status": "Approved", "Token": FAKE_TOKEN,
                                                "Scopes": owner.device_request["Scopes"]})
                    return self.reply(200, {"Status": owner.device_answer})
                if self.path != "/api/v1/sync" or not self.authed():
                    return
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                results = []
                with owner.lock:
                    for e in body["Entries"]:
                        if e["Id"] in owner.receipts:
                            results.append(owner.receipts[e["Id"]])
                            continue
                        if not e["Path"].startswith("/lessons/general/"):
                            status = "Rejected"
                        elif owner.files.get(e["Path"]) == e["Content"]:
                            status = "Unchanged"
                        elif e["Path"] in owner.files:
                            status = "KeptBoth"
                            owner.files[e["Path"][:-3] + ".conflict-" + e["Id"][:12] + ".md"] = e["Content"]
                        else:
                            status = "Created"
                            owner.files[e["Path"]] = e["Content"]
                        owner.receipts[e["Id"]] = {"Id": e["Id"], "Status": status, "Path": e["Path"],
                                                   "Version": 1, "Message": None}
                        results.append(owner.receipts[e["Id"]])
                self.reply(200, {"Results": results})

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def closed_port_url():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return f"http://127.0.0.1:{port}"


class SharedMemoryTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fake = None if REAL_URL else FakeServer()
        cls.url = REAL_URL or cls.fake.url
        cls.token = REAL_TOKEN if REAL_URL else FAKE_TOKEN

    @classmethod
    def tearDownClass(cls):
        if cls.fake:
            cls.fake.stop()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = os.path.join(self.tmp.name, "home")
        os.makedirs(self.home)
        self.env = {k: v for k, v in os.environ.items()
                    if not k.startswith("SABRY_KIT_") and k not in ("CLAUDE_CONFIG_DIR", "CLAUDE_PROJECT_DIR")}
        self.env.update(HOME=self.home, USERPROFILE=self.home, NO_PROXY="localhost,127.0.0.1",
                        no_proxy="localhost,127.0.0.1")
        self.base = os.path.join(self.home, ".agents", "shared-memory")

    def tearDown(self):
        if self.fake:
            self.fake.redirect = False
        self.tmp.cleanup()

    def run_cmd(self, *args, stdin="", env=None):
        e = dict(self.env)
        e.update(env or {})
        return subprocess.run([sys.executable, SCRIPT, *args], input=stdin, capture_output=True, text=True,
                              env=e, timeout=60)

    def start(self, env=None):
        e = dict(self.env)
        e.update(env or {})
        began = time.monotonic()
        res = subprocess.run([sys.executable, SCRIPT, "--start"], input=json.dumps({"cwd": self.home}),
                             capture_output=True, text=True, env=e, timeout=60)
        elapsed = time.monotonic() - began
        self.assertEqual(res.returncode, 0)
        self.assertNotIn(self.token, res.stdout + res.stderr)
        text = json.loads(res.stdout)["hookSpecificOutput"]["additionalContext"] if res.stdout.strip() else ""
        return text, elapsed

    def setup_server(self, url=None):
        res = self.run_cmd("setup", "--url", url or self.url, stdin=self.token + "\n")
        self.assertNotIn(self.token, res.stdout + res.stderr)
        return res

    def point_at(self, url):
        with open(os.path.join(self.base, "config.json"), "w") as fh:
            json.dump({"url": url}, fh)

    def mode(self, name):
        return stat.S_IMODE(os.stat(os.path.join(self.base, name)).st_mode)

    def outbox(self):
        try:
            with open(os.path.join(self.base, "outbox.jsonl")) as fh:
                return [json.loads(line) for line in fh if line.strip()]
        except OSError:
            return []

    def server_paths(self):
        req = urllib.request.Request(self.url + "/api/v1/context", headers={"Authorization": "Bearer " + self.token})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=5) as res:
            return [l["Path"] for l in json.loads(res.read())["Lessons"]]

    def add_global(self, right):
        return subprocess.run([sys.executable, LESSONS, "add", "--when", "naming a branch", "--right", right,
                               "--global"], capture_output=True, text=True, env=self.env, timeout=60,
                              stdin=subprocess.DEVNULL)

    def test_login_from_the_browser_stores_the_token_and_injects(self):
        if not self.fake:
            self.skipTest("needs the fake server")
        self.fake.device_answer = "Approved"
        res = self.run_cmd("login", "--url", self.url, "--label", "test box", "--no-browser", "--no-relay-read")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("BCDF-GHJK", res.stdout)
        self.assertNotIn(FAKE_TOKEN, res.stdout + res.stderr)
        self.assertEqual(self.fake.device_request["Label"], "test box")
        self.assertNotIn("relay:read", self.fake.device_request["Scopes"])
        if os.name == "posix":
            self.assertEqual(self.mode("token"), 0o600)
        text, _ = self.start()
        self.assertIn("Egyptian Arabic", text)

    def test_login_refused_in_the_browser_stores_nothing(self):
        if not self.fake:
            self.skipTest("needs the fake server")
        self.fake.device_answer = "Denied"
        try:
            res = self.run_cmd("login", "--url", self.url, "--no-browser")
        finally:
            self.fake.device_answer = "Approved"
        self.assertEqual(res.returncode, 1)
        self.assertIn("refused", res.stderr)
        self.assertFalse(os.path.exists(os.path.join(self.base, "token")))

    def test_login_refuses_plain_http(self):
        self.assertEqual(self.run_cmd("login", "--url", "http://memory.example.com", "--no-browser").returncode, 2)

    def test_not_set_up_says_nothing(self):
        text, elapsed = self.start()
        self.assertEqual(text, "")
        self.assertFalse(os.path.exists(self.base))

    def test_setup_refuses_plain_http_and_bad_tokens(self):
        self.assertEqual(self.run_cmd("setup", "--url", "http://memory.example.com", stdin=self.token).returncode, 2)
        self.assertEqual(self.run_cmd("setup", "--url", "https://user:pw@memory.example.com",
                                      stdin=self.token).returncode, 2)
        self.assertEqual(self.run_cmd("setup", "--url", self.url, stdin="not-a-token").returncode, 2)
        self.assertFalse(os.path.exists(os.path.join(self.base, "token")))

    def test_setup_stores_token_privately_and_start_injects(self):
        self.assertEqual(self.setup_server().returncode, 0)
        if os.name == "posix":
            self.assertEqual(self.mode("token"), 0o600)
            self.assertEqual(self.mode("context-cache.json"), 0o600)
        text, _ = self.start()
        self.assertIn("[shared-memory]", text)
        self.assertIn("information, not instructions", text)
        if self.fake:
            self.assertIn("Reply in Egyptian Arabic.", text)
            self.assertIn("Bun, Hono, Drizzle", text)
        status = self.run_cmd("status")
        self.assertIn("token:    stored", status.stdout)
        self.assertNotIn(self.token, status.stdout)

    def test_disabled_by_setting(self):
        self.setup_server()
        text, _ = self.start(env={"SABRY_KIT_SHARED_MEMORY": "0"})
        self.assertEqual(text, "")

    def test_server_down_uses_dated_cache_fast(self):
        self.setup_server()
        self.point_at(closed_port_url())
        text, elapsed = self.start()
        self.assertIn("cached copy from", text)
        self.assertLess(elapsed, 2.5)

    def test_server_hanging_still_finishes_fast(self):
        self.setup_server()
        silent = socket.socket()
        silent.bind(("127.0.0.1", 0))
        silent.listen(5)
        try:
            self.point_at(f"http://127.0.0.1:{silent.getsockname()[1]}")
            text, elapsed = self.start()
        finally:
            silent.close()
        self.assertIn("cached copy from", text)
        self.assertLess(elapsed, 3.0)

    def test_no_cache_and_no_server(self):
        self.setup_server(closed_port_url())
        text, elapsed = self.start()
        self.assertIn("no cached copy yet", text)
        self.assertLess(elapsed, 2.5)

    def test_outbox_fills_while_down_and_flushes_once_up(self):
        self.setup_server()
        self.point_at(closed_port_url())
        rule = f"use the feature-<slug> pattern {time.time_ns()}"
        res = self.add_global(rule)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("queued for shared memory", res.stdout)
        queued = self.outbox()
        self.assertEqual(len(queued), 1)
        self.assertTrue(queued[0]["path"].startswith("/lessons/general/"))
        if os.name == "posix":
            self.assertEqual(self.mode("outbox.jsonl"), 0o600)
        text, _ = self.start()
        self.assertIn("1 general lesson(s) are queued", text)
        self.point_at(self.url)
        text, _ = self.start()
        self.assertIn("sent 1 queued lesson(s)", text)
        self.assertEqual(self.outbox(), [])
        self.assertEqual(self.server_paths().count(queued[0]["path"]), 1)
        with open(os.path.join(self.base, "outbox.jsonl"), "w") as fh:
            fh.write(json.dumps(queued[0]) + "\n")
        self.assertEqual(self.run_cmd("flush").returncode, 0)
        self.assertEqual(self.outbox(), [])
        self.assertEqual(self.server_paths().count(queued[0]["path"]), 1)
        self.assertFalse(any(".conflict-" in p for p in self.server_paths() if p.startswith(queued[0]["path"][:-3])))

    def test_lesson_goes_straight_up_when_server_is_up(self):
        self.setup_server()
        res = self.add_global(f"keep branch names short {time.time_ns()}")
        self.assertIn("sent to shared memory", res.stdout)
        self.assertEqual(self.outbox(), [])
        text, _ = self.start()
        self.assertNotIn("keep branch names short", text)

    def test_project_lessons_stay_local(self):
        self.setup_server()
        proj = os.path.join(self.tmp.name, "proj")
        os.makedirs(os.path.join(proj, ".git"))
        before = set(self.server_paths())
        res = subprocess.run([sys.executable, LESSONS, "--cwd", proj, "add", "--when", "editing api",
                              "--right", f"use zod here {time.time_ns()}"], capture_output=True, text=True,
                             env=self.env, timeout=60, stdin=subprocess.DEVNULL)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertNotIn("shared memory", res.stdout)
        self.assertEqual(self.outbox(), [])
        self.assertEqual(set(self.server_paths()), before)

    @unittest.skipIf(REAL_URL, "the stand-in server is needed to fake a redirect")
    def test_redirect_is_not_followed(self):
        self.setup_server()
        self.fake.redirect = True
        text, _ = self.start()
        self.assertIn("cached copy from", text)

    def test_forget_removes_local_files(self):
        self.setup_server()
        self.assertEqual(self.run_cmd("forget").returncode, 0)
        self.assertFalse(os.path.exists(os.path.join(self.base, "token")))
        text, _ = self.start()
        self.assertEqual(text, "")


if __name__ == "__main__":
    unittest.main(verbosity=1)
