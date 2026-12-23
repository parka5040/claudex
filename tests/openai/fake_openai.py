"""Loopback-only SIWC fixture; all key material and tokens are made in memory."""
import base64
import functools
import hashlib
import http.server
import json
import random
import secrets
import threading
import time
import urllib.parse

SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
ISSUER = "https://auth.openai.com"
TERMINAL = {"type": "response.completed", "response": {}}


def b64(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def compact(obj):
    return json.dumps(obj, separators=(",", ":")).encode()


@functools.lru_cache(maxsize=1)
def rsa_key():
    rng = random.Random(2048)
    exponent = 65537

    def prime():
        while True:
            n = rng.getrandbits(1024) | (3 << 1022) | 1
            if (n - 1) % exponent == 0:
                continue
            if any(n % p == 0 for p in range(3, 1000, 2)):
                continue
            d, s = n - 1, 0
            while d % 2 == 0:
                d //= 2
                s += 1
            for _ in range(24):
                x = pow(rng.randrange(2, n - 1), d, n)
                if x == 1 or x == n - 1:
                    continue
                for _ in range(s - 1):
                    x = x * x % n
                    if x == n - 1:
                        break
                else:
                    break
            else:
                return n

    p, q = prime(), prime()
    return p * q, exponent, pow(exponent, -1, (p - 1) * (q - 1))


def event(obj):
    return b"data: " + compact(obj) + b"\n\n"


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def handle(self):
        self.connection.settimeout(5)
        try:
            super().handle()
        except (OSError, TimeoutError):
            pass

    def headers_for(self, status, content_type, **headers):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Connection", "close")
        self.close_connection = True
        for name, value in headers.items():
            self.send_header(name.replace("_", "-"), str(value))
        self.end_headers()

    def reply(self, status, obj, **headers):
        body = compact(obj)
        self.headers_for(status, "application/json", Content_Length=len(body), **headers)
        self.wfile.write(body)

    def stream(self, *parts):
        self.headers_for(200, "text/event-stream")
        for part in parts:
            self.wfile.write(part)
            self.wfile.flush()

    def do_GET(self):
        s = self.server
        if self.path == "/.well-known/jwks.json":
            n, e, _ = rsa_key()
            if s.bad_id == "small-key":
                n >>= 8
            self.reply(200, {"keys": [{"kty": "RSA", "kid": "local", "alg": "RS256", "use": "sig",
                                      "n": b64(n.to_bytes((n.bit_length() + 7) // 8, "big")),
                                      "e": b64(e.to_bytes(3, "big"))}]})
        elif self.path == "/models":
            with s.lock:
                s.models_calls += 1
            self.reply(s.models_status, {"models": s.catalog})
        else:
            self.reply(404, {})

    def do_POST(self):
        self.close_connection = True
        s = self.server
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        if self.path == "/responses":
            with s.lock:
                s.requests.append((self.headers.get("Authorization"), len(body), hashlib.sha256(body).digest()))
                number = len(s.requests)
            if s.on_request is None:
                self.stream(event(TERMINAL))
            else:
                s.on_request(self, number)
            return
        fields = {k: v[0] for k, v in urllib.parse.parse_qs(body.decode()).items()}
        if self.path == "/api/accounts/oauth/revoke":
            with s.lock:
                s.revocations.append(fields)
                if not s.drop_revoke:
                    s.granted_refresh.discard(fields.get("token"))
            if not s.drop_revoke:
                self.reply(200, {})
        elif self.path == "/api/accounts/oauth/token":
            s.grant(self, fields)
        else:
            self.reply(404, {})


class FakeOpenAI(http.server.ThreadingHTTPServer):
    request_queue_size = 64

    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server_port}"
        self.lock = threading.Lock()
        self.secrets = set()
        self.refreshes = []
        self.revocations = []
        self.exchanges = []
        self.requests = []
        self.codes = {}
        self.granted_refresh = set()
        self.models_calls = 0
        self.models_status = 200
        self.catalog = []
        self.scope = SCOPE
        self.bad_id = None
        self.drop_revoke = False
        self.on_request = self.on_code = self.on_refresh = None
        self.thread = threading.Thread(target=self.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        self.thread.start()

    def handle_error(self, request, address):
        # Never print a request or exception with credential material.
        pass

    def close(self):
        self.shutdown()
        self.server_close()
        self.thread.join(2)

    def secret(self):
        value = "fixture_" + secrets.token_urlsafe(24)
        with self.lock:
            self.secrets.add(value)
        return value

    def tokens(self):
        access, refresh = self.secret(), self.secret()
        with self.lock:
            self.granted_refresh.add(refresh)
        return dict(access_token=access, refresh_token=refresh, scope=self.scope,
                    expires_in=3600, earliest_refresh_at=int(time.time()) + 3300)  # the live field set

    def seed(self, **kw):
        now = int(time.time())
        tok = self.tokens()
        return dict(v=1, login_id=secrets.token_hex(16), generation=0, client_id="issued-client",
                    access_token=tok["access_token"], refresh_token=tok["refresh_token"],
                    scope=SCOPE, saved_at=now, expires_at=now + 3600, refresh_expires_at=now + 86400 * 30,
                    needs_login=False) | kw

    def callback_code(self, query):
        code = self.secret()
        with self.lock:
            self.codes[code] = query
        return code

    def id_token(self, q, issued):
        mode = self.bad_id
        header = dict(alg={"none": "none", "hs256": "HS256"}.get(mode, "RS256"),
                      kid="unknown" if mode == "kid" else "local")
        claims = dict(iss="https://example.invalid" if mode == "iss" else ISSUER,
                      aud=["unrelated", issued if mode != "aud" else "different"],
                      nonce="different" if mode == "nonce" else q["nonce"],
                      exp=int(time.time()) + (-60 if mode == "exp" else 60),
                      email="identity@example.invalid")
        data = b64(compact(header)) + "." + b64(compact(claims))
        n, _, d = rsa_key()
        digest = bytes.fromhex("3031300d060960864801650304020105000420") + hashlib.sha256(data.encode()).digest()
        width = (n.bit_length() + 7) // 8
        em = b"\x00\x01" + b"\xff" * (width - len(digest) - 3) + b"\x00" + digest
        if mode == "padding":
            em = em[:25] + b"\xfe" + em[26:]
        sig = pow(int.from_bytes(em, "big"), d, n).to_bytes(width, "big")
        if mode == "signature":
            sig = sig[:-1] + bytes([sig[-1] ^ 1])
        value = data + "." + ("" if mode == "none" else b64(sig))
        with self.lock:
            self.secrets.add(value)
        return value

    def grant(self, h, fields):
        if fields.get("grant_type") == "authorization_code":
            with self.lock:
                self.exchanges.append(fields)
                q = self.codes.pop(fields.get("code"), None)
            if q is None:
                h.reply(400, {"error": "invalid_grant"})
                return
            if self.on_code and self.on_code(h, fields):
                return
            verifier = fields.get("code_verifier", "").encode()
            if (b64(hashlib.sha256(verifier).digest()) != q["code_challenge"] or
                    fields.get("redirect_uri") != q["redirect_uri"] or
                    fields.get("resource") != q["resource"]):
                h.reply(400, {"error": "invalid_grant"})
                return
            tok = self.tokens()
            tok["id_token"] = self.id_token(q, fields["client_id"])
            h.reply(200, tok)
        elif fields.get("grant_type") == "refresh_token":
            with self.lock:
                self.refreshes.append(fields)
            if self.on_refresh and self.on_refresh(h, fields):
                return
            self.rotate(h, fields)
        else:
            h.reply(400, {"error": "unsupported_grant_type"})

    def rotate(self, h, fields, before_reply=None):
        with self.lock:
            value = fields.get("refresh_token")
            valid = value in self.granted_refresh
            self.granted_refresh.discard(value)
        if not valid:
            h.reply(400, {"error": "refresh_token_reused"})
            return
        tok = self.tokens()
        if before_reply:
            before_reply()
        h.reply(200, tok)
