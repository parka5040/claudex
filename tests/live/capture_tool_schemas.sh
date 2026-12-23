#!/usr/bin/env bash
# Print the definitions Claude Code gives an edit agent (Read, Edit, Write, Bash) and a read-only
# agent (Grep, Glob), captured through a disposable local Messages API server.
# With Bash present Claude Code drops Grep and Glob, so the two modes are captured separately.
set -euo pipefail
scratch=$(mktemp -d "${TMPDIR:-/tmp}/claudex-schemas.XXXXXXXX") || exit 1
[[ -n $scratch && -d $scratch ]] || exit 1
trap 'rm -rf -- "$scratch"' EXIT
python3 - "$scratch" <<'PY'
import json
import os
import socketserver
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler

received = []
class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if not received:
            received.extend(tool for tool in body.get('tools', []) if tool.get('name') in wanted)
        reply = json.dumps({'id': 'msg_capture', 'type': 'message', 'role': 'assistant',
            'content': [{'type': 'text', 'text': 'captured'}], 'model': 'gpt-6-luna',
            'stop_reason': 'end_turn', 'stop_sequence': None,
            'usage': {'input_tokens': 1, 'output_tokens': 1}}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(reply)))
        self.end_headers()
        self.wfile.write(reply)

    def log_message(self, *args):
        pass

class Server(socketserver.TCPServer):
    allow_reuse_address = True

def capture(names):
    global wanted
    wanted = set(names)
    received.clear()
    with Server(('127.0.0.1', 0), Handler) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        env = dict(os.environ, ANTHROPIC_BASE_URL=f'http://127.0.0.1:{server.server_address[1]}',
            ANTHROPIC_AUTH_TOKEN='not-a-real-token')
        try:
            result = subprocess.run(['claude', '-p', '--model', 'gpt-6-luna',
                '--tools', ','.join(names), '--setting-sources', '',
                '--no-session-persistence', '--max-budget-usd', '0.01', 'Respond with captured.'],
                cwd=sys.argv[1], env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=55)
        finally:
            server.shutdown()
    if result.returncode != 0 or {tool['name'] for tool in received} != wanted:
        sys.exit(f'capture failed (exit {result.returncode}, tools {[t["name"] for t in received]}): {result.stderr[:400]}')
    return {tool['name']: {k: tool[k] for k in ('name', 'description', 'input_schema')} for tool in received}

tools = {**capture(['Read', 'Grep', 'Glob']), **capture(['Read', 'Edit', 'Write', 'Bash'])}
print(json.dumps([tools[name] for name in sorted(tools)], indent=2))
PY
