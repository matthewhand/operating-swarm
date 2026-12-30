"""REQ-167 — CLI agent Folder resolve / persist / session cwd."""

from __future__ import annotations

from pathlib import Path

import pytest


from swarm.core import agent_settings as store
from swarm.core.agent_folder import (
    AgentFolderError,
    folder_from_blueprint_code,
    resolve_agent_folder,
    resolve_session_cwd,
    lookup_agent_folder,
)


# Folder resolution consults the canonical preferences row. Tests that
# exercise it must use pytest-django's isolated test database rather than
# misclassify the test harness's blocked ORM access as an absent row.
pytestmark = pytest.mark.django_db


def test_blank_folder_keeps_existing_default():
    assert resolve_agent_folder(None) is None
    assert resolve_agent_folder("") is None
    assert resolve_agent_folder("   ") is None
    assert resolve_session_cwd(agent_id="cli_agent", raw="") is None


def test_existing_directory_resolves(tmp_path):
    folder = tmp_path / "project"
    folder.mkdir()
    assert resolve_agent_folder(str(folder)) == str(folder.resolve())


def test_missing_path_is_visible_error(tmp_path):
    missing = tmp_path / "nope"
    with pytest.raises(AgentFolderError, match="does not exist"):
        resolve_agent_folder(str(missing))


def test_file_is_not_a_directory(tmp_path):
    file_path = tmp_path / "notes.txt"
    file_path.write_text("x\n", encoding="utf-8")
    with pytest.raises(AgentFolderError, match="not a directory"):
        resolve_agent_folder(str(file_path))


def test_invalid_format_is_visible_error():
    with pytest.raises(AgentFolderError, match="not a valid directory path"):
        resolve_agent_folder("/bad/*/path")


def test_nonexistent_user_expansion_raises_agent_folder_error():
    with pytest.raises(AgentFolderError, match="could not be resolved"):
        resolve_agent_folder("~nonexistentuser999/project")


def test_other_user_tilde_is_rejected_when_that_home_exists():
    expanded = Path("~root").expanduser()
    if not expanded.is_dir() or expanded == Path.home():
        pytest.skip("no other-user home to discriminate")
    with pytest.raises(AgentFolderError, match="could not be resolved"):
        resolve_agent_folder("~root")


def test_folder_comment_parse():
    code = "# CLI agent: Tool\n# Command: my-cli\n# Folder: /tmp/ws\n"
    assert folder_from_blueprint_code(code) == "/tmp/ws"
    assert folder_from_blueprint_code("") == ""


def test_settings_folder_roundtrip(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    store.reset_agent_settings_cache()
    updated = store.update_settings("cli_agent", {"folder": "  /home/dev/tool  "})
    assert updated["folder"] == "/home/dev/tool"
    store.reset_agent_settings_cache()
    assert store.stored_folder("cli_agent") == "/home/dev/tool"
    store.update_settings("cli_agent", {"folder": ""})
    assert store.stored_folder("cli_agent") is None
    store.reset_agent_settings_cache()


def test_lookup_uses_settings_when_params_blank(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    store.reset_agent_settings_cache()
    folder = tmp_path / "bound"
    folder.mkdir()
    store.update_settings("my_cli", {"folder": str(folder)})
    assert resolve_session_cwd(agent_id="my_cli") == str(folder.resolve())
    store.reset_agent_settings_cache()

def test_lookup_agent_folder_handles_import_error(monkeypatch):
    import sys
    monkeypatch.setitem(sys.modules, "swarm.core.agent_settings", None)
    # Should not raise exception
    assert lookup_agent_folder("non_existent_agent") == ""


def test_missing_auto_run_folder_falls_back_to_none():
    """A cleaned-up per-run workspace must not block session resume."""
    from swarm.core.workdir import get_workspaces_dir

    missing = get_workspaces_dir() / "run-abcdef123456"
    assert not missing.exists()
    assert resolve_agent_folder(str(missing)) is None


def _fake_section_folder(monkeypatch, *, folder: str, principal=""):
    """Stand in for the preferences row read, recording who asked."""
    from swarm.core import user_preferences

    seen: dict = {}

    def fake_for_agent(who, agent_id):
        seen["principal"] = who
        seen["agent_id"] = agent_id
        return folder if who == "op" else ""

    monkeypatch.setattr(user_preferences, "section_folder_for_agent", fake_for_agent)
    monkeypatch.setattr(user_preferences, "strict_section_folder_for_agent", fake_for_agent)
    monkeypatch.setattr(
        user_preferences,
        "section_folder_principal",
        lambda explicit=None: str(explicit or "").strip() or principal,
    )
    return seen


def test_section_folder_is_a_default_below_the_stored_folder(tmp_path, monkeypatch):
    """#2364: a Section folder is defaulted to, never imposed on the seat."""
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    store.reset_agent_settings_cache()
    stored = tmp_path / "stored"
    section = tmp_path / "section"
    stored.mkdir()
    section.mkdir()
    store.update_settings("cli_agent", {"folder": str(stored)})
    seen = _fake_section_folder(monkeypatch, folder=str(section), principal="op")

    # The seat's own Folder wins and the preferences row is never even asked.
    assert lookup_agent_folder("cli_agent", {"principal": "op"}) == str(stored)
    assert seen == {}

    # An explicit per-request folder outranks it as well.
    request = tmp_path / "request"
    request.mkdir()
    assert lookup_agent_folder("cli_agent", {"folder": str(request)}) == str(request)

    # With nothing more specific, the Section default supplies the value.
    store.update_settings("cli_agent", {"folder": ""})
    store.reset_agent_settings_cache()
    assert lookup_agent_folder("cli_agent", {"principal": "op"}) == str(section)
    assert seen["principal"] == "op"
    store.reset_agent_settings_cache()


def test_section_folder_needs_a_trusted_principal(tmp_path, monkeypatch):
    """#2364 tenant guard: no trusted principal → no other principal's folder."""
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    store.reset_agent_settings_cache()
    section = tmp_path / "section"
    section.mkdir()
    # The row belongs to "op"; the lookup arrives from an unnamed caller.
    _fake_section_folder(monkeypatch, folder=str(section), principal="")

    assert lookup_agent_folder("cli_agent") == ""
    assert lookup_agent_folder("cli_agent", {"principal": "tenant-b"}) == ""

    assert resolve_session_cwd(agent_id="cli_agent") is None


def test_missing_user_folder_still_errors(tmp_path):
    missing = tmp_path / "run-abcdef123456"  # run-shaped but NOT under workspaces
    with pytest.raises(AgentFolderError):
        resolve_agent_folder(str(missing))


# REPLACED premise (`test_lookup_inherits_section_folder_from_params`): a
# client `rail_sections` snapshot once granted an inherited section cwd in
# this test. That is now a closed security invariant — the snapshot exercise
# below is negative-only (`test_malicious_client_snapshot_cannot_pick_a_directory`,
# `test_client_snapshot_cannot_fill_a_blank_stored_layout`), and the same
# inheritance is covered server-side from the persisted stores.


def test_explicit_agent_folder_overrides_section_folder(tmp_path, monkeypatch):
    """#2364: agent's own explicit folder wins over inherited section folder."""
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    store.reset_agent_settings_cache()
    agent_dir = tmp_path / "agent_custom"
    agent_dir.mkdir()
    section_dir = tmp_path / "sec_workspace"
    section_dir.mkdir()
    store.update_settings("custom_worker", {"folder": str(agent_dir)})

    params = {
        "rail_sections": {
            "sections": [
                {"id": "sec_dev", "name": "Dev", "folder": str(section_dir)}
            ],
            "membership": {"custom_worker": "sec_dev"},
        }
    }
    assert lookup_agent_folder("custom_worker", params=params) == str(agent_dir)
    store.reset_agent_settings_cache()


def test_lookup_inherits_section_folder_from_persisted_store(tmp_path, monkeypatch):
    """#2364: section folder stored in agent_sections.json is durable across restarts."""
    from swarm.core import agent_sections

    sections_file = tmp_path / "agent_sections.json"
    monkeypatch.setenv("SWARM_AGENT_SECTIONS_PATH", str(sections_file))
    agent_sections.reset_sections_cache()

    sec_dir = tmp_path / "persisted_section_dir"
    sec_dir.mkdir()
    agent_sections._write_store({
        "sections": [
            {"id": "sec_1", "name": "Backend", "folder": str(sec_dir)}
        ],
        "membership": {"lead_coder": "sec_1"}
    })
    agent_sections.reset_sections_cache()

    assert lookup_agent_folder("lead_coder") == str(sec_dir)
    agent_sections.reset_sections_cache()




def _write_pref_layout(principal, folder, agent="lead_coder", section="sec_1"):
    from swarm.core.user_preferences import RAIL_SECTIONS_KEY
    from swarm.models.preferences import UserPreference

    UserPreference.objects.update_or_create(
        principal=principal,
        defaults={
            "values": {
                RAIL_SECTIONS_KEY: {
                    "sections": [{"id": section, "name": "S", "folder": folder}],
                    "membership": {agent: section},
                }
            }
        },
    )


def _write_file_layout(tmp_path, monkeypatch, folder, agent="lead_coder", section="sec_1"):
    from swarm.core import agent_sections

    monkeypatch.setenv("SWARM_AGENT_SECTIONS_PATH", str(tmp_path / "agent_sections.json"))
    agent_sections.reset_sections_cache()
    agent_sections._write_store(
        {
            "sections": [{"id": section, "name": "S", "folder": folder}],
            "membership": {agent: section},
        }
    )
    agent_sections.reset_sections_cache()


@pytest.mark.django_db
def test_rail_layout_outranks_a_stale_sections_file(tmp_path, monkeypatch):
    """The WebUI writes UserPreference only; an old file must not shadow it."""
    from swarm.core import agent_sections
    from swarm.core.user_preferences import primary_operator_principal

    _write_file_layout(tmp_path, monkeypatch, "/stale/from/file")
    _write_pref_layout(primary_operator_principal(), "/live/from/rail")
    assert lookup_agent_folder("lead_coder") == "/live/from/rail"
    agent_sections.reset_sections_cache()


@pytest.mark.django_db
def test_sections_file_answers_when_the_layout_has_no_folder(tmp_path, monkeypatch):
    from swarm.core import agent_sections
    from swarm.core.user_preferences import primary_operator_principal

    _write_file_layout(tmp_path, monkeypatch, "/from/file")
    _write_pref_layout(primary_operator_principal(), "")
    assert lookup_agent_folder("lead_coder") == "/from/file"
    agent_sections.reset_sections_cache()


@pytest.mark.django_db
def test_bound_principal_reads_its_own_layout_not_the_operators(tmp_path, monkeypatch):
    from swarm.core import agent_sections
    from swarm.core.agent_folder import bind_section_principal
    from swarm.core.user_preferences import primary_operator_principal

    monkeypatch.setenv("SWARM_AGENT_SECTIONS_PATH", str(tmp_path / "none.json"))
    agent_sections.reset_sections_cache()
    _write_pref_layout(primary_operator_principal(), "/operator/dir")
    _write_pref_layout("user:alice", "/alice/dir")
    assert lookup_agent_folder("lead_coder") == "/operator/dir"
    with bind_section_principal("user:alice"):
        assert lookup_agent_folder("lead_coder") == "/alice/dir"
    # The binding does not outlive its block.
    assert lookup_agent_folder("lead_coder") == "/operator/dir"
    agent_sections.reset_sections_cache()


def test_archived_section_folder_is_not_inherited():
    params = {
        "rail_sections": {
            "sections": [{"id": "s", "folder": "/gone", "archived": True}],
            "membership": {"a": "s"},
        }
    }
    assert lookup_agent_folder("a", params=params) == ""


def test_unassigned_section_folder_never_inherited():
    params = {
        "rail_sections": {
            "sections": [
                {"id": "unassigned", "folder": "/victim"},
            ],
            "membership": {"unassigned_agent": "unassigned"},
        },
    }
    assert lookup_agent_folder("unassigned_agent", params=params) == ""


def test_whitespace_section_id_matches_in_stored_layouts(tmp_path, monkeypatch, settings):
    """Trimmed section ids still match on the server-owned stores.

    Auth-off operator compatibility: the file fallback is allowed only for the
    primary operator with ``ENABLE_API_AUTH`` off, so the test opts in
    explicitly.
    """
    from swarm.core import agent_sections, user_preferences

    settings.ENABLE_API_AUTH = False
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    store.reset_agent_settings_cache()
    monkeypatch.setenv("SWARM_AGENT_SECTIONS_PATH", str(tmp_path / "agent_sections.json"))
    agent_sections.reset_sections_cache()
    agent_sections._write_store(
        {
            "sections": [{"id": " sec_1 ", "name": "S", "folder": "/stored/dir"}],
            "membership": {"worker": " sec_1 "},
        }
    )
    agent_sections.reset_sections_cache()
    monkeypatch.setattr(
        user_preferences,
        "primary_operator_principal",
        lambda: "user:admin",
    )
    _fake_section_folder(monkeypatch, folder="", principal="user:admin")
    try:
        assert lookup_agent_folder("worker") == "/stored/dir"
    finally:
        agent_sections.reset_sections_cache()
        store.reset_agent_settings_cache()


def test_relative_folder_path_is_rejected():
    with pytest.raises(AgentFolderError, match="must be an absolute path"):
        resolve_agent_folder("relative/path")

    with pytest.raises(AgentFolderError, match="must be an absolute path"):
        resolve_agent_folder("../../etc")


@pytest.mark.django_db
def test_auth_does_not_borrow_the_operators_section_folder(tmp_path, monkeypatch, settings):
    """A named tenant, and an unbound caller, do not inherit the operator's cwd.

    The first section read fails closed when auth is on. A later read of the
    same turn used to ignore that and open the primary operator's layout.
    """
    from swarm.core import agent_sections

    settings.ENABLE_API_AUTH = True
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    monkeypatch.setenv("SWARM_AGENT_SECTIONS_PATH", str(tmp_path / "none.json"))
    store.reset_agent_settings_cache()
    agent_sections.reset_sections_cache()
    from swarm.core.user_preferences import primary_operator_principal

    _write_pref_layout(primary_operator_principal(), "/operator/secret")
    assert lookup_agent_folder("lead_coder", principal="user:alice") == ""
    assert lookup_agent_folder("lead_coder") == ""
    agent_sections.reset_sections_cache()
    store.reset_agent_settings_cache()


def test_chat_turn_drops_a_client_principal(monkeypatch):
    """The signed-in user owns the section-folder principal. The frame does not."""
    import asyncio

    from swarm.chat.stubs_mixin import StubsMixin

    captured: list[dict] = []

    class _Blueprint:
        def set_params(self, params):
            captured.append(dict(params))

    class _User:
        is_authenticated = True

        def get_username(self):
            return "alice"

    class _Consumer:
        user = _User()
        conversation_id = "c1"
        messages: list = []

        async def send_error_message(self, *_a, **_k):
            return None

    async def _instance(*_a, **_k):
        return _Blueprint()

    def _stop(*_a, **_k):
        raise RuntimeError("stop-after-params")

    monkeypatch.delenv("SWARM_TEST_MODE", raising=False)
    monkeypatch.setattr("swarm.consumers._gate_provider_rate_limit", lambda *_a, **_k: _async_none())
    monkeypatch.setattr("swarm.views.utils.get_blueprint_instance", _instance)
    monkeypatch.setattr("swarm.core.chat_store.user_key_for", lambda _user: "user-key")
    monkeypatch.setattr("swarm.core.agent_mcp.apply_turn_plugin_tools", _stop)

    consumer = _Consumer()
    call = StubsMixin.respond_with_blueprint.__get__(consumer, _Consumer)
    with pytest.raises(RuntimeError, match="stop-after-params"):
        asyncio.run(
            call(
                "cli_agent",
                "message-response-1",
                params={"principal": "user:victim", "folder": ""},
            )
        )
    assert captured, "the turn never reached set_params"
    assert captured[-1]["principal"] == "user:alice"


async def _async_none():
    return None


def test_lookup_agent_folder_aborts_on_unexpected_preference_error(monkeypatch):
    from swarm.core import user_preferences

    def _boom(*_args, **_kwargs):
        raise RuntimeError("db connection failed")

    monkeypatch.setattr(user_preferences, "section_folder_for_agent", _boom)
    monkeypatch.setattr(user_preferences, "strict_section_folder_for_agent", _boom)
    from swarm.core.agent_folder import bind_section_principal

    with bind_section_principal("op"), pytest.raises(
        user_preferences.SectionFolderReadError
    ) as error:
        lookup_agent_folder("cli_agent", principal="op")
    assert isinstance(error.value.__cause__, RuntimeError)


# ------------------------------------------------- A-195 corrections (2364 gaps)
# Invariant set, tightened by the security correction:
#   * a client rail_sections/section_talk snapshot NEVER supplies an inherited
#     section cwd (only params.folder, which is explicit, and the server's own
#     stores can pick a directory);
#   * an unexpected database failure never silently becomes a fallback path
#     that could hand back another owner's directory;
#   * agent_sections.json is global: a tenant or an unbound caller under auth
#     never reads it, and a principal the client cannot name is required.

def _mute_other_stores(tmp_path, monkeypatch, *, folder_stub):
    """Point agent_settings and the sections file at absent tmp files."""
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    monkeypatch.setenv("SWARM_AGENT_SECTIONS_PATH", str(tmp_path / "none.json"))
    store.reset_agent_settings_cache()
    from swarm.core import agent_sections

    agent_sections.reset_sections_cache()
    if folder_stub:
        _fake_section_folder(monkeypatch, folder=str(folder_stub), principal="op")


def test_malicious_client_snapshot_cannot_pick_a_directory(tmp_path, monkeypatch):
    """A client rail_sections snapshot naming another directory yields nothing."""
    malicious = {
        "rail_sections": {
            "sections": [{"id": "sec_x", "name": "X", "folder": "/victim/private/dir"}],
            "membership": {"worker_1": "sec_x"},
        }
    }
    _mute_other_stores(tmp_path, monkeypatch, folder_stub=None)
    assert lookup_agent_folder("worker_1", params=malicious) == ""
    malicious_talk = dict(malicious, section_talk=malicious["rail_sections"])
    assert lookup_agent_folder("worker_1", params=malicious_talk) == ""


def test_client_snapshot_cannot_fill_a_blank_stored_layout(tmp_path, monkeypatch):
    """Stored layout absent/blank: snapshot must not become the owner's cwd."""
    from swarm.core import agent_sections

    malicious = {
        "rail_sections": {
            "sections": [{"id": "sec_x", "name": "X", "folder": "/victim/dir"}],
            "membership": {"worker_1": "sec_x"},
        }
    }
    # The file store knows the real membership but carries no folder.
    monkeypatch.setenv("SWARM_AGENT_SECTIONS_PATH", str(tmp_path / "agent_sections.json"))
    agent_sections.reset_sections_cache()
    agent_sections._write_store(
        {"sections": [{"id": "sec_x", "name": "X", "folder": ""}], "membership": {"worker_1": "sec_x"}}
    )
    agent_sections.reset_sections_cache()
    _fake_section_folder(monkeypatch, folder="", principal="op")
    assert lookup_agent_folder("worker_1", params=malicious) == ""
    agent_sections.reset_sections_cache()


def test_explicit_params_folder_outranks_a_malicious_snapshot(tmp_path, monkeypatch):
    """params.folder stays the explicit contract, snapshot merely untrusted."""
    request_dir = tmp_path / "request"
    request_dir.mkdir()
    malicious = {
        "folder": str(request_dir),
        "rail_sections": {
            "sections": [{"id": "sec_x", "name": "X", "folder": "/victim/dir"}],
            "membership": {"worker_1": "sec_x"},
        },
    }
    _mute_other_stores(tmp_path, monkeypatch, folder_stub=None)
    assert lookup_agent_folder("worker_1", params=malicious) == str(request_dir)


@pytest.mark.django_db
def test_tenant_blank_layout_never_reads_the_global_sections_file(tmp_path, monkeypatch, settings):
    """Auth on, tenant layout blank, global file populated → fail closed."""
    from swarm.core import agent_sections

    settings.ENABLE_API_AUTH = True
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    store.reset_agent_settings_cache()
    _write_file_layout(tmp_path, monkeypatch, "/operator/secret")
    _write_pref_layout("user:tenant", "")
    assert lookup_agent_folder("lead_coder", principal="user:tenant") == ""
    assert lookup_agent_folder("lead_coder") == ""  # unbound under auth
    agent_sections.reset_sections_cache()
    store.reset_agent_settings_cache()


@pytest.mark.django_db
def test_bound_non_operator_never_reads_the_global_sections_file(tmp_path, monkeypatch):
    """Auth off: a trusted principal that is not the operator gets no file cwd."""
    _write_file_layout(tmp_path, monkeypatch, "/operator/dir")
    _write_pref_layout("user:alice", "")
    from swarm.core import agent_sections
    from swarm.core.user_preferences import primary_operator_principal

    assert primary_operator_principal() != "user:alice"
    assert lookup_agent_folder("lead_coder", principal="user:alice") == ""
    agent_sections.reset_sections_cache()


@pytest.mark.django_db
def test_missing_row_still_falls_back_to_the_operator_file(tmp_path, monkeypatch):
    """A missing row is not an error: the operator file fallback still answers."""
    from swarm.core import agent_sections
    from swarm.core.user_preferences import primary_operator_principal
    from swarm.models.preferences import UserPreference

    UserPreference.objects.filter(principal=primary_operator_principal()).delete()
    _write_file_layout(tmp_path, monkeypatch, "/from/file")
    assert lookup_agent_folder("lead_coder") == "/from/file"
    agent_sections.reset_sections_cache()


@pytest.mark.django_db
def test_unexpected_db_failure_does_not_reach_the_file_fallback(tmp_path, monkeypatch):
    """A failing preferences read is distinct from a missing row: no file cwd."""
    from django.db import OperationalError

    _write_file_layout(tmp_path, monkeypatch, "/from/file")
    from swarm.models.preferences import UserPreference

    class _BrokenManager:
        def filter(self, *_a, **_k):
            raise OperationalError("db connection failed")

    monkeypatch.setattr(UserPreference, "objects", _BrokenManager(), raising=True)
    from swarm.core.user_preferences import SectionFolderReadError

    # Unexpected DB failure is not an ordinary absent row. This aborts before
    # a global-file fallback or any process launch, with its cause intact.
    with pytest.raises(SectionFolderReadError) as failure:
        lookup_agent_folder("lead_coder")
    assert isinstance(failure.value.__cause__, OperationalError)


def test_strict_row_read_preserves_the_database_error_cause(monkeypatch):
    """The strict read never collapses an unexpected failure into "no row"."""
    from django.db import OperationalError
    from swarm.core import user_preferences
    from swarm.models.preferences import UserPreference

    class _BrokenManager:
        def filter(self, *_a, **_k):
            raise OperationalError("db connection failed")

    monkeypatch.setattr(UserPreference, "objects", _BrokenManager(), raising=True)
    with pytest.raises(user_preferences.SectionFolderReadError) as excinfo:
        user_preferences.strict_section_folder_for_agent("user:alice", "lead_coder")
    assert isinstance(excinfo.value.__cause__, OperationalError)


@pytest.mark.django_db
def test_strict_folder_read_distinguishes_a_missing_row(tmp_path, monkeypatch):
    """Missing row → no folder, no exception; the call stays sync-safe."""
    from swarm.core.user_preferences import primary_operator_principal
    from swarm.core.user_preferences import strict_section_folder_for_agent

    assert strict_section_folder_for_agent("user:nobody", "lead_coder") == ""
    assert strict_section_folder_for_agent("", "lead_coder") == ""
    assert primary_operator_principal()


@pytest.mark.django_db
def test_async_strict_row_read_propagates_unexpected_failure(monkeypatch):
    """The async branch wraps the thread's database failure, not swallows it."""
    import asyncio

    from django.db import OperationalError

    from swarm.core import user_preferences
    from swarm.core.agent_folder import (
        bind_section_principal,
        resolve_session_cwd_async,
    )
    from swarm.models.preferences import UserPreference

    class _BrokenManager:
        def filter(self, *_a, **_k):
            raise OperationalError("db connection failed")

    monkeypatch.setattr(UserPreference, "objects", _BrokenManager(), raising=True)

    async def _in_loop():
        with bind_section_principal("user:alice"):
            return await resolve_session_cwd_async(agent_id="lead_coder")

    with pytest.raises(user_preferences.SectionFolderReadError) as excinfo:
        asyncio.run(_in_loop())
    assert isinstance(excinfo.value.__cause__, OperationalError)


def test_stored_blank_layout_with_stale_file_keeps_operator_fallback(
    tmp_path, monkeypatch, settings
):
    """Regression guard kept deliberately green: auth-off operator file fallback.

    Explicitly opts into the single-operator mode: with ``ENABLE_API_AUTH``
    off and the primary operator resolved, the global ``agent_sections.json``
    file may supply the fallback folder.
    """
    from swarm.core import agent_sections, user_preferences

    settings.ENABLE_API_AUTH = False
    monkeypatch.setenv("SWARM_AGENT_SETTINGS_PATH", str(tmp_path / "agent_settings.json"))
    store.reset_agent_settings_cache()
    monkeypatch.setenv("SWARM_AGENT_SECTIONS_PATH", str(tmp_path / "agent_sections.json"))
    agent_sections.reset_sections_cache()
    agent_sections._write_store(
        {"sections": [{"id": "sec_1", "name": "S", "folder": "/from/file"}], "membership": {"lead_coder": "sec_1"}}
    )
    agent_sections.reset_sections_cache()
    monkeypatch.setattr(
        user_preferences,
        "primary_operator_principal",
        lambda: "user:admin",
    )
    _fake_section_folder(monkeypatch, folder="", principal="user:admin")
    try:
        assert lookup_agent_folder("lead_coder") == "/from/file"
    finally:
        agent_sections.reset_sections_cache()
        store.reset_agent_settings_cache()
