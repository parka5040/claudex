#!/usr/bin/env python3
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import select
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request

sys.dont_write_bytecode = True
from fake_openai import FakeOpenAI, ISSUER, SCOPE, TERMINAL, compact, event

HELPER = Path(__file__).resolve().parents[2] / "plugin/bin/claudex-openai"
BODY = b'{"model":"gpt-6-luna","stream":true,"store":false}'
DELTA = {"type": "response.output_text.delta", "delta": "hello"}
TERMINAL_CODES = ("invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired",
                  "refresh_token_invalidated", "refresh_token_reused")


def setUpModule():
    global suite_dir
    suite_dir = tempfile.TemporaryDirectory(prefix="claudex-openai-suite-")
    if not suite_dir.name or not Path(suite_dir.name).is_dir():
        raise RuntimeError("could not allocate the test directory")
    unittest.addModuleCleanup(suite_dir.cleanup)


class HelperTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=suite_dir.name)
        if not tmp.name or not Path(tmp.name).is_dir():
            raise RuntimeError("could not allocate the test directory")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cred = self.root / "config/claudex"
        self.auth = self.cred / "auth.json"
        self.reg = self.cred / "siwc-registration.json"
        self.pending = self.cred / "login.pending"
        self.model_cache = self.root / "state/claudex/models.json"
        self.server = FakeOpenAI()
        self.addCleanup(self.server.close)
        self.env = dict(PATH=os.defpath, LANG="C.UTF-8", HOME=str(self.root / "home"),
                        XDG_CONFIG_HOME=str(self.root / "config"), XDG_STATE_HOME=str(self.root / "state"),
                        CLAUDEX_STATE_DIR=str(self.root / "state/claudex"),
                        CLAUDEX_TEST="1", CLAUDEX_TEST_API=self.server.url, CLAUDEX_TEST_AUTH=self.server.url,
                        CLAUDEX_TEST_BACKOFF="0.01,0.02", http_proxy="http://127.0.0.1:1",
                        https_proxy="http://127.0.0.1:1", no_proxy="")
        for key in ("HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "CLAUDEX_STATE_DIR"):
            Path(self.env[key]).mkdir(parents=True, exist_ok=True)
        self.captures = []
        self.addCleanup(self.assert_no_leaks)

    def assert_no_leaks(self):
        with self.server.lock:
            secrets = tuple(value.encode() for value in self.server.secrets)
        for data in self.captures:
            self.assertTrue(all(secret not in data for secret in secrets), "a synthetic credential leaked")

    def spawn(self, *args, env=None, data=None):
        self.assertTrue(HELPER.is_file(), "helper not implemented")
        if args == ("login",):
            args += ("--no-browser",)
        argv = (sys.executable, "-I", str(HELPER), *args)
        self.captures.append(b"\0".join(os.fsencode(arg) for arg in argv))
        process = subprocess.Popen(argv, cwd=self.root, env=self.env | (env or {}),
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   bufsize=0)
        self.addCleanup(self.reap, process)
        if data is not None:
            process.stdin.write(data)
            process.stdin.close()
            process.stdin = None
        return process

    def reap(self, process):
        if process.poll() is None:
            process.kill()
        if process.stdout is not None and not process.stdout.closed:
            self.finish(process)
        else:
            process.wait(timeout=3)
        for f in (process.stdin, process.stdout, process.stderr):
            if f is not None:
                f.close()

    def finish(self, process, data=None, timeout=4):
        out, err = process.communicate(input=data, timeout=timeout)
        out, err = out or b"", err or b""
        self.captures.extend((out, err))
        self.assert_no_leaks()
        self.assertNotIn(b"Traceback", err)
        return process.returncode, out, err

    def run_helper(self, *args, env=None, data=None, expected=0):
        return self.check(self.finish(self.spawn(*args, env=env), data=data), expected)

    def check(self, result, expected=0):
        code, out, err = result
        self.assertEqual(code, expected, err.decode(errors="replace"))
        if expected > 0:
            self.assertEqual(len(err.decode().splitlines()), 1)
            self.assertLessEqual(len(err.decode().rstrip("\n")), 300)
        else:
            self.assertEqual(err, b"")
        return out, err

    def line(self, process, timeout=3):
        fd = process.stdout.fileno()
        deadline = time.monotonic() + timeout
        line = bytearray()
        while select.select([fd], [], [], max(0, deadline - time.monotonic()))[0]:
            part = os.read(fd, 1)
            line += part
            if not part or part == b"\n":
                break
        self.captures.append(bytes(line))
        self.assert_no_leaks()
        self.assertTrue(line.endswith(b"\n"), "no complete output line")
        return bytes(line)

    def start_login(self):
        process = self.spawn("login")
        line = self.line(process)
        self.assertTrue(line.startswith(b"URL "))
        url = urllib.parse.urlsplit(line[4:].strip().decode())
        self.assertEqual(url.path, "/api/accounts/authorize")
        self.assertEqual(url.netloc, urllib.parse.urlsplit(self.server.url).netloc)
        q = {k: v[0] for k, v in urllib.parse.parse_qs(url.query).items()}
        self.assertEqual(q["scope"], SCOPE)
        self.assertEqual(q["resource"], "https://api.openai.com/v1")
        self.assertEqual(q["response_type"], "code")
        self.assertEqual(q["code_challenge_method"], "S256")
        self.assertNotEqual(q["state"], q["nonce"])
        redirect = urllib.parse.urlsplit(q["redirect_uri"])
        self.assertEqual((redirect.scheme, redirect.hostname, redirect.path), ("http", "127.0.0.1", "/auth/callback"))
        for hint in ("id_token_hint", "login_hint"):
            self.assertNotIn(hint, q)
        return process, q

    def callback(self, q, **params):
        supplied = dict(state=q["state"]) | params
        if "error" not in supplied and "code" not in supplied:
            supplied["code"] = self.server.callback_code(q)
        url = q["redirect_uri"] + "?" + urllib.parse.urlencode(supplied)
        browser = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with browser.open(url, timeout=3) as response:
                status, body = response.status, response.read()
        except urllib.error.HTTPError as exc:
            with exc:
                status, body = exc.code, exc.read()
        self.captures.append(body)
        return status

    def login(self):
        process, q = self.start_login()
        self.assertEqual(self.callback(q, client_id="issued-client"), 200)
        out, _ = self.check(self.finish(process))
        self.assertEqual(out, b"OK signed in\n")
        return q

    def seed(self, **kw):
        self.cred.mkdir(mode=0o700, parents=True, exist_ok=True)
        obj = self.server.seed(**kw)
        tmp = self.auth.with_suffix(".seed")
        tmp.write_text(json.dumps(obj))
        tmp.chmod(0o600)
        tmp.replace(self.auth)
        return obj

    def request(self, *, data=BODY, expected=0):
        return self.run_helper("request", data=data, expected=expected)

    def expire(self, seconds=0):
        return self.seed(expires_at=int(time.time()) + seconds)

    def read_auth(self):
        return json.loads(self.auth.read_bytes())

    def wait_for(self, predicate, timeout=3):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            value = predicate()
            if value:
                return value
            threading.Event().wait(0.01)
        self.fail("timed out waiting for test gate")

    def gate(self):
        gate = threading.Event()
        self.addCleanup(gate.set)
        return gate

    def test_01_registration_reuse(self):
        seen = []

        def record(h, fields):
            seen.append(json.loads(self.reg.read_bytes()))

        self.server.on_code = record
        first = self.login()
        second = self.login()
        self.assertEqual(first["client_id"], "dynamic_agent_client")
        self.assertEqual(first["agent_name_hint"], "claudex")
        self.assertEqual(second["client_id"], "issued-client")
        self.assertNotIn("agent_name_hint", second)
        self.assertTrue(first["ext_agent_host_id"].startswith("urn:uuid:"))
        self.assertEqual(first["ext_agent_host_id"], second["ext_agent_host_id"])
        self.assertEqual(seen, [dict(client_id="issued-client", ext_agent_host_id=first["ext_agent_host_id"])] * 2)

    def test_02_callback_and_scope(self):
        process, q = self.start_login()
        self.assertEqual(self.callback(q, state="wrong"), 400)
        self.assertIsNone(process.poll())
        self.assertEqual(self.callback(q, client_id="issued-client"), 200)
        self.check(self.finish(process))
        process, q = self.start_login()
        self.callback(q, client_id="different")
        self.check(self.finish(process), 1)
        self.assertEqual(len(self.server.exchanges), 1)
        process, q = self.start_login()
        self.assertEqual(self.callback(q, error="access_denied"), 200)
        self.check(self.finish(process), 6)
        self.server.scope = "openid profile"
        process, q = self.start_login()
        self.callback(q)
        _, err = self.check(self.finish(process), 1)
        self.assertIn(b"plan use was not allowed", err)

    def test_02_token_exchange_connection_failure_exits_one(self):
        self.server.on_code = lambda h, fields: True
        process, q = self.start_login()
        self.callback(q, client_id="issued-client")
        self.check(self.finish(process), 1)
        self.assertFalse(self.auth.exists())
        self.assertFalse(self.pending.exists())

    def test_03_rs256_verification(self):
        self.login()
        baseline = self.auth.read_bytes()
        for mode in ("signature", "none", "hs256", "aud", "iss", "exp", "nonce", "kid", "padding", "small-key"):
            with self.subTest(mode=mode):
                self.server.bad_id = mode
                process, q = self.start_login()
                self.callback(q)
                self.check(self.finish(process), 1)
                self.assertTrue(self.auth.read_bytes() == baseline)

    def test_04_private_atomic_auth_and_status(self):
        self.assertEqual(json.loads(self.run_helper("auth-status")[0]), {"state": "none", "days_left": None})
        self.login()
        self.assertEqual(stat.S_IMODE(self.cred.stat().st_mode), 0o700)
        with self.auth.open("rb") as old:
            self.assertEqual(stat.S_IMODE(os.fstat(old.fileno()).st_mode), 0o600)
            first = json.load(old)
            self.assertEqual(set(first), {"v", "login_id", "generation", "client_id", "access_token",
                                         "refresh_token", "scope", "expires_at", "refresh_expires_at",
                                         "saved_at", "needs_login"})
            self.assertEqual(first["scope"], SCOPE)
            self.assertEqual(first["client_id"], "issued-client")
            self.assertEqual(first["expires_at"] - first["saved_at"], 3600)
            self.assertEqual(first["refresh_expires_at"] - first["saved_at"], 86400 * 30)
            self.login()
            self.assertNotEqual(os.fstat(old.fileno()).st_ino, self.auth.stat().st_ino)
            old.seek(0)
            self.assertTrue(json.load(old) == first)
            self.assertFalse(self.read_auth()["login_id"] == first["login_id"])
        self.assertTrue(all(p.name in {"auth.json", "auth.lock", "siwc-registration.json"} for p in self.cred.iterdir()))
        self.expire(-60)
        status = json.loads(self.run_helper("auth-status")[0])
        self.assertEqual(status["state"], "ok")
        self.assertIn(status["days_left"], (29, 30))
        self.seed(refresh_expires_at=int(time.time()) - 1)
        self.assertEqual(json.loads(self.run_helper("auth-status")[0])["state"], "expired")
        self.assertEqual(len(self.server.refreshes), 0)

    def test_05_expires_soon_and_eight_refresh_waiters(self):
        self.expire(310)
        self.request()
        self.assertEqual(len(self.server.refreshes), 0)
        self.expire(295)
        self.request()
        self.assertEqual(len(self.server.refreshes), 1)
        self.expire()
        processes = [self.spawn("request", data=BODY) for _ in range(8)]
        for p in processes:
            self.check(self.finish(p))
        self.assertTrue((self.cred / "auth.lock").is_file())
        self.assertEqual(len(self.server.refreshes), 2)
        self.assertEqual(self.read_auth()["generation"], 1)

    def test_05_terminal_and_temporary_refresh(self):
        for code in TERMINAL_CODES:
            with self.subTest(code=code):
                self.expire()
                self.server.on_refresh = lambda h, _: (h.reply(400, {"error": code}) or True)
                _, err = self.request(expected=3)
                self.assertEqual(err, b"ChatGPT sign-in expired; run /claudex login\n")
                self.assertTrue(self.read_auth()["needs_login"])
                n = len(self.server.refreshes)
                self.request(expected=3)
                self.assertEqual(len(self.server.refreshes), n)
        for mode in ("http", "network"):
            self.expire()
            old = self.auth.read_bytes()
            n = len(self.server.refreshes)
            self.server.on_refresh = lambda h, _: (h.reply(503, {"error": "busy"}) if mode == "http" else None) or True
            self.request(expected=5)
            self.assertTrue(old == self.auth.read_bytes())
            self.assertEqual(len(self.server.refreshes), n + 1)

    def test_06_live_multiline_stream_and_large_body(self):
        self.seed()
        release = self.gate()

        def stream(h, _):
            def chunk(part):
                h.wfile.write(f"{len(part):x}\r\n".encode() + part + b"\r\n")
            h.headers_for(200, "text/event-stream", Transfer_Encoding="chunked")
            chunk(b": comment\r")
            chunk(b"\n\r\nevent: ignored\r\ndata: {\"type\":\"response.output_text.delta\",\r\n"
                  b"data: \"delta\":\"hello\"}\r\n\r\n")
            release.wait(3)
            chunk(event(dict(DELTA, delta="x" * (6 * 1024 * 1024))) + event(TERMINAL) + b"data: [DONE]\n\n")
            h.wfile.write(b"0\r\n\r\n")

        self.server.on_request = stream
        # The helper must not reserialize the body, or decode it before sending it.
        data = b"\xff" + b"y" * (5 * 1024 * 1024 - 1)
        p = self.spawn("request", data=data)
        self.assertEqual(json.loads(self.line(p)), DELTA)
        self.assertIsNone(p.poll())
        release.set()
        out, _ = self.check(self.finish(p))
        large, terminal = out.splitlines()
        self.assertEqual(len(json.loads(large)["delta"]), 6 * 1024 * 1024)
        self.assertEqual(json.loads(terminal), TERMINAL)
        authz, size, digest = self.server.requests[-1]
        self.assertEqual(size, len(data))
        self.assertEqual(digest, hashlib.sha256(data).digest())

    def test_06_request_retries_and_exit_codes(self):
        self.seed()
        for failure in (502, 503, None):
            with self.subTest(failure=failure):
                start = len(self.server.requests)

                def temporary(h, n):
                    if n > start + 2:
                        h.stream(event(TERMINAL))
                    elif failure:
                        h.reply(failure, {"error": {"code": "overloaded", "message": "try again"}})

                self.server.on_request = temporary
                self.request()
                self.assertEqual(len(self.server.requests) - start, 3)
        self.server.on_request = lambda h, _: h.reply(503, {"error": {"code": "overloaded", "message": "try again"}})
        start = len(self.server.requests)
        _, err = self.request(expected=5)
        self.assertIn(b"overloaded", err)
        self.assertIn(b"try again", err)
        self.assertEqual(len(self.server.requests), start + 3)
        self.server.on_request = lambda h, _: h.reply(429, {"error": {"code": "usage_limit_reached", "message": "stop"}})
        _, err = self.request(expected=4)
        self.assertIn(b"https://chatgpt.com/settings/usage", err)
        self.assertIn(b"usage_limit_reached", err)
        self.server.on_request = lambda h, _: h.stream(event(DELTA))
        start = len(self.server.requests)
        out, _ = self.request(expected=7)
        self.assertEqual(json.loads(out), DELTA)
        self.assertEqual(len(self.server.requests), start + 1)

        def cut_chunked(h, _):
            first = event(DELTA)
            h.headers_for(200, "text/event-stream", Transfer_Encoding="chunked")
            h.wfile.write(f"{len(first):x}\r\n".encode() + first + b"\r\n")
            # Closing without the zero-length chunk is a transport error, not a clean EOF.

        self.server.on_request = cut_chunked
        start = len(self.server.requests)
        out, _ = self.request(expected=7)
        self.assertEqual(json.loads(out), DELTA)
        self.assertEqual(len(self.server.requests), start + 1)
        self.server.on_request = lambda h, _: h.stream(event(TERMINAL) * 2)
        self.request(expected=7)
        for kind in ("response.incomplete", "response.failed"):
            self.server.on_request = lambda h, _: h.stream(event({"type": kind}))
            self.request()

    def test_06_retry_stops_if_login_changes_during_backoff(self):
        for change in ("logout", "new-login", "needs-login"):
            with self.subTest(change=change):
                old = self.seed()
                start = len(self.server.requests)
                sent = threading.Event()

                def temporarily_unavailable(h, number):
                    if number == start + 1:
                        h.reply(503, {"error": {"code": "overloaded"}})
                        sent.set()
                    else:
                        h.stream(event(TERMINAL))

                self.server.on_request = temporarily_unavailable
                process = self.spawn("request", env={"CLAUDEX_TEST_BACKOFF": "1.5,0.01"}, data=BODY)
                self.assertTrue(sent.wait(3))
                if change == "logout":
                    self.run_helper("logout")
                elif change == "new-login":
                    self.login()
                else:
                    self.seed(**(old | {"needs_login": True}))
                out, _ = self.check(self.finish(process), 3)
                self.assertEqual(out, b"")
                self.assertEqual(len(self.server.requests), start + 1)
        self.assertEqual(len(self.server.refreshes), 0)

    def test_06_retry_adopts_rotated_access_token_during_backoff(self):
        old = self.seed()
        sent = threading.Event()

        def temporarily_unavailable(h, number):
            if number == 1:
                h.reply(503, {"error": {"code": "overloaded"}})
                sent.set()
            else:
                h.stream(event(TERMINAL))

        self.server.on_request = temporarily_unavailable
        process = self.spawn("request", env={"CLAUDEX_TEST_BACKOFF": "0.5,0.01"}, data=BODY)
        self.assertTrue(sent.wait(3))
        latest = self.seed(login_id=old["login_id"], generation=1)
        out, _ = self.check(self.finish(process))
        self.assertEqual(json.loads(out), TERMINAL)
        self.assertEqual(len(self.server.requests), 2)
        self.assertTrue(self.server.requests[1][0] == "Bearer " + latest["access_token"], "retry used stale access token")
        self.assertEqual(len(self.server.refreshes), 0)

    def test_06_failure_events_sanitize_only_error_fields(self):
        self.seed()
        # A JWT-shaped value, unrelated to any credential the helper loaded.
        jwt_shape = "syntheticHeader.syntheticClaims.syntheticSignature"
        line_breaks = "\x00\x1b\r\n\u2028\u2029\u202e"
        error = {"code": "test_" + line_breaks + jwt_shape,
                 "message": "report " + jwt_shape + line_breaks + "x" * 400}
        cleaned = {"code": "test_[redacted]", "message": ("report [redacted]" + "x" * 400)[:300]}
        ordinary = [dict(DELTA, delta=error["message"]),
                    {"type": "response.function_call_arguments.delta", "delta": json.dumps(error)},
                    {"type": "response.output_item.done", "item": {"type": "reasoning", "encrypted_content": jwt_shape}}]
        for failure, expected in (
            ({"type": "error", **error, "error": error, "param": jwt_shape},
             {"type": "error", **cleaned, "error": cleaned, "param": jwt_shape}),
            ({"type": "response.failed", "response": {"error": error, "id": jwt_shape}},
             {"type": "response.failed", "response": {"error": cleaned, "id": jwt_shape}}),
        ):
            with self.subTest(kind=failure["type"]):
                tail = [TERMINAL] if failure["type"] == "error" else []
                self.server.on_request = lambda h, _: h.stream(*(event(x) for x in ordinary + [failure] + tail))
                out, _ = self.request()
                self.assertEqual(out.splitlines(), [compact(x) for x in ordinary + [expected] + tail])

    def test_06_error_event_ends_the_stream_and_reaches_the_mod(self):
        self.seed()
        error = {"type": "error", "code": "subscription_sharing_usage_limit_exceeded", "message": "Usage limit reached."}
        failed = {"type": "response.failed", "response": {"error": {"code": "x", "message": "y"}}}
        for events in ([DELTA, error], [DELTA, error, failed]):
            self.server.on_request = lambda h, _: h.stream(b"".join(map(event, events)))
            out, err = self.request()
            self.assertEqual([json.loads(line) for line in out.splitlines()], events)
            self.assertEqual(err, b"")
        self.server.on_request = lambda h, _: h.stream(event(failed) + event(failed))
        self.request(expected=7)

    def test_06_request_limits_and_disconnect(self):
        self.seed()
        self.request(data=b"x" * (32 * 1024 * 1024 + 1), expected=7)
        self.assertEqual(len(self.server.requests), 0)
        self.server.on_request = lambda h, _: h.stream(b"data: " + b"x" * (16 * 1024 * 1024 + 1) + b"\n\n")
        self.request(expected=7)
        self.server.on_request = lambda h, _: h.stream(event(TERMINAL)[:-1])
        self.request(expected=7)
        release = self.gate()

        def stream(h, _):
            h.stream(event(DELTA))
            release.wait(3)

        self.server.on_request = stream
        p = self.spawn("request", data=BODY)
        self.assertEqual(json.loads(self.line(p)), DELTA)
        p.terminate()
        self.assertEqual(self.finish(p, timeout=1), (-signal.SIGTERM, b"", b""))
        p = self.spawn("request")
        p.stdout.close()
        p.stdout = None
        self.check(self.finish(p, data=BODY, timeout=1))
        release.set()

    def test_07_models_selection_cache_and_fallback(self):
        self.seed()
        fallback = json.loads(self.run_helper("models", "--cached")[0])
        self.assertEqual(fallback["source"], "fallback")
        self.assertEqual(self.server.models_calls, 0)
        self.assertEqual({k: v["slug"] for k, v in fallback["models"].items()},
                         dict(luna="gpt-6-luna", terra="gpt-6.1-terra", sol="gpt-6.2-sol", astra="gpt-6.3-astra"))
        self.assertTrue(fallback["models"]["astra"]["persistent"])

        def row(slug, **kw):
            return dict(slug=slug, visibility="list", context_window=1000) | kw

        self.server.catalog = [row("gpt-6.1-sol"), row("gpt-6.10-sol", supported_reasoning_levels=[{"effort": "persistent"}]),
                               row("gpt-5.6-terra"), row("gpt-5-luna"), row("gpt-6.3-astra"),
                               row("gpt-9-luna", visibility="hide"), row("gpt-9-sol", supported_in_api=False),
                               row("gpt-9-astra\x00")]
        backend = json.loads(self.run_helper("models")[0])
        self.assertEqual(backend["source"], "backend")
        self.assertEqual(backend["models"]["astra"]["slug"], "gpt-6.3-astra")
        self.assertFalse(backend["models"]["astra"]["persistent"])
        self.assertEqual(backend["models"]["sol"], dict(slug="gpt-6.10-sol", persistent=True, context=1000))
        for family in ("luna", "terra"):
            self.assertEqual(backend["models"][family], backend["models"]["sol"])
        self.assertEqual(json.loads(self.run_helper("models", "--cached")[0])["source"], "cache")
        self.assertEqual(json.loads(self.run_helper("models")[0])["source"], "cache")
        self.assertEqual(self.server.models_calls, 1)
        cache = json.loads(self.model_cache.read_bytes())
        self.model_cache.write_text(json.dumps(dict(cache, saved_at=int(time.time()) - 21601)))
        self.server.models_status = 503
        self.assertEqual(json.loads(self.run_helper("models")[0])["source"], "cache")
        self.assertEqual(self.server.models_calls, 2)
        self.server.models_status = 200
        self.server.catalog = [row("gpt-7-luna")]
        models = json.loads(self.run_helper("models")[0])["models"]
        self.assertEqual(models["sol"]["slug"], "gpt-6.2-sol")
        self.assertEqual(models["terra"], models["sol"])

    def test_07_model_rejection_forces_revalidation(self):
        self.seed()
        self.server.catalog = [dict(visibility="list", slug=slug) for slug in ("gpt-6.1-luna", "gpt-6-luna", "gpt-6.2-sol")]
        models, _ = self.run_helper("models")
        self.assertEqual(json.loads(models)["models"]["luna"]["slug"], "gpt-6.1-luna")
        self.server.on_request = lambda h, _: h.reply(404, {"error": {"code": "model_not_found", "message": "unknown model"}})
        self.request(data=BODY.replace(b"gpt-6-luna", b"gpt-6.1-luna"), expected=7)
        models, _ = self.run_helper("models")
        self.assertEqual(json.loads(models)["models"]["luna"]["slug"], "gpt-6-luna")
        self.assertEqual(self.server.models_calls, 2)
        cache = json.loads(self.model_cache.read_bytes())
        self.model_cache.write_text(json.dumps(dict(cache, rejected={"gpt-6.1-luna": int(time.time()) - 1})))
        models, _ = self.run_helper("models", "--cached")
        self.assertEqual(json.loads(models)["models"]["luna"]["slug"], "gpt-6.1-luna")
        self.server.on_request = lambda h, _: h.reply(400, {"error": {"code": "invalid_value", "message":
            "The model 'gpt-6.1-luna' is not supported by this endpoint."}})
        self.request(data=BODY.replace(b"gpt-6-luna", b"gpt-6.1-luna"), expected=7)
        models, _ = self.run_helper("models")
        self.assertEqual(json.loads(models)["models"]["luna"]["slug"], "gpt-6-luna")
        self.assertEqual(self.server.models_calls, 3)

    def test_07_slug_first_model_rejection_matches_only_requested_slug(self):
        self.seed()
        slug = "gpt-6.1-luna"
        body = BODY.replace(b"gpt-6-luna", slug.encode())
        self.server.catalog = [dict(visibility="list", slug=s) for s in (slug, "gpt-6-luna", "gpt-6.2-sol")]
        self.run_helper("models")
        initial = self.model_cache.read_bytes()

        def unsupported(named):
            self.server.on_request = lambda h, _: h.reply(400, {"error": {"code": "invalid_value", "message":
                f"The '{named}' model is not supported when using Codex with a ChatGPT account."}})
            self.request(data=body, expected=7)

        for other in ("gpt-6.2-luna", slug + "-preview", "other-" + slug, slug.upper()):
            with self.subTest(named=other):
                unsupported(other)
                self.assertEqual(self.model_cache.read_bytes(), initial)
        models, _ = self.run_helper("models")
        self.assertEqual(json.loads(models)["models"]["luna"]["slug"], slug)
        self.assertEqual(self.server.models_calls, 1)
        unsupported(slug)
        self.assertEqual(set(json.loads(self.model_cache.read_bytes())["rejected"]), {slug})
        models, _ = self.run_helper("models")
        self.assertEqual(json.loads(models)["models"]["luna"]["slug"], "gpt-6-luna")
        self.assertEqual(self.server.models_calls, 2)

    def test_08_logout_revokes_keeps_registration_and_logs_out_offline(self):
        self.login()
        current = self.read_auth()
        self.assertEqual(self.run_helper("logout")[0], b"OK signed out\n")
        self.assertFalse(self.auth.exists())
        self.assertTrue(self.reg.is_file())
        self.assertEqual(len(self.server.revocations), 1)
        revocation = self.server.revocations[0]
        self.assertTrue(revocation["token"] == current["refresh_token"])
        self.assertTrue(current["refresh_token"] not in self.server.granted_refresh)
        self.assertEqual(revocation["token_type_hint"], "refresh_token")
        self.assertEqual(revocation["client_id"], "issued-client")
        self.login()
        self.server.drop_revoke = True
        self.assertEqual(self.run_helper("logout")[0], b"OK signed out locally; remote revocation not confirmed\n")
        self.assertFalse(self.auth.exists())
        self.assertTrue(self.reg.is_file())

    def test_09_concurrent_401s_replay_once_same_login(self):
        old = self.seed()
        all_arrived = threading.Barrier(8, timeout=3)

        def rejected(h, _):
            if h.headers["Authorization"] == "Bearer " + old["access_token"]:
                all_arrived.wait()
                h.reply(401, {"error": {"code": "invalid_token", "message": "refresh it"}})
            else:
                h.stream(event(TERMINAL))

        self.server.on_request = rejected
        children = [self.spawn("request", data=BODY) for _ in range(8)]
        for child in children:
            self.check(self.finish(child))
        self.assertEqual(len(self.server.refreshes), 1)
        self.assertEqual(len(self.server.requests), 16)
        self.server.on_request = lambda h, _: h.reply(401, {"error": {"code": "invalid_token", "message": "bad"}})
        self.request(expected=3)
        self.assertEqual(len(self.server.refreshes), 2)
        self.assertEqual(len(self.server.requests), 18)

    def test_09_parent_term_preserves_rotation(self):
        for at in ("before-grant", "during-grant", "after-rotation"):
            with self.subTest(at=at):
                self.expire()
                arrived, release = threading.Event(), self.gate()

                def pause():
                    arrived.set()
                    release.wait(3)

                def refresh(h, fields):
                    if at == "before-grant":
                        arrived.set()
                    elif at == "during-grant":
                        pause()
                    self.server.rotate(h, fields, pause if at == "after-rotation" else None)
                    return True

                self.server.on_refresh = refresh
                with (self.cred / "auth.lock").open("a") as lock:
                    if at == "before-grant":
                        fcntl.flock(lock, fcntl.LOCK_EX)
                    p = self.spawn("request", data=BODY)
                    children = Path(f"/proc/{p.pid}/task/{p.pid}/children")

                    def detached():
                        ids = children.read_text().split()
                        if ids and os.getsid(int(ids[0])) == int(ids[0]):
                            return int(ids[0])

                    worker = self.wait_for(detached)
                    if at == "before-grant":
                        self.assertFalse(arrived.wait(0.15), "worker reached the grant while auth.lock was held")
                    else:
                        self.assertTrue(arrived.wait(3))
                    self.captures.append(Path(f"/proc/{worker}/cmdline").read_bytes())
                    if at != "before-grant":
                        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
                            os.kill(worker, sig)
                    p.terminate()
                    self.assertEqual(self.finish(p, timeout=1)[0], -signal.SIGTERM)
                release.set()
                self.wait_for(lambda: self.read_auth()["generation"] == 1)
                self.assertTrue(self.read_auth()["refresh_token"] in self.server.granted_refresh)
                self.request()
        self.assertEqual(len(self.server.refreshes), 3)

    def test_09_logout_waits_for_refresh_and_revokes_rotation(self):
        old = self.expire()
        arrived, release = threading.Event(), self.gate()

        def refresh(h, fields):
            def pause():
                arrived.set()
                release.wait(3)
            self.server.rotate(h, fields, pause)
            return True

        self.server.on_refresh = refresh
        p = self.spawn("request", data=BODY)
        self.assertTrue(arrived.wait(3))
        logout = self.spawn("logout")
        self.assertTrue(self.auth.exists())
        release.set()
        self.check(self.finish(logout))
        self.finish(p)  # May observe either the rotated state or the completed logout.
        self.assertFalse(self.auth.exists())
        self.assertEqual(len(self.server.revocations), 1)
        self.assertTrue(self.server.revocations[0]["token"] != old["refresh_token"])

    def test_09_login_superseded_during_token_exchange(self):
        for by in ("logout", "another-login"):
            with self.subTest(by=by):
                p, q = self.start_login()
                arrived, release = threading.Event(), self.gate()

                def code(h, fields):
                    arrived.set()
                    release.wait(3)

                self.server.on_code = code
                self.callback(q, client_id="issued-client")
                self.assertTrue(arrived.wait(3))
                self.server.on_code = None
                if by == "logout":
                    self.run_helper("logout")
                    newer = None
                else:
                    self.login()
                    newer = self.auth.read_bytes()
                release.set()
                _, err = self.check(self.finish(p), 1)
                self.assertIn(b"superseded", err)
                self.assertFalse(self.pending.exists())
                self.assertTrue((self.auth.read_bytes() if self.auth.exists() else None) == newer)

    def test_09_401_never_crosses_login_id(self):
        self.seed()
        arrived, release = threading.Event(), self.gate()

        def reject(h, _):
            arrived.set()
            release.wait(3)
            h.reply(401, {})

        self.server.on_request = reject
        p = self.spawn("request", data=BODY)
        self.assertTrue(arrived.wait(3))
        self.login()
        release.set()
        self.check(self.finish(p), 3)
        self.assertEqual(len(self.server.refreshes), 0)
        self.assertEqual(len(self.server.requests), 1)

    def test_10_redirect_proxy_and_override_guards(self):
        self.seed()
        self.request()  # https_proxy points at an unavailable port.
        self.server.on_request = lambda h, _: h.reply(307, {}, Location=self.server.url + "/responses")
        self.request(expected=7)
        self.assertEqual(len(self.server.requests), 2)
        for invalid in ("http://192.0.2.1:9", "https://127.0.0.1:9", "http://localhost:9",
                        self.server.url + "/other", self.server.url + "?x=y", "http://127.0.0.1:99999"):
            with self.subTest():
                self.run_helper("request", env={"CLAUDEX_TEST_API": invalid}, data=BODY, expected=7)
        self.run_helper("auth-status", env={"CLAUDEX_TEST_AUTH": "http://localhost:9"}, expected=1)
        proc = self.spawn("login", env={"CLAUDEX_TEST": "", "CLAUDEX_TEST_API": "invalid",
                                        "CLAUDEX_TEST_AUTH": "invalid", "CLAUDEX_TEST_BACKOFF": "invalid"})
        self.assertTrue(self.line(proc).startswith(f"URL {ISSUER}/api/accounts/authorize?".encode()))
        self.run_helper("logout", env={"CLAUDEX_TEST_API": self.server.url, "CLAUDEX_TEST_AUTH": self.server.url})
        _, err = self.check(self.finish(proc, timeout=1), 1)
        self.assertIn(b"superseded", err)
        # A symlink within the disposable directory exercises the canonical guard
        # without creating, opening or deleting anything at the passwd-derived root.
        alternative = self.root / "alt-config"
        alternative.mkdir()
        (alternative / "claudex").symlink_to(Path(pwd.getpwuid(os.getuid()).pw_dir) / ".config/claudex")
        self.run_helper("auth-status", env={"XDG_CONFIG_HOME": str(alternative)}, expected=1)

    def test_10_error_sanitizing_and_symlink_refusal(self):
        auth = self.seed()
        shaped = ".".join(self.server.secret() for _ in range(3))
        self.server.on_request = lambda h, _: h.reply(400, {"error": {"code": "bad_input", "message":
            "see platform.openai.com, reflected " + auth["access_token"] + " and " + shaped + "\x00\x1b\r\n\u2028" + "x" * 400}})
        _, err = self.request(expected=7)
        self.assertIn(b"bad_input", err)
        self.assertIn(b"[redacted]", err)
        self.assertIn(b"platform.openai.com", err)
        self.assertFalse(any(byte in err for byte in (b"\x00", b"\x1b", b"\r")))
        self.server.on_code = lambda h, _: h.reply(400, {"error": "invalid_grant", "error_description": "no details"}) or True
        p, q = self.start_login()
        self.callback(q, client_id="issued-client")
        _, err = self.check(self.finish(p), 1)
        self.assertIn(b"invalid_grant", err)
        self.assertNotIn(b"no details", err)
        target = self.root / "keep"
        self.auth.replace(target)
        self.auth.symlink_to(target)
        self.request(expected=7)
        self.run_helper("logout", expected=1)
        self.run_helper("login", expected=1)
        self.assertTrue(self.auth.is_symlink() and target.is_file())
        self.assertEqual(len(self.server.requests), 1)

    def test_10_hardens_process_before_initializing_paths(self):
        code = """import ctypes, resource, runpy, sys
main = runpy.run_path(sys.argv[1])['main']
def check():
    assert resource.getrlimit(resource.RLIMIT_CORE) == (0, 0)
    assert ctypes.CDLL(None).prctl(3, 0, 0, 0, 0) == 0  # PR_GET_DUMPABLE
    print('protected')
    raise SystemExit(0)
main.__globals__['Paths'] = check
main(['auth-status'])
"""
        argv = (sys.executable, "-I", "-c", code, str(HELPER))
        self.captures.append(b"\0".join(os.fsencode(arg) for arg in argv))
        p = subprocess.Popen(argv, cwd=self.root, env=self.env,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL)
        self.addCleanup(self.reap, p)
        self.assertEqual(self.check(self.finish(p))[0], b"protected\n")

    def test_11_no_leaks_including_stream_reflection_or_login_hints(self):
        auth = self.seed()
        self.server.on_request = lambda h, _: h.stream(event(dict(DELTA, delta=auth["access_token"])), event(TERMINAL))
        out, _ = self.request()
        self.assertEqual(json.loads(out.splitlines()[0])["delta"], "[redacted]")
        self.login()  # start_login and the per-test capture audit check hints and tokens.
        for fields in self.server.exchanges:
            self.assertNotIn("id_token_hint", fields)
            self.assertNotIn("login_hint", fields)

    def test_instructions_regular_utf8_bounded_and_not_auth_inode(self):
        self.seed()
        instructions = self.root / "CLAUDE.md"
        cmd = ("instructions", "--cwd", str(self.root))
        self.assertEqual(self.run_helper(*cmd)[0], b"")
        instructions.write_bytes(b"a" * 65535 + "é".encode() + b"more")
        self.assertEqual(self.run_helper(*cmd)[0], b"a" * 65535)
        instructions.unlink()
        instructions.symlink_to(self.auth)
        self.assertEqual(self.run_helper(*cmd)[0], b"")
        instructions.unlink()
        os.link(self.auth, instructions)
        self.assertEqual(self.run_helper(*cmd)[0], b"")
        instructions.unlink()
        os.mkfifo(instructions)
        self.assertEqual(self.run_helper(*cmd)[0], b"")


if __name__ == "__main__":
    unittest.main()
