"""An OpenMuse seat is sessions-only: it has no agent roster to pick.

This file used to pin the opposite. It asserted that the operate-list payload
carries one ``agents`` row per OpenMuse task, so the navbar Agent picker had
something to offer. That was a taxonomy OpenMuse does not have: an OpenMuse
"agent" is a prompt string, so every row the picker showed was a *session*
titled ``Reply with exactly: OK``. Picking one set ``?session=<task id>`` --
the Sessions control's job, done through the Agents control.

So the contract inverted:

  * the harness declares ``agents=False`` next to ``sessions=True``, and the
    declaration is published to clients so the SPA can stop painting
    conversations as agents;
  * genuine agent-bearing harnesses keep ``agents=True`` --
    TrueForge's real agent roster, Octop panes and Herdr's CLIs all still
    reach the picker unchanged;
  * a send still resolves a task id, still refuses the remote's own name, and
    still refuses a malformed id. A stale ``new-task`` target left over from
    the picker era means "no resume key", not a refusal.
"""

from __future__ import annotations

# Import the kernel first: the impl modules resolve their shared helpers through
# `swarm.core.remotes`, so importing an impl module before the kernel is a
# circular import. (Same ordering the other openmuse test files use.)
from swarm.core import remotes as _remotes  # noqa: F401

from swarm.core.remote_harness import REMOTE_IMPL_IDS, capabilities_for
from swarm.core.remote_impls.openmuse import NEW_TASK_ID, _resolve_task_id

# Impls whose list rows really are a nested roster: bots, panes, CLIs.
# Every registered impl but one, pinned id-by-id so a future `agents=False` has
# to be written down here instead of arriving as a silent UI change.
MULTI_AGENT_IMPLS = (
    "openwebui",
    "flowise",
    "n8n",
    "omb",
    "rakazo",
    "herdr",
    "trueforge",
    "octop",
    "swarm",
    # Paperclip's list rows are its company workers, which are what a task can
    # be assigned to — so it is a real nested roster, not an agentless
    # sessions-only harness. Written down here for the same reason as the rest.
    "paperclip",
)


class _Spec:
    id = "openmuse"
    name = "openmuse"
    agent = ""


def test_openmuse_declares_sessions_and_declines_agents():
    caps = capabilities_for("openmuse")
    assert caps.sessions is True
    assert caps.agents is False
    orca_caps = capabilities_for("orca")
    assert orca_caps.agents is False
    assert orca_caps.sessions is False
    assert orca_caps.list is False
    assert orca_caps.send is False


def test_a_named_openmuse_instance_declines_agents_too():
    # The Agents control is decided from the remote row the seat activated, and
    # chat hands the raw instance id through as the kind, so the classification
    # has to survive prefix matching rather than an exact id comparison.
    assert capabilities_for("openmuse-lab").agents is False
    assert capabilities_for("open_muse").agents is False


def test_every_other_harness_keeps_its_agent_roster():
    # Criterion: remotes that truly expose nested agents are unchanged. Pinned
    # impl-by-impl so a future `agents=False` has to be written down here.
    for impl_id in MULTI_AGENT_IMPLS:
        assert capabilities_for(impl_id).agents is True, impl_id
    assert set(MULTI_AGENT_IMPLS) | {"openmuse", "orca", "openrig", "hermes", "anythingllm"} == set(REMOTE_IMPL_IDS)


def test_hermes_and_anythingllm_are_sessions_not_agent_rosters():
    for rid in ("hermes", "hermes-orchestrator", "hermes-worker", "anythingllm"):
        caps = capabilities_for(rid)
        assert caps.sessions is True
        assert caps.agents is False
    kinds = {row["id"]: row for row in _remotes.list_remote_kinds()}
    assert kinds["hermes"]["capabilities"]["agents"] is False
    assert kinds["anythingllm"]["capabilities"]["agents"] is False


def test_the_agents_declaration_is_published_to_clients():
    # A capability the SPA cannot see is a capability it cannot act on: the
    # published payload is what `remotesCatalog.ts` normalises and what the
    # navbar reads to decide whether to mount the control at all.
    kinds = {row["id"]: row for row in _remotes.list_remote_kinds()}
    assert kinds["openmuse"]["capabilities"]["agents"] is False
    assert kinds["openmuse"]["capabilities"]["sessions"] is True
    for impl_id in MULTI_AGENT_IMPLS:
        assert kinds[impl_id]["capabilities"]["agents"] is True, impl_id

    spec = _remotes.default_spec("openmuse")
    caps = spec.public_dict()["capabilities"]
    assert caps["agents"] is False
    assert caps["sessions"] is True


def test_the_stale_sentinel_still_means_no_resume_key():
    # An operator may still have `?session=new-task` in history, or the old
    # value in Settings -> Remotes -> Target. Resolving it to "create a task"
    # is the answer they meant; refusing it would be a regression with no
    # upside now that nothing offers the sentinel.
    assert _resolve_task_id(_Spec(), NEW_TASK_ID, None) == ("", "")
    assert _resolve_task_id(_Spec(), "", NEW_TASK_ID) == ("", "")


def test_no_target_at_all_still_creates_a_task():
    assert _resolve_task_id(_Spec(), "", None) == ("", "")
    # And a real task id is still resumed, not re-created.
    assert _resolve_task_id(_Spec(), "task-a", None) == ("task-a", "")
    assert _resolve_task_id(_Spec(), "", "task-b") == ("task-b", "")


def test_the_remote_own_name_is_still_refused():
    # Never ask OpenMuse for a task named after the seat. The guard is
    # per-instance -- a named instance refuses its own id.
    assert _resolve_task_id(_Spec(), "openmuse", None) == ("", "self")

    class _PublicSpec:
        id = "openmuse_public"
        name = "openmuse_public"
        agent = ""

    assert _resolve_task_id(_PublicSpec(), "openmuse_public", None) == ("", "self")
    # Stricter still: the canonical kind names are refused on every instance, so
    # no seat can ever be talked into polling for a task called "openmuse".
    assert _resolve_task_id(_PublicSpec(), "openmuse", None) == ("", "self")
    assert _resolve_task_id(_PublicSpec(), "open-muse", None) == ("", "self")
    # A real task id is untouched.
    assert _resolve_task_id(_PublicSpec(), "7bb3ac61-8085-4ca8-b038-3fd7e1bc3253", None) == (
        "7bb3ac61-8085-4ca8-b038-3fd7e1bc3253",
        "",
    )


def test_a_malformed_id_is_still_refused():
    assert _resolve_task_id(_Spec(), "has space", None)[1] == "bad-id"
    assert _resolve_task_id(_Spec(), "x" * 200, None)[1] == "bad-id"
