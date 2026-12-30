"""Strict test-owned OpenAI-compatible HTTP replay; never falls back to network."""
import hashlib
import json
from pathlib import Path

import httpx

FORMAT = "oswarm-model-replay/v1"


def _unique_object(pairs):
    result = {}
    for name, value in pairs:
        if name in result:
            raise ValueError("Duplicate JSON member in model replay.")
        result[name] = value
    return result


def _decode_json(raw):
    return json.loads(raw, object_pairs_hook=_unique_object)


def key(path, body, fixture_version):
    encoded = json.dumps([FORMAT, fixture_version, path, body], sort_keys=True,
                         separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()
    return hashlib.sha256(encoded).hexdigest()


class Replay:
    @classmethod
    def from_file(cls, path: Path):
        data = _decode_json(path.read_text(encoding="utf-8"))
        if data["format"] != FORMAT or data["provenance"] not in {"synthetic", "local-model-synthetic-prompt"}:
            raise AssertionError("Unapproved model fixture format or provenance.")
        result = cls(data["model_revision"], data["cases"])
        return result

    def __init__(self, version, cases):
        self.version = version
        self.cases = {}
        self.fixture_requests = []
        for case in cases:
            identity = key(case["path"], case["request"], self.version)
            if identity != case["request_key"] or identity in self.cases:
                raise AssertionError("Invalid or duplicate committed model fixture key.")
            self.cases[identity] = case
            self.fixture_requests.append(case["request"])
        self.used = set()
        self.misses = 0

    def transport(self):
        return httpx.MockTransport(self._handle)

    def _miss(self, reason):
        self.misses += 1
        raise AssertionError(reason) from None

    def _handle(self, request):
        if (request.method != "POST" or request.url.scheme != "https"
                or request.url.host != "model.invalid" or request.url.port is not None
                or request.url.userinfo or request.url.query or request.url.fragment):
            self._miss("Unexpected model replay route.")
        try:
            body = _decode_json(request.content)
            if not isinstance(body, dict):
                raise ValueError("Expected a JSON object.")
            identity = key(request.url.path, body, self.version)
        except (ValueError, TypeError):
            self._miss("Invalid model replay request.")
        if identity not in self.cases or identity in self.used:
            self._miss("Missing or duplicate model replay fixture.")
        self.used.add(identity)
        case = self.cases[identity]
        if case["response_type"] == "sse":
            data = "".join("data: " + json.dumps(event) + "\n\n" for event in case["response"])
            return httpx.Response(case["status"], headers={"Content-Type": "text/event-stream"},
                                  content=data + "data: [DONE]\n\n")
        if case["response_type"] != "json":
            self._miss("Unsupported model replay fixture response.")
        return httpx.Response(case["status"], json=case["response"])

    def assert_consumed(self, *, expected_misses=0):
        assert self.misses == expected_misses, "Unexpected model replay miss."
        assert self.used == set(self.cases), "Unused model replay fixture."
