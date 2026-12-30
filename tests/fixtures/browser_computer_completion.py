"""Loopback-only OpenAI chat fixture for the browser computer acceptance run.

Run with a new config filename and give that file to the isolated WebUI via
SWARM_CONFIG_PATH. The fixture requests the real SDK tool and derives its reply
from the tool result. No model, provider credentials, or outside network needed.
"""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re

TOOL = "sandbox_browser_computer_smoke"


class Completion(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = request["messages"]
        last = messages[-1]
        tools = {entry["function"]["name"] for entry in request.get("tools", [])}
        finish = "stop"
        if last["role"] == "tool":
            output = last["content"]
            count = re.search(r"scratch run=(\d+)", output)
            if count and "Exit status: 0" in output and "Synthetic diagnostic" in output and "Guest framebuffer" in output:
                reply = {"content": f"Guest tool receipt {count[1]}."}
            elif "disconnected" in output.lower():
                reply = {"content": "Guest tool receipt disconnected."}
            else:
                reply = {"content": "Guest tool receipt invalid."}
        elif "browser computer check" in str(last.get("content", "")).lower() and TOOL in tools:
            reply = {"tool_calls": [{"index": 0, "id": "call_fixture", "type": "function",
                                     "function": {"name": TOOL, "arguments": "{}"}}]}
            finish = "tool_calls"
        else:
            reply = {"content": "Fixture chat is ready."}

        base = {"id": "chatcmpl-fixture", "created": 1, "model": "fixture"}
        if request.get("stream"):
            chunks = [
                {**base, "object": "chat.completion.chunk",
                 "choices": [{"index": 0, "delta": {"role": "assistant", **reply}, "finish_reason": None}]},
                {**base, "object": "chat.completion.chunk",
                 "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
            ]
            body = ("".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n").encode()
            mime = "text/event-stream"
        else:
            for call in reply.get("tool_calls", []):
                call.pop("index")
            body = json.dumps({**base, "object": "chat.completion", "choices": [{
                "index": 0, "message": {"role": "assistant", **reply}, "finish_reason": finish,
            }]}).encode()
            mime = "application/json"
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("new_config", type=Path)
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", 0), Completion) as server:
        profile = {"provider": "openai", "model": "fixture", "api_key": "fixture",
                   "base_url": f"http://127.0.0.1:{server.server_port}/v1"}
        with args.new_config.open("x") as out:
            json.dump({"settings": {"default_llm_profile": "fixture"},
                       "llm": {"fixture": profile, "default": profile}}, out)
        server.serve_forever()
