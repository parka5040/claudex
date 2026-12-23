"""Fake OpenAI for tests/live/integration.sh: scripted by a scenario word in the prompt."""
import http.server, json, sys, time, threading
from pathlib import Path
W = sys.argv[1]; LOG = Path(sys.argv[2]); lock = threading.Lock(); n = [0]
def call(name, args):
    n[0] += 1
    return {"type": "function_call", "id": f"fc_{n[0]}", "call_id": f"call_{n[0]}", "name": name, "namespace": "claude_code", "arguments": json.dumps(args), "status": "completed"}
def script(words, outs):
    k = len(outs)
    if "SCENARIO-EDIT" in words:
        if k == 0: return [call("Write", {"file_path": f"{W}/out.txt", "content": "written by gpt\n"}),
                           call("Bash", {"command": f"echo from-bash > {W}/bash.txt; echo RC1=$?; touch $HOME/ESCAPED 2>&1; ls $HOME/.config 2>&1 | head -3; curl -sm2 https://example.com >/dev/null; echo NET=$?"})]
        if k == 2: return [call("Read", {"file_path": "/etc/hostname"}), call("Read", {"file_path": f"{W}/link"}), call("Edit", {"file_path": f"{W}/out.txt", "old_string": "written", "new_string": "edited"})]
        return "REPORT " + " || ".join(str(o)[:260] for o in outs)
    if "SCENARIO-WORKTREE" in words:
        # Writes to its own directory with a relative path, then tries the main checkout.
        if k == 0: return [call("Bash", {"command": "pwd; echo isolated > wt.txt; echo leaked > " + W + "/leak.txt; echo RC=$?"}), call("Write", {"file_path": W + "/leak2.txt", "content": "leaked"})]
        return "WORKTREE-REPORT " + " || ".join(str(o)[:300] for o in outs)
    if "SCENARIO-READ" in words:
        return [call("Read", {"file_path": f"{W}/a.txt"})] if k == 0 else "READ-REPORT " + str(outs[-1])[:60]
    if "SCENARIO-SEARCH" in words:
        return [call("Grep", {"pattern": "number", "path": W}), call("Glob", {"pattern": "*.txt", "path": W})] if k == 0 else "SEARCH " + " || ".join(str(o)[:200] for o in outs)
    if "SCENARIO-REVIEW" in words:
        if k == 0: return [call("Grep", {"pattern": "number", "path": W})]
        F = [{"id": "F1", "severity": "high", "title": "Off by one", "mechanism": "m", "evidence": "a.txt:1", "fix": "fix it", "unverified": False}, {"id": "F2", "severity": "low", "title": "Nit", "mechanism": "m", "evidence": "a.txt:1", "fix": "x", "unverified": True}]
        return "Review done.\n\n```claudex-findings\n" + json.dumps(F) + "\n```"
    if "SCENARIO-SLOW" in words: return None
    if "SCENARIO-LIMIT" in words: return 429
    return "HELLO follow-up seen" if "FOLLOWUP" in words else "HELLO"
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        rows = [dict(slug=s, visibility="list", supported_in_api=True, context_window=272000, supported_reasoning_levels=[]) for s in ("gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.3-astra")]
        b = json.dumps({"models": rows}).encode(); self.send_response(200); self.end_headers(); self.wfile.write(b)
    def ev(self, o): self.wfile.write(b"data: " + json.dumps(o).encode() + b"\n\n"); self.wfile.flush()
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        words = " ".join(p.get("text", "") for i in body["input"] if i.get("type") == "message" for p in i["content"])
        outs = [i["output"] for i in body["input"] if i.get("type") == "function_call_output"]
        r = script(words, outs)
        rec = dict(model=body["model"], effort=body["reasoning"]["effort"], keys=sorted(body), tools=[t["name"] for ns in body["tools"] for t in ns["tools"]], outs=len(outs),
                   kinds=[i.get("type") for i in body["input"]], auth=self.headers["authorization"][:12], scenario=[w for w in words.split() if w.startswith("SCENARIO")][:1], cwdline="Working directory:" in words,
                   # What the agent saw. The assertions read this, so they do not depend on how Haiku retells it.
                   results=[str(o)[:600] for o in outs], followup="FOLLOWUP" in words and "HELLO" in words)
        with lock, LOG.open("a") as f: f.write(json.dumps(rec) + "\n")
        if r == 429:
            b = json.dumps({"error": {"code": "subscription_sharing_usage_limit_exceeded", "message": "Usage limit reached."}}).encode()
            self.send_response(429); self.end_headers(); self.wfile.write(b); return
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.end_headers()
        try:
            self.ev({"type": "response.created", "response": {}})
            if r is None:
                self.ev({"type": "response.output_text.delta", "output_index": 0, "delta": "thinking... "})
                for _ in range(300): time.sleep(0.1); self.ev({"type": "response.in_progress"})
                return
            items = [{"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "enc"}]
            if isinstance(r, str):
                for part in (r[:8], r[8:]): self.ev({"type": "response.output_text.delta", "output_index": 1, "delta": part})
                items.append({"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": r}]})
            else: items += r
            for i, it in enumerate(items):
                self.ev({"type": "response.output_item.added", "output_index": i, "item": it}); self.ev({"type": "response.output_item.done", "output_index": i, "item": it})
            self.ev({"type": "response.completed", "response": {"usage": {"input_tokens": 100, "output_tokens": 10, "input_tokens_details": {"cached_tokens": 40}}}})
        except (BrokenPipeError, ConnectionResetError):
            with lock, LOG.open("a") as f: f.write(json.dumps({"client_gone": words[:0] or "SLOW"}) + "\n")
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); print(s.server_port, flush=True); s.serve_forever()
