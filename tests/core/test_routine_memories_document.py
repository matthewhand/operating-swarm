"""A routine's Memories document must survive a PATCH.

The Memories tool attaches an operator-editable markdown document to a routine:
the filename it reads during a run, and the content the operator writes. Create
persists that attachment. PATCH whitelisted the field so the UI would not be
rejected as an unknown key, and then never applied it — so the operator typed a
document into the editor, pressed save, got a 200, and the document was gone.
The run then read whatever the file happened to hold.

The PATCH field is load-bearing in the other direction too: clearing the
Memories tool must clear the attachment, or the document keeps being handed to
runs that no longer reference it.
"""

from __future__ import annotations

import pytest

from swarm.core import routines as store


def _isolate(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_ROUTINES_PATH", str(tmp_path / "agent_routines.json"))
    store.reset_routines_cache()
    store.set_instruction_runner(None)


def _memories_routine(name: str) -> dict:
    return store.create_routine(
        "codey",
        {
            "name": name,
            "instruction": "Summarize the merged pull request.",
            "trigger": {"kind": "github_pr_merged", "owner_repo": "owner/repo"},
            "tools": ["memories"],
            "memories": {
                "filename": "MEMORIES.md",
                "content": "# Notes\n\nPrefer terse summaries.\n",
            },
        },
    )


class TestCreatePersistsTheDocument:
    """The create path already worked; this pins it so it cannot regress."""

    def test_create_stores_filename_and_content(self, tmp_path, monkeypatch):
        _isolate(tmp_path, monkeypatch)
        created = _memories_routine("Ship notes")
        assert created["memories"]["filename"] == "MEMORIES.md"
        assert "Prefer terse summaries." in created["memories"]["content"]


class TestPatchPersistsTheDocument:
    """The failure: a PATCH that acknowledges the field and drops it."""

    def test_patch_writes_filename_and_content(self, tmp_path, monkeypatch):
        _isolate(tmp_path, monkeypatch)
        created = _memories_routine("Ship notes")

        store.update_routine(
            "codey",
            created["id"],
            {
                "memories": {
                    "filename": "REVIEW-NOTES.md",
                    "content": "# Notes\n\nAlways link the PR.\n",
                }
            },
        )

        stored = store.get_routine("codey", created["id"])
        assert stored["memories"]["filename"] == "REVIEW-NOTES.md", (
            "the PATCH returned success but the filename was dropped, so the run "
            "read a document the operator never named"
        )
        assert "Always link the PR." in stored["memories"]["content"]

    def test_patch_survives_a_read_cycle(self, tmp_path, monkeypatch):
        """A non-regression guard on the store, not the patch.

        The create path is what proves the field round-trips at all; the patch
        test above is what proves the edit lands.
        """
        _isolate(tmp_path, monkeypatch)
        created = _memories_routine("Ship notes")
        assert store.get_routine("codey", created["id"])["memories"]["content"] == (
            created["memories"]["content"]
        )


class TestPatchClearsWhenTheToolGoes:
    """Removing the Memories tool must not leave the document attached."""

    def test_removing_the_tool_clears_the_attachment(self, tmp_path, monkeypatch):
        _isolate(tmp_path, monkeypatch)
        created = _memories_routine("Ship notes")
        assert created["memories"]["present"] is True

        store.update_routine("codey", created["id"], {"tools": []})

        stored = store.get_routine("codey", created["id"])
        assert not stored.get("memories"), (
            "the Memories tool was removed but its document is still attached, so "
            "a run that never asked for memories still gets handed one"
        )


class TestPatchRejectsAnUnusableDocument:
    """A bad filename or credential-shaped content is refused, not stored."""

    def test_traversal_filename_is_rejected(self, tmp_path, monkeypatch):
        _isolate(tmp_path, monkeypatch)
        created = _memories_routine("Ship notes")

        with pytest.raises(ValueError):
            store.update_routine(
                "codey",
                created["id"],
                {"memories": {"filename": "../../etc/passwd", "content": "x"}},
            )

    def test_credential_shaped_content_is_rejected(self, tmp_path, monkeypatch):
        _isolate(tmp_path, monkeypatch)
        created = _memories_routine("Ship notes")

        with pytest.raises(ValueError):
            store.update_routine(
                "codey",
                created["id"],
                {"memories": {"filename": "MEMORIES.md", "content": "key sk-notarealkeyABCDEFGH"}},
            )
