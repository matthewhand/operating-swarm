"""Unit tests for the REQ-144 preferences registry helpers."""

import sys

import pytest
from django.contrib.auth import get_user_model
from django.test import RequestFactory

from swarm.core.user_preferences import (
    ACTIVITY_LOG_VISIBILITY_KEY,
    coerce_values,
    is_secret_key,
    merge_values,
    normalize_agent_dropdowns,
    normalize_favourites,
    normalize_hostname_override,
    preference_identity,
    public_payload,
)

User = get_user_model()


def test_normalize_favourites_dedupes_and_fills_names():
    pins = normalize_favourites(
        ["codey", {"id": "codey", "name": "Codey"}, {"id": "stewie"}, {"id": ""}, 3]
    )
    assert pins == [
        {"id": "codey", "name": "codey"},
        {"id": "stewie", "name": "stewie"},
    ]


def test_secret_keys_are_dropped_from_the_bag():
    assert is_secret_key("api_key")
    assert is_secret_key("openai_token")
    bag = coerce_values(
        {
            "favourites": [{"id": "support"}],
            "hidden_agents": ["gate", "gate", ""],
            "theme": "dark",
            "api_key": "sk-nope",
        }
    )
    assert bag["favourites"] == [{"id": "support", "name": "support"}]
    assert bag["hidden_agents"] == ["gate"]
    assert bag["theme"] == "dark"
    assert "api_key" not in bag


def test_merge_values_patches_known_keys_only():
    current = {"favourites": [{"id": "support", "name": "Support"}], "theme": "light"}
    merged = merge_values(current, {"hidden_agents": ["skeptic"], "theme": "dark"})
    assert merged["favourites"] == [{"id": "support", "name": "Support"}]
    assert merged["hidden_agents"] == ["skeptic"]
    assert merged["theme"] == "dark"


def test_extras_bag_keeps_role_agent_tip_dismissed():
    bag = coerce_values({"role_agent_tip_dismissed": True, "theme": "dark"})
    assert bag["role_agent_tip_dismissed"] is True
    payload = public_payload(
        principal="user:alice",
        guest=False,
        empty=False,
        values=bag,
    )
    assert payload["values"]["role_agent_tip_dismissed"] is True


def test_public_payload_marks_empty_and_lists_registry():
    payload = public_payload(principal="user:alice", guest=False, empty=True)
    assert payload["object"] == "user_preferences"
    assert payload["empty"] is True
    assert payload["favourites"] == []
    assert payload["hostname_override"] == ""
    assert [item["key"] for item in payload["registry"]] == [
        "favourites",
        "hidden_agents",
        "hostname_override",
        "context_auto_compress_pct",
        "context_strategy",
        "context_cull_trigger_pct",
        "context_cull_fraction_pct",
        "context_compress_api_only",
        "theme",
        "theme_navbar_mode",
        "bubble_theme",
        "rail_sections",
        "hide_unsupported_agent_picker",
        "hide_unsupported_session_picker",
        "operator_profile",
        "about_me",
        "activity_log_visibility",
        "role_assignments",
        "floating_badge_fields",
        "model_favourites",
        "user_reaction_emojis",
        "composer_target_tint",
        "context_idle_compaction",
        "timezone",
    ]
    assert payload["timezone"] == ""
    assert payload["user_reaction_emojis"] == ["👍", "👎"]
    assert payload["composer_target_tint"] is True
    assert payload["context_auto_compress_pct"] == 80
    assert payload["context_strategy"] == "compress"
    assert payload["context_cull_trigger_pct"] == 90
    assert payload["context_cull_fraction_pct"] == 50
    assert payload["theme"] == "system"
    assert payload["theme_navbar_mode"] == "if_not_system"
    assert payload["bubble_theme"] == ""
    assert payload["operator_profile"] == {"name": "", "timezone": "", "about": ""}
    assert payload["about_me"] == ""
    assert payload["activity_log_visibility"] == "operator"


def test_normalize_agent_dropdowns_keeps_safe_fields_only():
    cleaned = normalize_agent_dropdowns(
        {
            "cli_agent": {"cli": " grok ", "model": "grok-4", "api_key": "sk-nope"},
            "": {"cli": "agy"},
            "api_key": {"cli": "grok"},
            "codey": "grok",
        }
    )
    assert cleaned == {"cli_agent": {"cli": "grok", "model": "grok-4"}}


def test_activity_log_visibility_pref_coerces_and_merges(tmp_path, monkeypatch):
    from swarm.core import activity_log as al

    monkeypatch.setenv(al.ENV_LOG_PATH, str(tmp_path / "activity_log.jsonl"))
    monkeypatch.delenv(al.ENV_VISIBILITY, raising=False)
    bag = coerce_values({"activity_log_visibility": "nope"})
    assert bag[ACTIVITY_LOG_VISIBILITY_KEY] == "operator"
    merged = merge_values(bag, {ACTIVITY_LOG_VISIBILITY_KEY: "all"})
    assert merged[ACTIVITY_LOG_VISIBILITY_KEY] == "all"
    assert al.get_activity_log_visibility() == "all"
    payload = public_payload(
        principal="user:alice",
        guest=False,
        empty=False,
        values=merged,
    )
    assert payload[ACTIVITY_LOG_VISIBILITY_KEY] == "all"


def test_normalize_hostname_override_strips_controls_and_caps_length():
    assert normalize_hostname_override("  lab-box\n") == "lab-box"
    assert normalize_hostname_override(None) == ""
    long_name = "x" * 300
    assert len(normalize_hostname_override(long_name)) == 255


def test_preference_identity_uses_authenticated_user():
    factory = RequestFactory()
    request = factory.get("/v1/preferences/")
    request.user = User(username="alice")
    user, principal, guest = preference_identity(request)
    assert user is request.user
    assert principal == "user:alice"
    assert guest is False


def test_composer_target_tint_pref_coerces_and_merges():
    from swarm.core.user_preferences import (
        COMPOSER_TARGET_TINT_KEY,
        normalize_composer_target_tint,
    )

    # Defaults to True on absent or empty string
    assert normalize_composer_target_tint(None) is True
    assert normalize_composer_target_tint("") is True
    assert normalize_composer_target_tint(True) is True
    assert normalize_composer_target_tint("true") is True
    assert normalize_composer_target_tint("1") is True
    assert normalize_composer_target_tint(False) is False
    assert normalize_composer_target_tint("false") is False
    assert normalize_composer_target_tint("0") is False

    # Coerce values bag
    bag = coerce_values({})
    assert bag[COMPOSER_TARGET_TINT_KEY] is True
    bag_off = coerce_values({COMPOSER_TARGET_TINT_KEY: False})
    assert bag_off[COMPOSER_TARGET_TINT_KEY] is False

    # Merge patch
    merged = merge_values(bag, {COMPOSER_TARGET_TINT_KEY: "false"})
    assert merged[COMPOSER_TARGET_TINT_KEY] is False

    # Public payload serialization
    payload = public_payload(
        principal="user:alice",
        guest=False,
        empty=False,
        values=merged,
    )
    assert payload[COMPOSER_TARGET_TINT_KEY] is False


# --------------------------------------------------------------- #2364 folders


def test_section_folder_normalization_defaults_to_unset():
    from swarm.core.user_preferences import normalize_rail_sections

    bag = normalize_rail_sections({"sections": [{"id": "s1", "name": "Work"}]})
    # Rows written before #2364 have no folder key and normalize to exactly the
    # "assigned no folder" state, so the rail needs no migration branch.
    assert bag["sections"][0]["folder"] == ""
    assert bag["sections"][0]["name"] == "Work"


def test_section_folder_survives_normalization_and_reads_back():
    from swarm.core.user_preferences import normalize_rail_sections

    bag = normalize_rail_sections(
        {"sections": [{"id": "s1", "name": "W", "folder": "  /srv/work  "}]}
    )
    assert bag["sections"][0]["folder"] == "/srv/work"


def test_section_folder_validation_refuses_an_unstorable_path():
    from swarm.core.user_preferences import (
        RailSectionsError,
        validate_rail_sections,
    )

    # A bad folder is a 400 naming the section, not a silently-dropped property
    # that would read back as "cleared".
    with pytest.raises(RailSectionsError) as excinfo:
        validate_rail_sections(
            {"sections": [{"id": "s1", "name": "W", "folder": "/srv/w\x00rk"}]}
        )
    assert "s1" in str(excinfo.value)


def test_section_folder_validation_accepts_blank_and_clearing():
    from swarm.core.user_preferences import (
        RailSectionsError,
        clean_section_folder,
        validate_rail_sections,
    )

    # Blank means "unset"/"cleared", which is a legitimate stored state.
    assert clean_section_folder("   ") == ""
    assert clean_section_folder(None) == ""
    assert clean_section_folder([]) is None
    bag = validate_rail_sections(
        {"sections": [{"id": "s1", "folder": ""}, {"id": "s2"}]}
    )
    assert [s["folder"] for s in bag["sections"]] == ["", ""]


def test_section_problems_report_damage_a_read_cannot_repair():
    from swarm.core.user_preferences import rail_section_problems

    raw = {"sections": [{"id": "s1", "folder": "bad\x00path"}, {"id": "s2"}]}
    problems = rail_section_problems(raw)
    assert len(problems) == 1
    assert "s1" in problems[0]
    # A deliberately cleared section is not damage.
    assert rail_section_problems({"sections": [{"id": "s1", "folder": ""}]}) == []


def test_section_folder_principal_fails_closed_under_api_auth(monkeypatch):
    """No trusted principal + auth on => no row, not the admin row.

    Falling back to ``primary_operator_principal`` here would hand every
    authenticated tenant the operator's section folders — a cross-tenant cwd
    disclosure wearing the costume of a default.
    """
    from swarm.core import user_preferences as up

    monkeypatch.setattr(up.django_settings, "ENABLE_API_AUTH", True, raising=False)
    monkeypatch.setattr(up, "primary_operator_principal", lambda: "user:admin")
    assert up.section_folder_principal(None) == ""
    assert up.section_folder_principal("") == ""
    assert up.section_folder_principal("   ") == ""


def test_section_folder_principal_uses_operator_row_only_without_auth(monkeypatch):
    from swarm.core import user_preferences as up

    monkeypatch.setattr(up.django_settings, "ENABLE_API_AUTH", False, raising=False)
    monkeypatch.setattr(up, "primary_operator_principal", lambda: "user:admin")
    assert up.section_folder_principal(None) == "user:admin"


def test_section_folder_principal_prefers_the_explicit_trusted_value(monkeypatch):
    from swarm.core import user_preferences as up

    monkeypatch.setattr(up.django_settings, "ENABLE_API_AUTH", True, raising=False)
    assert up.section_folder_principal("session:abc") == "session:abc"


def test_section_folder_principal_survives_unreadable_settings(monkeypatch):
    from swarm.core import user_preferences as up

    class _Boom:
        def __getattr__(self, _name):
            raise RuntimeError("settings unavailable")

    monkeypatch.setattr(up, "django_settings", _Boom(), raising=False)
    assert up.section_folder_principal(None) == ""


def test_section_folder_is_durable_in_the_preferences_row(monkeypatch):
    """The folder lives in the UserPreference row, read back per principal."""
    from swarm.core import user_preferences as up

    class _Row:
        def __init__(self, values):
            self.values = values

    class _Rows:
        def __init__(self):
            self.store = {}

        def filter(self, **kw):
            principal = kw.get("principal")
            return _Q(self.store.get(principal))

    class _Q:
        def __init__(self, row):
            self.row = row

        def first(self):
            return self.row

    rows = _Rows()
    rows.store["user:alice"] = _Row(
        {up.RAIL_SECTIONS_KEY: {"sections": [{"id": "s1", "folder": "/srv/alice"}],
                                 "membership": {"cli_agent": "s1"}}}
    )
    # A stand-in for the real model: the point is that the row, not any
    # in-process cache, is what a later read resolves against.
    module = type(sys)("swarm.models.preferences")
    module.UserPreference = type("UserPreference", (), {"objects": rows})
    monkeypatch.setitem(sys.modules, "swarm.models.preferences", module)

    assert up.section_folder_for_agent("user:alice", "cli_agent") == "/srv/alice"
    # A principal with no row files nothing.
    assert up.section_folder_for_agent("user:bob", "cli_agent") == ""
    # An empty principal reads no row at all, whatever is stored.
    assert up.section_folder_for_agent("", "cli_agent") == ""
    assert up.stored_rail_sections("user:alice")["sections"][0]["folder"] == "/srv/alice"


def test_section_folder_respects_membership_and_precedence(monkeypatch):
    from swarm.core import user_preferences as up

    bag = {
        "sections": [
            {"id": "s1", "name": "W", "folder": "/srv/w", "collapsed": False,
             "internalOnly": False},
        ],
        "membership": {"filed": "s1", "loose": "unassigned"},
        "unassignedCollapsed": False,
    }
    monkeypatch.setattr(up, "stored_rail_sections", lambda who: bag)

    assert up.section_folder_for_agent("user:alice", "filed") == "/srv/w"
    # The implicit "unassigned" bucket is not a section and carries no folder.
    assert up.section_folder_for_agent("user:alice", "loose") == ""
    assert up.section_folder_for_agent("user:alice", "unfiled") == ""
    assert up.section_folder_for_agent("user:alice", "") == ""
    assert up.section_folder_for_agent("user:alice", None) == ""


def test_cleared_section_folder_returns_no_folder(monkeypatch):
    from swarm.core import user_preferences as up

    bag = {"sections": [{"id": "s1", "name": "W", "folder": ""}],
           "membership": {"cli_agent": "s1"}, "unassignedCollapsed": False}
    monkeypatch.setattr(up, "stored_rail_sections", lambda who: bag)
    assert up.section_folder_for_agent("user:alice", "cli_agent") == ""


def test_validate_rail_sections_error_uses_display_name():
    from swarm.core.user_preferences import (
        RailSectionsError,
        validate_rail_sections,
    )

    with pytest.raises(RailSectionsError) as excinfo:
        validate_rail_sections(
            {"sections": [{"id": "s1", "name": "Engineering", "folder": "/srv/b*d"}]}
        )
    assert "Engineering" in str(excinfo.value)

    with pytest.raises(RailSectionsError) as excinfo2:
        validate_rail_sections(
            {"sections": [{"id": "s2", "folder": "/srv/b*d"}]}
        )
    assert "s2" in str(excinfo2.value)

    with pytest.raises(RailSectionsError, match="must be an object"):
        validate_rail_sections("not-a-dict")

    with pytest.raises(RailSectionsError, match="must be a list"):
        validate_rail_sections({"sections": "not-a-list"})


def test_merge_values_validates_rail_sections_strictly():
    from swarm.core.user_preferences import (
        RAIL_SECTIONS_KEY,
        RailSectionsError,
        empty_values,
        merge_values,
    )

    current = empty_values()
    with pytest.raises(RailSectionsError):
        merge_values(current, {RAIL_SECTIONS_KEY: {"sections": [{"id": "s1", "folder": "/bad/*/path"}]}})


def test_stored_rail_sections_async_safe(monkeypatch):
    import asyncio
    import sys
    from swarm.core import user_preferences as up

    class _Row:
        def __init__(self, values):
            self.values = values

    class _Rows:
        def __init__(self):
            self.store = {}

        def filter(self, **kw):
            principal = kw.get("principal")
            row = self.store.get(principal)
            return type("_Q", (), {"first": lambda self: row})()

    rows = _Rows()
    rows.store["user:async_op"] = _Row(
        {up.RAIL_SECTIONS_KEY: {"sections": [{"id": "s1", "name": "Async", "folder": "/srv/async"}]}}
    )
    module = type(sys)("swarm.models.preferences")
    module.UserPreference = type("UserPreference", (), {"objects": rows})
    monkeypatch.setitem(sys.modules, "swarm.models.preferences", module)

    async def _async_call():
        return up.stored_rail_sections("user:async_op")

    res = asyncio.run(_async_call())
    assert res["sections"][0]["folder"] == "/srv/async"
