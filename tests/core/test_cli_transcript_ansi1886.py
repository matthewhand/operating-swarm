"""#1886 — a CLI provider's own TUI control bytes must not land in a Swarm transcript.

Two distinct populations, both measured in a real `opencode.db` (263,211 `part`
rows) rather than assumed:

  * INTACT sequences — `\x1b[32m`, `\x1b[32D`, … 836 strings. The byte is in
    the store, so this is recoverable: a sanitiser at the import boundary
    removes it before it becomes chat text.
  * INTRODUCER-LESS leftovers — `[13;28;13;1;0;1_`, `[0;74;8m`, … 135
    strings. The introducer is already gone *before* Swarm reads the row, so no
    downstream sanitiser can restore it and already-stored transcripts stay
    damaged. What it CAN do is stop the orphaned body from rendering as literal
    text, which is exactly what the reporter saw.

`sanitize_model_text` already recognises both shapes. What was missing is the
call at the boundary where provider text enters Swarm's own store. These tests
pin that boundary and the properties the fix relies on, not the internals.

Deliberately NOT asserted: that `sanitize_model_text` preserves trailing
newlines. It does not — it strips and collapses blank runs, because it is
built for model completions. Preservation is a property of the *import
boundary*, so that is where the transcript-shape assertions live.
"""

from __future__ import annotations

import pytest

from swarm.core.cli_session_select import select_cli_session

# Verbatim shapes lifted from the reported transcript and from the store census.
INTACT_CSI = "\x1b[32mDeploy path:\x1b[0m /home/agent/app"
CURSOR_MOVE = "? Did you mean blobs:list (y/N) \x1b[32D\x1b[32C"
LEFTOVER = "Aetherflux Reservoir (feat. Rai & Bataille)[13;28;13;1;0;1_"
LEFTOVER_SGR = "[0;74;8m"
OSC_BEL = "\x1b]0;my window title\x07visible"
OSC_ST = "\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\"


def _select(tmp_path, monkeypatch, turns, cli="opencode"):
    """Drive the real import boundary with a stubbed provider store."""
    import swarm.core.cli_session_stores as stores
    from swarm.core import agent_settings as settings_store

    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    settings_store.reset_agent_settings_cache()

    seen: dict = {}

    def fake_read(provider, sid, store_dir=None):
        seen["args"] = (provider, sid)
        return {"turns": turns, "cwd": None, "git_branch": None}

    # `select_cli_session` imports the reader from the stores module namespace,
    # so patching it there is what takes effect (same as the qwen test above).
    monkeypatch.setattr(stores, "read_provider_transcript", fake_read)
    res = select_cli_session(
        "u-ansi", "cli_agent", cli, session_id="sid-ansi",
        title="ansi", base_dir=tmp_path,
    )
    return res, seen


def _assistant_contents(res) -> list[str]:
    """Imported turn text only.

    Every selection also appends a `Switched to <cli> session …` status event,
    so comparing whole message lists across two calls compares two different
    numbers of status rows. Only the imported turns are under test here.
    """
    return [m.get("content") for m in res["messages"] if m.get("role") == "assistant"]


class TestImportBoundarySanitises:
    """The actual fix: provider text is cleaned on the way into Swarm's store."""

    @pytest.fixture(autouse=True)
    def _clean_env(self, tmp_path, monkeypatch):
        self.tmp_path = tmp_path
        self.monkeypatch = monkeypatch

    @pytest.mark.django_db
    def test_intact_csi_does_not_reach_the_transcript(self):
        res, _ = _select(self.tmp_path, self.monkeypatch,
                         [{"role": "assistant", "content": INTACT_CSI}])
        blob = repr(res)
        assert "\\x1b" not in blob, "escape byte reached Swarm's conversation"
        assert "13;28;13" not in blob
        contents = [m.get("content") for m in res["messages"]]
        assert any("Deploy path" in (c or "") for c in contents), \
            "the readable text must survive the strip"

    @pytest.mark.django_db
    def test_cursor_moves_are_removed_whole(self):
        res, _ = _select(self.tmp_path, self.monkeypatch,
                         [{"role": "assistant", "content": CURSOR_MOVE}])
        blob = repr(res)
        assert "\\x1b" not in blob
        assert "32D" not in blob and "32C" not in blob
        assert any("blobs:list" in (m.get("content") or "") for m in res["messages"])

    @pytest.mark.django_db
    def test_introducer_less_leftover_does_not_render(self):
        res, _ = _select(self.tmp_path, self.monkeypatch,
                         [{"role": "assistant", "content": LEFTOVER}])
        assert "13;28;13;1;0;1_" not in repr(res)
        assert any("Aetherflux Reservoir" in (m.get("content") or "")
                   for m in res["messages"])

    @pytest.mark.django_db
    def test_osc_body_does_not_survive_as_literal_text(self):
        for raw in (OSC_BEL, OSC_ST):
            res, _ = _select(self.tmp_path, self.monkeypatch,
                             [{"role": "assistant", "content": raw}])
            blob = repr(res)
            assert "my window title" not in blob
            assert "https://example.com" not in blob
            assert "\\x1b" not in blob

    @pytest.mark.django_db
    def test_transcript_line_structure_survives_the_boundary(self):
        raw = "line one\nline two\n\nline four\nline five"
        res, _ = _select(self.tmp_path, self.monkeypatch,
                         [{"role": "assistant", "content": raw}])
        kept = [m.get("content") for m in res["messages"]
                if "line one" in (m.get("content") or "")]
        assert kept, "the turn must still be present"
        assert kept[0] == raw, "clean multi-line text must pass through byte-identical"

    @pytest.mark.django_db
    def test_tab_is_preserved(self):
        raw = "col one\tcol two"
        res, _ = _select(self.tmp_path, self.monkeypatch,
                         [{"role": "assistant", "content": raw}])
        assert any((m.get("content") or "") == raw for m in res["messages"])

    @pytest.mark.django_db
    def test_import_is_idempotent(self):
        raw = LEFTOVER + "\n" + INTACT_CSI
        first, _ = _select(self.tmp_path, self.monkeypatch,
                           [{"role": "assistant", "content": raw}])
        # Feed the *already-imported* text back through the same boundary. The
        # second pass must be a no-op, so the turn is unchanged. Compared on
        # message content only: the envelope carries a fresh conversation id
        # and timestamp, which are minted per call and say nothing here.
        contents = _assistant_contents(first)
        again, _ = _select(self.tmp_path, self.monkeypatch,
                           [{"role": "assistant", "content": c} for c in contents])
        assert _assistant_contents(again) == contents

    @pytest.mark.django_db
    def test_the_provider_store_is_the_path_under_test(self):
        _, seen = _select(self.tmp_path, self.monkeypatch,
                          [{"role": "assistant", "content": "hi"}])
        assert seen["args"] == ("opencode", "sid-ansi"), \
            "guard: this must exercise the real provider-read call site"
        assert seen, "the stub reader must actually have been called"