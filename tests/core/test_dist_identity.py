"""Check the browser's self-referential receipt and every emitted byte."""
import hashlib
import json

import pytest

from swarm.core.build_identity import release_manifest


def stamp(root, revision):
    (root / "source.commit").write_text(revision)
    directory = root / "webui/frontend/dist"
    (directory / "assets").mkdir(parents=True)
    html = '<meta name="oswarm-dist" content="pending"><script src="/assets/app.js"></script>'
    index = directory / "index.html"
    index.write_bytes(html.encode())
    (directory / "assets/app.js").write_bytes(b"entry")
    (directory / "assets/lazy.js").write_bytes(b"lazy")
    payload = release_manifest(root)["dist"]["sha256"]
    index.write_bytes(html.replace("pending", payload).encode())
    receipt = {"revision": revision, "payload": payload, "files": 3,
               "index": hashlib.sha256(index.read_bytes()).hexdigest()}
    (directory / "oswarm-build.json").write_text(json.dumps(receipt))
    return directory


@pytest.mark.parametrize("change", ["missing", "partial", "mixed", "revision", "index", "receipt", "malformed"])
def test_partial_dist_blocks_even_when_entry_name_is_unchanged(tmp_path, change):
    directory = stamp(tmp_path, "a" * 40)
    first = release_manifest(tmp_path)
    assert first["dist"]["status"] == "compatible"
    assert len(first["dist"]["sha256"]) == 64
    if change == "missing":
        (directory / "assets/app.js").unlink()
    elif change == "partial":
        (directory / "assets/lazy.js").unlink()
    elif change == "mixed":
        (directory / "assets/lazy.js").write_bytes(b"swap")
    elif change == "revision":
        (tmp_path / "source.commit").write_text("a" * 39 + "b")
    elif change == "index":
        (directory / "index.html").write_bytes(b"partial")
    elif change == "receipt":
        (directory / "oswarm-build.json").unlink()
    else:
        (directory / "oswarm-build.json").write_text("{}")
    assert release_manifest(tmp_path)["coherence"]["status"] == "mismatch"


def test_removed_lock_blocks_embedded_release(tmp_path):
    stamp(tmp_path, "a" * 40)
    lock = tmp_path / "uv.lock"
    lock.write_text("pinned")
    (tmp_path / "release-manifest.json").write_text(json.dumps(release_manifest(tmp_path)))
    lock.unlink()
    assert "lock:uv.lock" in release_manifest(tmp_path)["coherence"]["reasons"]
