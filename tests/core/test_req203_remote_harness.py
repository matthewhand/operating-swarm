"""REQ-203: each concrete remote satisfies RemoteHarness. No fifth kind."""

from __future__ import annotations

from typing import get_args

from swarm.core import remotes as remotes_core
from swarm.core.agent_kind import AgentKind, classify_agent_kind
from swarm.core.agent_types import AGENT_TYPES, agent_type_for_kind
from swarm.core.remote_harness import (
    COMPUTER_OPS,
    REMOTE_IMPL_IDS,
    SERVER_SIDE_ONLY_CAPABILITIES,
    USER_FACING_KIND,
    BoundRemoteHarness,
    RemoteCapabilities,
    RemoteHarness,
    all_harnesses,
    capabilities_for,
    computer_operate_stub,
    get_harness,
    implementation_catalog,
    is_remote_impl_id,
    normalize_impl_id,
    user_facing_kind,
)


def test_user_facing_kind_is_always_remote():
    assert USER_FACING_KIND == "remote"
    assert user_facing_kind("herdr") == "remote"
    assert user_facing_kind("hermes") == "remote"
    assert user_facing_kind("trueforge") == "remote"
    assert user_facing_kind("anythingllm") == "remote"
    assert user_facing_kind("openwebui") == "remote"
    assert set(REMOTE_IMPL_IDS) == {
        "hermes",
        "anythingllm",
        "openwebui",
        "flowise",
        "n8n",
        "omb",
        "rakazo",
        "herdr",
        "swarm",
        "trueforge",
        "octop",
        "openmuse",
        # Paperclip joins as a 13th *implementation*, not a fifth kind: the
        # assertion still pins an exact set, so a new harness has to be added
        # here deliberately rather than drifting in unannounced.
        "paperclip",
        # Orca joins as a read-only local metadata *implementation*, not a fifth kind.
        "orca",
        "openrig",
    }


def test_registry_covers_every_catalog_impl():
    # remotes.py registers wrappers at import.
    assert remotes_core.REMOTE_KIND_IDS == REMOTE_IMPL_IDS
    harnesses = {row.impl_id: row for row in all_harnesses()}
    assert set(harnesses) == set(REMOTE_IMPL_IDS)
    for impl_id, harness in harnesses.items():
        assert isinstance(harness, RemoteHarness)
        assert isinstance(harness, BoundRemoteHarness)
        assert harness.impl_id == impl_id
        assert harness.label
        assert harness.label != "OMB"
        assert isinstance(harness.capabilities, RemoteCapabilities)
        assert callable(harness.health)
        assert callable(harness.list)
        assert callable(harness.send)
        assert callable(harness.operate)
        assert get_harness(impl_id) is harness


def test_capabilities_computer_only_on_omb_and_rakazo():
    assert capabilities_for("omb").operate is True
    assert capabilities_for("rakazo").operate is True
    assert capabilities_for("hermes").operate is False
    assert capabilities_for("anythingllm").operate is False
    assert capabilities_for("herdr").operate is False
    assert capabilities_for("herdr").interrogate is False
    assert capabilities_for("herdr").send is False
    assert capabilities_for("herdr").transport == "cli"
    assert capabilities_for("hermes").transport == "http"
    assert capabilities_for("anythingllm").transport == "http"
    assert capabilities_for("hermes").sessions is True
    assert capabilities_for("anythingllm").sessions is True
    assert capabilities_for("openwebui").sessions is True
    assert capabilities_for("flowise").sessions is True
    assert capabilities_for("n8n").sessions is True
    assert capabilities_for("omb").sessions is False


def test_implementation_catalog_kind_is_remote_impl_is_id():
    catalog = remotes_core.list_remote_kinds()
    ids = [row["id"] for row in catalog]
    assert ids == list(REMOTE_IMPL_IDS)
    for row in catalog:
        assert row["kind"] == "remote"
        assert row["impl"] == row["id"]
        assert row["label"]
        assert "OMB" not in row["label"]
        caps = row["capabilities"]
        assert caps["health"] is (row["id"] != "openrig")
        if row["id"] == "openrig":
            assert not any(caps[x] for x in ("list", "send", "agents", "sessions", "tasks"))
            assert caps["transport"] == "http"
        elif row["id"] == "orca":
            assert caps["list"] is False
            assert caps["send"] is False
            assert caps["agents"] is False
            assert caps["sessions"] is False
            assert caps["transport"] == "cli"
        else:
            assert caps["list"] is True
            assert caps["send"] == (row["id"] != "herdr")
        # #1672: `operate` is gone from the wire. The catalog used to publish
        # True for omb/rakazo while `computer_operate_stub()` answered
        # `computer_operate_unwired` for them — the key announced a control no
        # call could deliver, and nothing in the SPA read it. The
        # server-side classification is unchanged (see the test above).
        assert "operate" not in caps
        for key in SERVER_SIDE_ONLY_CAPABILITIES:
            assert key not in caps


def test_the_public_dict_publishes_no_server_side_only_capability():
    # #1672. Both wire paths go through `as_dict()`: the kinds catalog
    # (`list_remote_kinds`) and every `/v1/remotes/` row (`public_dict`).
    for row in remotes_core.list_remote_kinds():
        for key in SERVER_SIDE_ONLY_CAPABILITIES:
            assert key not in row["capabilities"], row["id"]
    for kind in ("hermes", "omb", "rakazo", "herdr", "openmuse"):
        caps = remotes_core.default_spec(kind).public_dict()["capabilities"]
        assert caps["list"] is True
        assert caps["send"] == (kind != "herdr")
        assert caps["health"] is True
        assert "operate" not in caps, kind
        assert "interrogate" in caps and "sessions" in caps


def test_the_server_side_classification_survives_the_removal():
    # #1672: dropping the key from the payload must not change which message a
    # computer op gets. `operate` still says "this vendor is a computer remote"
    # and is still what separates the two honest refusals.
    assert SERVER_SIDE_ONLY_CAPABILITIES == ("operate",)
    assert capabilities_for("omb").operate is True
    assert capabilities_for("rakazo").operate is True
    assert capabilities_for("hermes").operate is False
    assert computer_operate_stub("omb", "computer-status").gap == "computer_operate_unwired"
    assert computer_operate_stub("hermes", "computer-status").gap == "computer_not_supported"
    for impl_id in REMOTE_IMPL_IDS:
        # Nothing claims a computer op works, whatever the classification says.
        assert computer_operate_stub(impl_id, "computer").ok is False


def test_public_dict_user_kind_is_remote():
    spec = remotes_core.default_spec("hermes")
    pub = spec.public_dict()
    assert pub["kind"] == "hermes"
    assert pub["impl"] == "hermes"
    assert pub["user_kind"] == "remote"
    assert pub["member"]["kind"] == "remote"


def test_computer_operate_stub_honest():
    omb = computer_operate_stub("omb", "computer-status")
    assert omb.ok is False
    assert omb.gap == "computer_operate_unwired"
    hermes = computer_operate_stub("hermes", "computer-status")
    assert hermes.ok is False
    assert hermes.gap == "computer_not_supported"
    listed = remotes_core.operate("omb", "computer-status", config={"llm": {}, "remotes": {}})
    assert listed.ok is False
    assert listed.op in COMPUTER_OPS or listed.op == "computer-status"


def test_herdr_is_remote_impl_not_fifth_kind():
    assert "herdr" not in AGENT_TYPES
    assert AGENT_TYPES == ("api", "cli", "remote")
    # classify_agent_kind grew the stored-design kind "blueprint" (REQ-49);
    # user-facing AGENT_TYPES stay three — blueprint maps to api.
    assert set(get_args(AgentKind)) == {"api", "cli", "remote", "blueprint"}
    assert agent_type_for_kind("blueprint") == "api"
    assert agent_type_for_kind("herdr") == "remote"
    assert classify_agent_kind("herdr") == "remote"
    assert classify_agent_kind("w3:p1", explicit="herdr") == "remote"
    assert classify_agent_kind("herdr:w3:p1") == "remote"
    assert classify_agent_kind("hermes") == "remote"
    assert classify_agent_kind("anythingllm") == "remote"
    assert classify_agent_kind("openwebui") == "remote"
    assert classify_agent_kind("open-webui") == "remote"
    assert classify_agent_kind("flowise") == "remote"
    assert classify_agent_kind("n8n") == "remote"
    assert classify_agent_kind("omb") == "remote"
    assert classify_agent_kind("rakazo") == "remote"
    assert classify_agent_kind("trueforge") == "remote"
    # Design-kind swarm stays API (not the nested remote impl).
    assert classify_agent_kind("swarm") == "api"
    assert agent_type_for_kind("swarm") == "api"
    assert is_remote_impl_id("herdr")
    assert is_remote_impl_id("open-swarm")
    assert is_remote_impl_id("trueforge")
    assert not is_remote_impl_id("swarm")
    assert normalize_impl_id("openmousbot") == "omb"
    assert normalize_impl_id("open-swarm") == "swarm"
    assert normalize_impl_id("true_forge") == "trueforge"
    assert normalize_impl_id("true-forge") == "trueforge"


def test_wrappers_expose_contract_methods_without_lan():
    """Protocol methods exist. Computer operate is a stub — no LAN HTTP."""
    spec = remotes_core.default_spec("hermes")
    harness = get_harness("hermes")
    assert harness is not None
    computer = harness.operate(spec, "computer-status", timeout=0.2)
    assert computer.ok is False
    assert computer.gap == "computer_not_supported"
    empty = {"llm": {}, "remotes": {}}
    health = harness.health(spec, timeout=0.2, config=empty)
    assert health.ok is False
    assert "not added as a remote" in health.detail
    assert "swarm-cli remotes set hermes" in health.detail


def test_implementation_catalog_helper_matches_settings_kinds():
    from_helper = implementation_catalog()
    from_remotes = remotes_core.list_remote_kinds()
    assert [row["id"] for row in from_helper] == [row["id"] for row in from_remotes]
    assert all(row["kind"] == "remote" for row in from_helper)
