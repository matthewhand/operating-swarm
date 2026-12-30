"""Issue #2474: strictly mock-only bounded music jobs. Never calls an inference host."""
from __future__ import annotations

import hashlib
import io
import ipaddress
import math
import re
import struct
import threading
import time
import uuid
import wave
from urllib.parse import urlsplit

MAX_JOBS_PER_OWNER = 24
TTL = 1800
DEFAULT_GENRES = [
    {"id": "rnb", "name": "R&B / Soul", "tags": "warm chords, soulful groove, bass"},
    {"id": "glitch", "name": "Electro-glitch", "tags": "glitchy synths, syncopated drums"},
    {"id": "metal", "name": "Nu-metal", "tags": "heavy guitars, dynamic drums"},
]


class MusicInputError(ValueError):
    pass


def required(value, label, limit=200):
    if not isinstance(value, str) or not value.strip() or len(value) > limit or any(ord(c) < 32 for c in value):
        raise MusicInputError(f"{label} must be 1–{limit} printable characters")
    return value.strip()


def base_url(value):
    raw = required(value, "Provider URL", 255)
    try:
        parsed = urlsplit(raw)
        address = ipaddress.ip_address(parsed.hostname or "")
        port = parsed.port
    except (ValueError, TypeError) as exc:
        raise MusicInputError("Use an HTTP literal private IP and port") from exc
    if (parsed.scheme != "http" or parsed.username or parsed.password or not port
            or parsed.path not in ("", "/") or parsed.query or parsed.fragment
            or not (address.is_private or address.is_loopback)
            or address.is_reserved or address.is_unspecified or address.is_multicast or address.is_link_local):
        raise MusicInputError("Provider URL must be an HTTP private/loopback IP and port, without path or credentials")
    return raw.rstrip("/")


def settings(raw):
    if not isinstance(raw, dict) or set(raw) - {"providers", "genres", "version"}:
        raise MusicInputError("Unsupported music settings keys")
    providers = raw.get("providers", [])
    genres = raw.get("genres", DEFAULT_GENRES)
    if not isinstance(providers, list) or len(providers) > 8:
        raise MusicInputError("At most 8 providers")
    if not isinstance(genres, list) or len(genres) > 24:
        raise MusicInputError("At most 24 genres")
    out_providers, out_genres = [], []
    seen = set()
    for item in providers:
        if not isinstance(item, dict) or set(item) - {"id", "name", "kind", "base_url", "model", "credential_ref"}:
            raise MusicInputError("Unexpected provider field (tokens are forbidden)")
        ident = required(item.get("id"), "provider id", 40)
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", ident) or ident in seen:
            raise MusicInputError("Invalid or duplicate provider id")
        seen.add(ident)
        if item.get("kind") not in ("heartmula", "yue2", "ace_step"):
            raise MusicInputError("Unknown backend kind")
        alias = item.get("credential_ref", "")
        if not isinstance(alias, str) or (alias and not re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", alias)):
            raise MusicInputError("Credential reference must be an alias (never a token)")
        model = item.get("model", "")
        if not isinstance(model, str) or len(model) > 80 or any(ord(c) < 32 for c in model):
            raise MusicInputError("Invalid model label")
        out_providers.append({
            "id": ident, "name": required(item.get("name"), "provider name", 80),
            "kind": item["kind"], "base_url": base_url(item.get("base_url")),
            "model": model, "credential_ref": alias,
        })
    seen.clear()
    for item in genres:
        if not isinstance(item, dict) or set(item) != {"id", "name", "tags"}:
            raise MusicInputError("Genre must contain only id, name and tags")
        ident = required(item.get("id"), "genre id", 40)
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", ident) or ident in seen:
            raise MusicInputError("Invalid or duplicate genre id")
        seen.add(ident)
        out_genres.append({"id": ident, "name": required(item.get("name"), "genre name", 80),
                           "tags": required(item.get("tags"), "genre tags", 300)})
    return {"providers": out_providers, "genres": out_genres}


def defaults():
    return {"providers": [], "genres": [dict(g) for g in DEFAULT_GENRES]}


def wav_fixture():
    """3s locally synthesized WAV; not real music."""
    rate = 16000
    with io.BytesIO() as sink:
        with wave.open(sink, "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(rate)
            data = bytearray()
            for index in range(rate * 3):
                seconds = index / rate
                tone = (220, 262, 330, 294)[int(seconds * 2) % 4]
                taper = min(1, seconds / .04, (3 - seconds) / .08)
                data.extend(struct.pack("<h", int(2500 * max(0, taper) * math.sin(2 * math.pi * tone * seconds))))
            handle.writeframes(data)
        return sink.getvalue()


class MusicQueue:
    """Finite per-process mock queue. No threads run; status advances with clock."""
    def __init__(self, clock=None):
        self.clock = clock or time.monotonic
        self.lock = threading.RLock()
        self.jobs = {}

    def _purge(self):
        now = self.clock()
        for key, item in list(self.jobs.items()):
            if now - item["started"] > TTL:
                del self.jobs[key]

    def _public(self, item):
        elapsed = self.clock() - item["started"]
        status = "cancelled" if item["cancelled"] else (
            "queued" if elapsed < .2 else "generating" if elapsed < .7 else "ready")
        return {"id": item["id"], "status": status,
                "provider_id": item["provider"], "genre_id": item["genre"],
                "mock": True,
                "audio_url": f"/v1/music/jobs/{item['id']}/audio/" if status == "ready" else None}

    def create(self, owner, provider, genre, text):
        response = required(text, "response text", 2000)
        digest = hashlib.sha256(
            f"{owner}\0{provider['id']}\0{provider['base_url']}\0{genre['id']}\0{genre['tags']}\0{response}".encode()
        ).hexdigest()
        with self.lock:
            self._purge()
            for item in self.jobs.values():
                if item["owner"] == owner and item["digest"] == digest and not item["cancelled"]:
                    return self._public(item)
            if sum(item["owner"] == owner for item in self.jobs.values()) >= MAX_JOBS_PER_OWNER:
                raise MusicInputError("Too many mock music jobs")
            ident = uuid.uuid4().hex
            item = {"id": ident, "owner": owner, "digest": digest,
                    "provider": provider["id"], "genre": genre["id"],
                    "started": self.clock(), "cancelled": False}
            self.jobs[ident] = item
            return self._public(item)

    def get(self, owner, ident):
        with self.lock:
            self._purge()
            item = self.jobs.get(ident)
            return self._public(item) if item and item["owner"] == owner else None

    def cancel(self, owner, ident):
        with self.lock:
            self._purge()
            item = self.jobs.get(ident)
            if item is None or item["owner"] != owner:
                return None
            if self._public(item)["status"] != "ready":
                item["cancelled"] = True
            return self._public(item)

    def invalidate(self, owner):
        with self.lock:
            for key, item in list(self.jobs.items()):
                if item["owner"] == owner:
                    del self.jobs[key]


queue = MusicQueue()
