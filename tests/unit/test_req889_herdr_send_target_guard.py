"""REQ-889: Herdr Send cannot be submitted without a target (#453).

An operator must choose a Herdr pane before sending from Settings, even
when the backend could infer one. Named OpenMousBot connections
require a listed bot. The mounted form tests in RemotesSettings.test.tsx verify click and
submission behavior for absent recipients, pending sends and native locks.
"""

from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
REMOTES_SETTINGS_TSX = (
    REPO_ROOT / "webui" / "frontend" / "src" / "components" / "RemotesSettings.tsx"
)
REMOTES_PY = REPO_ROOT / "src" / "swarm" / "core" / "remotes.py"
# #812 slice 5: the Herdr impl body moved verbatim to remote_impls/herdr.py.
HERDR_IMPL = REPO_ROOT / "src" / "swarm" / "core" / "remote_impls" / "herdr.py"


def _settings_source() -> str:
    return REMOTES_SETTINGS_TSX.read_text(encoding="utf-8")


def test_backend_explains_when_no_herdr_target_can_be_resolved():
    """Keep the actionable fallback when discovery cannot choose a pane."""
    source = "\n".join(
        (
            REMOTES_PY.read_text(encoding="utf-8"),
            HERDR_IMPL.read_text(encoding="utf-8"),
        )
    )
    assert 'detail="target is required (Herdr pane / CLI id, e.g. w3:p1 or grok)"' in source


def test_pane_lists_targets_once_on_mount():
    content = _settings_source()
    # R2: the guarded button reaches enabled without a separate List click.
    assert "const autoListedRef = useRef(false)" in content
    assert "if (!canList || autoListedRef.current) return" in content
    assert "listMutation.mutate()" in content
    # The mount list stays idempotent: an empty dependency list, not the
    # mutation identity (which would re-list on every render).
    effect_start = content.index("const autoListedRef = useRef(false)")
    effect_body = content[effect_start : effect_start + 500]
    assert "}, [])" in effect_body


def test_list_result_never_selects_a_remote_target():
    content = _settings_source()
    listing = content.split("const listMutation =", 1)[1].split("const autoListedRef", 1)[0]
    assert "setListed(result)" in listing
    assert "setBotId(" not in listing
    assert "selectBot(" not in listing


def test_manual_list_control_is_still_available():
    content = _settings_source()
    assert "onClick={() => listMutation.mutate()}" in content


# --- §6: the pane must not inherit another remote's targets -------------------


# Mounted SettingsSheet tests exercise a real remote switch and verify that
# the previous remote's targets disappear from the new connection.


def test_a_result_from_another_remote_is_ignored():
    """R7: a target list from one remote is never a target for another."""
    content = _settings_source()
    assert "const belongsHere = (result: { remote?: string }) => result.remote === remote.id" in content
    # Every mutation that can adopt or display a remote-scoped result is guarded:
    # List drops the result outright. Health and send keep this pane's own.
    assert "if (!belongsHere(result)) return" in content
    assert "setInterrogated" not in content  # The native Herdr reader has its own exact identity gate.
    for setter in ("setHealth(result)", "setSent(result)"):
        assert f"if (belongsHere(result)) {setter}" in content
    rendered = content.index("setListed(result)")
    assert content.rindex("if (!belongsHere(result)) return", 0, rendered) < rendered


def test_the_mount_list_still_runs_once_per_pane():
    """R6 acceptance: remounting is what re-lists for the newly selected remote.

    Pinned as a pair so neither half can regress alone: the key in SettingsSheet
    makes a switch a fresh mount, and the ref keeps that mount idempotent.
    """
    content = _settings_source()
    assert "const autoListedRef = useRef(false)" in content
    sheet = (
        (REPO_ROOT / "webui" / "frontend" / "src" / "components" / "SettingsSheet.tsx").read_text(encoding="utf-8")
        + (
            REPO_ROOT
            / "webui"
            / "frontend"
            / "src"
            / "components"
            / "settings"
            / "panes"
            / "RemotesCatalogPane.tsx"
        ).read_text(encoding="utf-8")
    )
    assert "key={selected.id}" in sheet
