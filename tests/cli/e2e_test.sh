#!/usr/bin/env bash
set -euo pipefail

TMP=$(mktemp -d "${TMPDIR:-/tmp}/claudex-cli-e2e.XXXXXX")
[[ -n "$TMP" && -d "$TMP" ]] || exit 1
TMP=$(cd -- "$TMP" && pwd -P)
[[ -n "$TMP" && -d "$TMP" ]] || exit 1
readonly TMP
trap 'rm -rf -- "$TMP"' EXIT
ROOT=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
cd -- "$TMP"
mkdir -p home config/claudex state
python3 -I - "$ROOT" "$TMP" <<'PY'
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

repo, tmp = map(Path, sys.argv[1:])
sys.dont_write_bytecode = True
sys.path.insert(0, str(repo / 'tests/openai'))
from fake_openai import FakeOpenAI, TERMINAL, event

fake = FakeOpenAI()
try:
    auth = tmp / 'config/claudex/auth.json'
    with os.fdopen(os.open(auth, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as f:
        json.dump(fake.seed(), f)
    body = b'{"model":"gpt-6-luna","stream":true,"store":false,"input":"hello"}'
    delta = {'type': 'response.output_text.delta', 'delta': 'hi from the loopback server'}
    fake.on_request = lambda handler, _: handler.stream(event(delta), event(TERMINAL))
    env = dict(PATH='/usr/bin:/bin', HOME=str(tmp / 'home'), XDG_CONFIG_HOME=str(tmp / 'config'),
               XDG_STATE_HOME=str(tmp / 'state'), CLAUDEX_TEST='1', CLAUDEX_TEST_API=fake.url,
               CLAUDEX_TEST_AUTH=fake.url)
    args = [str(repo / 'plugin/bin/claudex'), 'request', '--tier', 'luna']
    result = subprocess.run(args, env=env, cwd=tmp, input=body, capture_output=True, timeout=5)
    if any(s.encode() in result.stdout + result.stderr for s in fake.secrets):
        raise SystemExit('synthetic credential leaked in CLI output')
    if result.returncode or result.stderr:
        raise SystemExit(f'CLI request failed, exit {result.returncode}: {result.stderr.decode(errors="replace")}')
    assert [json.loads(line) for line in result.stdout.splitlines()] == [delta, TERMINAL], 'SSE events did not reach CLI'
    assert len(fake.requests) == 1 and fake.requests[0][1:] == (len(body), hashlib.sha256(body).digest()), 'request body changed'
    print('  CLI request reached the loopback server through the real helper; both SSE events returned')
finally:
    fake.close()
PY
