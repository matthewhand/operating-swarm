"""Release manifest and the browser/backend identity decision."""

from __future__ import annotations

from swarm.core.build_identity import classify_client_identity, release_manifest


def test_manifest_names_unknown_revision_without_inventing_one(tmp_path):
    manifest = release_manifest(tmp_path)
    assert manifest["revision_state"] == "unknown"
    assert manifest["source_revision"] is None
    assert manifest["source_revision_full"] is None
    assert manifest["locks"]["uv.lock"]["present"] is False
    assert manifest["locks"]["uv.lock"]["sha256"] is None
    assert manifest["coherence"]["status"] == "unknown"


def test_manifest_hashes_a_lock_that_exists(tmp_path):
    lock = tmp_path / "uv.lock"
    lock.write_text("lock-bytes\n", encoding="utf-8")
    manifest = release_manifest(tmp_path)
    assert manifest["locks"]["uv.lock"]["present"] is True
    assert len(manifest["locks"]["uv.lock"]["sha256"]) == 64
    again = release_manifest(tmp_path)
    assert again["locks"]["uv.lock"]["sha256"] == manifest["locks"]["uv.lock"]["sha256"]


def test_embedded_manifest_mismatch_is_visible(tmp_path):
    (tmp_path / "source.commit").write_text("a" * 40 + "\n", encoding="utf-8")
    (tmp_path / "release-manifest.json").write_text(
        '{"source_revision_full": "' + ("b" * 40) + '"}',
        encoding="utf-8",
    )
    manifest = release_manifest(tmp_path)
    assert manifest["coherence"]["status"] == "mismatch"
    assert "revision" in manifest["coherence"]["reasons"]


def test_stale_bundle_blocks_dispatch_and_keeps_the_draft():
    decision = classify_client_identity(
        runtime="production",
        profile_available=True,
        server_assets=["assets/index-NEW.js"],
        server_revision="a" * 40,
        client_assets=["assets/index-OLD.js"],
        client_revision="a" * 40,
    )
    assert decision["status"] == "mismatch"
    assert decision["reason"] == "bundle-mismatch"
    assert decision["block_dispatch"] is True
    assert decision["preserve_draft"] is True


def test_lazy_chunk_beyond_the_index_is_the_same_bundle():
    decision = classify_client_identity(
        runtime="production",
        profile_available=True,
        server_assets=["assets/index-SAME.js"],
        server_revision="a" * 40,
        client_assets=["assets/ChatPage-LAZY.js", "assets/index-SAME.js"],
        client_revision="a" * 40,
    )
    assert decision["status"] == "compatible"
    assert decision["reason"] == "assets-match"
    assert decision["block_dispatch"] is False
    assert decision["preserve_draft"] is True


def test_a_missing_index_entry_is_still_a_mismatch():
    decision = classify_client_identity(
        runtime="production",
        profile_available=True,
        server_assets=["assets/index-OLD.js"],
        client_assets=["assets/index-NEW.js", "assets/index-OLD.css"],
    )
    assert decision["reason"] == "bundle-mismatch"
    assert decision["block_dispatch"] is True


def test_matching_short_and_full_revisions_are_compatible():
    decision = classify_client_identity(
        runtime="production",
        profile_available=True,
        server_assets=["assets/index-SAME.js"],
        server_revision="abcdef1234567890",
        client_assets=["assets/index-SAME.js"],
        client_revision="abcdef123456",
    )
    assert decision["status"] == "compatible"
    assert decision["block_dispatch"] is False


def test_mixed_revision_blocks_even_when_assets_match():
    decision = classify_client_identity(
        runtime="production",
        profile_available=True,
        server_assets=["assets/index-SAME.js"],
        server_revision="a" * 40,
        client_assets=["assets/index-SAME.js"],
        client_revision="b" * 40,
    )
    assert decision["reason"] == "mixed-revision"
    assert decision["block_dispatch"] is True
    assert decision["preserve_draft"] is True


def test_unknown_revision_is_not_a_mismatch_when_assets_match():
    decision = classify_client_identity(
        runtime="production",
        profile_available=True,
        server_assets=["assets/index-SAME.js"],
        server_revision=None,
        client_assets=["assets/index-SAME.js"],
        client_revision=None,
    )
    assert decision["status"] == "unknown"
    assert decision["reason"] == "revision-unknown"
    assert decision["block_dispatch"] is False


def test_unavailable_profile_does_not_block_or_invent_a_match():
    decision = classify_client_identity(
        runtime="production",
        profile_available=False,
        pending=False,
        server_assets=None,
        client_assets=["assets/index-OLD.js"],
    )
    assert decision["status"] == "unavailable"
    assert decision["block_dispatch"] is False
    assert decision["preserve_draft"] is True


def test_pending_production_identity_blocks_until_the_profile_arrives():
    decision = classify_client_identity(
        runtime="production",
        profile_available=False,
        pending=True,
    )
    assert decision["status"] == "pending"
    assert decision["block_dispatch"] is True
    assert decision["preserve_draft"] is True


def test_dev_runtime_stays_compatible_when_a_dist_fingerprint_exists():
    decision = classify_client_identity(
        runtime="dev",
        profile_available=True,
        server_assets=["assets/index-BUILT.js"],
        client_assets=[],
    )
    assert decision["status"] == "compatible"
    assert decision["reason"] == "source-run"
    assert decision["block_dispatch"] is False


def test_mixed_revision_without_bundle_still_blocks():
    result = classify_client_identity(runtime="production", profile_available=True,
                                      server_revision="abcdef1", client_revision="1234567")
    assert result["reason"] == "mixed-revision"
    assert result["block_dispatch"] and result["preserve_draft"]


def test_weak_manifest_evidence_is_unknown(tmp_path):
    (tmp_path / "source.commit").write_text("a" * 40)
    for payload in (b'{}', b'{"source_revision": 42}', b'{"source_revision":" "}', b'\xff'):
        (tmp_path / "release-manifest.json").write_bytes(payload)
        assert release_manifest(tmp_path)["coherence"]["status"] == "unknown"
