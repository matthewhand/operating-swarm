from pathlib import Path


# The mounted rail-geometry browser gate verifies the icon and unified
# remote launcher instead of pinning a retired glyph in the source.


def test_req118_remote_sessions_popup_component():
    repo_root = Path(__file__).resolve().parents[2]
    popup_path = repo_root / "webui" / "frontend" / "src" / "components" / "RemoteSessionsPopup.tsx"
    assert popup_path.exists()
    content = popup_path.read_text(encoding="utf-8")

    assert "cleanRemoteUrl" in content
    assert "isBrowsableRemote" in content
    assert "target=\"_blank\"" in content
    assert "rel=\"noopener noreferrer\"" in content
    assert "No remotes configured" in content
    assert "remoteDisplayName" in content
