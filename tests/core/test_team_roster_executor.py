"""TICKET #1291 — team roster executor dispatch, isolation, aggregation.

Hermetic: every runtime (blueprint / CLI / remote) is a monkeypatched fake, so
no LLM, subprocess, or network is touched.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from swarm.core import team_roster_executor as ex

pytestmark = pytest.mark.asyncio


def _roster(members, **extra):
    return {"id": "t1", "name": "Team One", "members": members, **extra}


def _member(member_id, kind, source, name=None, role="default"):
    return {
        "id": member_id,
        "name": name or member_id,
        "kind": kind,
        "role": role,
        "source": source,
    }


@pytest.fixture
def fake_runtimes(monkeypatch):
    """Record dispatch calls and return canned text per target id."""
    calls: list[tuple[str, str, str | None]] = []

    async def fake_blueprint(blueprint_id, prompt, *, brief=None, **_kwargs):
        calls.append(("blueprint", blueprint_id, brief))
        return f"bp:{blueprint_id}:{prompt}"

    async def fake_cli(cli_name, prompt, *, brief=None, **_kwargs):
        calls.append(("cli", cli_name, brief))
        return f"cli:{cli_name}:{prompt}"

    async def fake_remote(remote_id, prompt, *, brief=None, **_kwargs):
        calls.append(("remote", remote_id, brief))
        return ex.RemoteLegOutcome(text=f"remote:{remote_id}:{prompt}")

    monkeypatch.setattr(ex, "_run_blueprint_member", fake_blueprint)
    monkeypatch.setattr(ex, "_run_cli_member", fake_cli)
    monkeypatch.setattr(ex, "_run_remote_member", fake_remote)
    return calls


def _patch_roster(monkeypatch, roster):
    monkeypatch.setattr(ex, "resolve_roster", lambda rid: roster if rid == "t1" else None)


async def test_dispatch_per_kind_and_roster_order(monkeypatch, fake_runtimes):
    roster = _roster(
        [
            _member("jeeves", "api", "blueprint:jeeves", name="Jeeves"),
            _member("grok", "cli", "cli:grok", name="Grok CLI"),
            _member("hermes", "remote", "remote:hermes", name="Hermes"),
        ]
    )
    _patch_roster(monkeypatch, roster)

    run = await ex.execute_roster("t1", "all", "hello", config={})

    assert [r.kind for r in run.results] == ["blueprint", "cli", "remote"]
    assert [r.ok for r in run.results] == [True, True, True]
    assert [c[0] for c in fake_runtimes] == ["blueprint", "cli", "remote"]
    assert run.combined == (
        "Jeeves:\nbp:jeeves:hello\n\n"
        "Grok CLI:\ncli:grok:hello\n\n"
        "Hermes:\nremote:hermes:hello"
    )
    assert run.any_ok is True


async def test_placeholder_remote_source_resolves(monkeypatch, fake_runtimes):
    roster = _roster([_member("omb", "remote", "placeholder:remote:omb", name="OMB")])
    _patch_roster(monkeypatch, roster)

    run = await ex.execute_roster("t1", "all", "hi", config={})

    assert fake_runtimes == [("remote", "omb", None)]
    assert run.results[0].text == "remote:omb:hi"


async def test_target_single_member_only_runs_that_member(monkeypatch, fake_runtimes):
    roster = _roster(
        [
            _member("grok", "cli", "cli:grok", name="Grok"),
            _member("hermes", "remote", "remote:hermes", name="Hermes"),
        ]
    )
    _patch_roster(monkeypatch, roster)

    run = await ex.execute_roster("t1", "hermes", "ping", config={})

    assert [r.member_id for r in run.results] == ["hermes"]
    assert fake_runtimes == [("remote", "hermes", None)]


async def test_unknown_target_yields_empty(monkeypatch, fake_runtimes):
    roster = _roster([_member("grok", "cli", "cli:grok")])
    _patch_roster(monkeypatch, roster)

    run = await ex.execute_roster("t1", "does-not-exist", "ping", config={})

    assert run.results == []
    assert run.combined == ""
    assert fake_runtimes == []


async def test_missing_roster_yields_empty(monkeypatch):
    monkeypatch.setattr(ex, "resolve_roster", lambda _rid: None)

    run = await ex.execute_roster("nope", "all", "ping", config={})

    assert run.results == []
    assert run.combined == ""


async def test_per_member_timeout_is_isolated(monkeypatch):
    async def slow(*_a, **_k):
        await asyncio.sleep(5)
        return "too late"

    async def fast(*_a, **_k):
        return ex.RemoteLegOutcome(text="quick")

    monkeypatch.setattr(ex, "_run_cli_member", slow)
    monkeypatch.setattr(ex, "_run_remote_member", fast)
    roster = _roster(
        [
            _member("slow-cli", "cli", "cli:slow", name="Slow"),
            _member("fast-remote", "remote", "remote:fast", name="Fast"),
        ]
    )
    _patch_roster(monkeypatch, roster)

    run = await ex.execute_roster("t1", "all", "go", config={}, per_member_timeout=0.05)

    assert run.results[0].ok is False
    assert "timed out" in (run.results[0].error or "")
    assert run.results[1].ok is True
    assert "Fast:\nquick" in run.combined
    assert "Slow: [failed: timed out" in run.combined


async def test_member_error_does_not_fail_the_team(monkeypatch):
    async def boom(*_a, **_k):
        raise RuntimeError("kaboom")

    async def ok(*_a, **_k):
        return ex.RemoteLegOutcome(text="fine")

    monkeypatch.setattr(ex, "_run_cli_member", boom)
    monkeypatch.setattr(ex, "_run_remote_member", ok)
    roster = _roster(
        [
            _member("bad", "cli", "cli:bad", name="Bad"),
            _member("good", "remote", "remote:good", name="Good"),
        ]
    )
    _patch_roster(monkeypatch, roster)

    run = await ex.execute_roster("t1", "all", "go", config={})

    assert [r.ok for r in run.results] == [False, True]
    assert run.results[0].error == "kaboom"
    assert "Bad: [failed: kaboom]" in run.combined
    assert "Good:\nfine" in run.combined


async def test_cos_synthesis_is_prepended_and_not_duplicated(monkeypatch, fake_runtimes):
    roster = _roster(
        [
            _member("cos", "api", "blueprint:cos", name="Chief", role="default"),
            _member("grok", "cli", "cli:grok", name="Grok"),
        ],
        chief_of_staff_id="cos",
        chief_of_staff_instructions="coordinate",
    )
    _patch_roster(monkeypatch, roster)

    run = await ex.execute_roster("t1", "all", "go", config={})

    assert run.combined.startswith("Chief (Chief of Staff):\nbp:cos:go")
    assert run.combined.count("Chief (Chief of Staff)") == 1
    assert "Grok:\ncli:grok:go" in run.combined
    # CoS brief is injected for the CoS member (and only that member).
    assert fake_runtimes[0] == ("blueprint", "cos", "coordinate")
    assert fake_runtimes[1] == ("cli", "grok", None)


async def test_non_dispatchable_members_are_skipped(monkeypatch, fake_runtimes):
    roster = _roster(
        [
            _member("nested", "team", "team:nested", name="Nested"),
            _member("herdr", "herdr", "herdr:w3:p1", name="Herdr"),
            _member("grok", "cli", "cli:grok", name="Grok"),
        ]
    )
    _patch_roster(monkeypatch, roster)

    run = await ex.execute_roster("t1", "all", "go", config={})

    assert [r.member_id for r in run.results] == ["grok"]
    assert fake_runtimes == [("cli", "grok", None)]


async def test_default_source_for_unsourced_api_member(monkeypatch, fake_runtimes):
    roster = _roster([{"id": "codey", "name": "Codey", "kind": "api", "role": "default"}])
    _patch_roster(monkeypatch, roster)

    run = await ex.execute_roster("t1", "all", "go", config={})

    assert fake_runtimes == [("blueprint", "codey", None)]
    assert run.results[0].ok is True


async def test_runnable_members_helpers(monkeypatch):
    roster = _roster(
        [
            _member("jeeves", "api", "blueprint:jeeves"),
            _member("nested", "team", "team:nested"),
            _member("hermes", "remote", "placeholder:remote:hermes"),
        ]
    )
    _patch_roster(monkeypatch, roster)

    assert [m["id"] for m in ex.runnable_members(roster, "all")] == ["jeeves", "hermes"]
    assert ex.roster_has_runnable_members("t1") is True
    assert ex.roster_has_runnable_members("missing") is False


async def test_remote_reply_text_extraction():
    class _R:
        ok = True

        def __init__(self, data, detail=""):
            self.data = data
            self.detail = detail

    assert ex._remote_reply_text(_R({"text": "reply"})) == "reply"
    assert ex._remote_reply_text(_R({"response": "resp"})) == "resp"
    assert ex._remote_reply_text(_R({"job": {"message": "nested"}})) == "nested"
    assert ex._remote_reply_text(_R("plain")) == "plain"
    assert ex._remote_reply_text(_R({}, detail="Hermes reply")) == ""


@pytest.mark.django_db
async def test_run_cli_member_uses_registry(monkeypatch):
    import swarm.blueprints.common.cli_fusion_support as support

    class _Adapter:
        async def run(self, prompt, **_k):
            return SimpleNamespace(ok=True, text=f"cli reply: {prompt}", error=None, stderr="")

    class _Registry:
        def get(self, name):
            assert name == "grok"
            return _Adapter()

    monkeypatch.setattr(support, "build_registry", lambda _config: _Registry())

    text = await ex._run_cli_member("grok", "hi", brief="be terse", config={})
    assert text == "cli reply: be terse\n\nhi"


@pytest.mark.django_db
async def test_run_cli_member_raises_on_failure(monkeypatch):
    import swarm.blueprints.common.cli_fusion_support as support

    class _Adapter:
        async def run(self, _prompt, **_k):
            return SimpleNamespace(ok=False, text="", error="boom", stderr="")

    class _Registry:
        def get(self, _name):
            return _Adapter()

    monkeypatch.setattr(support, "build_registry", lambda _config: _Registry())

    with pytest.raises(RuntimeError, match="boom"):
        await ex._run_cli_member("grok", "hi", config={})


async def test_run_remote_member_uses_operate(monkeypatch):
    from swarm.core import remotes

    seen = {}

    def fake_operate(remote_id, op, **kwargs):
        seen["remote_id"] = remote_id
        seen["op"] = op
        seen["prompt"] = kwargs.get("prompt")
        seen["timeout"] = kwargs.get("timeout")
        return SimpleNamespace(ok=True, data={"text": "remote reply"}, detail="sent")

    monkeypatch.setattr(remotes, "operate", fake_operate)

    outcome = await ex._run_remote_member("hermes", "hi", brief="brief", config={}, timeout=7.0)
    assert outcome.text == "remote reply"
    # A chat-shaped remote carries no receipt: the field exists for a task
    # harness, and an always-populated one would be a receipt about nothing.
    assert outcome.external_task is None
    assert seen == {"remote_id": "hermes", "op": "send", "prompt": "brief\n\nhi", "timeout": 7.0}


async def test_run_remote_member_raises_when_not_ok(monkeypatch):
    from swarm.core import remotes

    monkeypatch.setattr(
        remotes,
        "operate",
        lambda *_a, **_k: SimpleNamespace(ok=False, data=None, detail="gateway down"),
    )

    with pytest.raises(RuntimeError, match="gateway down"):
        await ex._run_remote_member("hermes", "hi", config={})


async def test_run_blueprint_member_collects_stream(monkeypatch):
    import swarm.views.utils as views_utils

    captured = {}

    class _Blueprint:
        async def run(self, messages):
            captured["messages"] = messages
            yield {"messages": [{"role": "assistant", "content": "Hel"}]}
            yield {"messages": [{"role": "assistant", "content": "Hello world"}], "final": True}

    async def fake_get_instance(blueprint_id):
        captured["blueprint_id"] = blueprint_id
        return _Blueprint()

    monkeypatch.setattr(views_utils, "get_blueprint_instance", fake_get_instance)

    text = await ex._run_blueprint_member("jeeves", "ping", brief="sys", config={})

    assert text == "Hello world"
    assert captured["blueprint_id"] == "jeeves"
    assert captured["messages"] == [
        {"role": "developer", "content": "sys"},
        {"role": "user", "content": "ping"},
    ]


async def test_run_blueprint_member_raises_on_empty(monkeypatch):
    import swarm.views.utils as views_utils

    async def fake_get_instance(_blueprint_id):
        return None

    monkeypatch.setattr(views_utils, "get_blueprint_instance", fake_get_instance)

    with pytest.raises(RuntimeError, match="was not found"):
        await ex._run_blueprint_member("missing", "ping", config={})


async def test_load_config_merges_cli_agents_from_discovered_file(monkeypatch, tmp_path):
    """`load_active_config` drops cli_agents; a `cli:<name>` member needs them.

    ``config_loader.load_full_configuration`` merges only llm/mcpServers/remotes,
    so without this merge every roster CLI member is denied as "not configured"
    even when the operator has the CLI in swarm_config.json.
    """
    import swarm.core.remotes as remotes
    import swarm.core.requirements as requirements

    monkeypatch.setattr(
        requirements,
        "load_active_config",
        lambda: {"llm": {}, "mcpServers": {}, "remotes": {}},
    )
    monkeypatch.setattr(
        remotes,
        "load_raw_config",
        lambda *_a, **_k: (
            {
                "cli_agents": {"grok": {"cmd": ["grok"]}},
                "cli_fusion": {"default_cli": "grok"},
            },
            tmp_path / "swarm_config.json",
        ),
    )

    cfg = ex._load_config(None)

    assert cfg["cli_agents"]["grok"]["cmd"] == ["grok"]
    assert cfg["cli_fusion"]["default_cli"] == "grok"


async def test_explicit_config_is_used_without_disk_read(monkeypatch):
    def _boom(*_a, **_k):
        raise AssertionError("explicit config must not trigger a disk load")

    import swarm.core.remotes as remotes
    import swarm.core.requirements as requirements

    monkeypatch.setattr(requirements, "load_active_config", _boom)
    monkeypatch.setattr(remotes, "load_raw_config", _boom)

    assert ex._load_config({"cli_agents": {"grok": {}}}) == {"cli_agents": {"grok": {}}}


async def test_unconfigured_cli_member_denied_with_reason(monkeypatch):
    """An unconfigured `cli:<name>` member is denied honestly, not faked."""
    import swarm.blueprints.common.cli_fusion_support as support

    class _EmptyRegistry:
        def names(self):
            return []

        def get(self, name):
            raise KeyError(name)

    monkeypatch.setattr(support, "build_registry", lambda _config: _EmptyRegistry())
    roster = _roster([_member("grok", "cli", "cli:grok", name="Grok CLI")])
    _patch_roster(monkeypatch, roster)

    run = await ex.execute_roster("t1", "all", "go", config={})

    assert run.results[0].ok is False
    assert "not configured" in (run.results[0].error or "")
    assert "Grok CLI: [failed:" in run.combined


# =============================================================================
# #1789 — streamed deltas must survive the final chunk
# =============================================================================
#
# ``_run_blueprint_member`` is the only collector in the codebase that has to
# reconstruct a blueprint's answer from the chunk stream itself: the interactive
# chat appends each non-final piece to the DOM as it arrives and then renders the
# final message over it, so it never needs to keep them. This collector does, and
# it kept them in ``parts`` — but a ``final``-flagged chunk *overwrote* the answer
# with whatever that one chunk carried, so a producer whose final chunk is the
# tail of the same stream lost every delta before it. The team turn then rendered
# a single trailing token.


def _streaming_blueprint(monkeypatch, chunks):
    """Install a blueprint whose ``run`` yields ``chunks`` verbatim."""
    import swarm.views.utils as views_utils

    class _Blueprint:
        async def run(self, messages):
            for chunk in chunks:
                yield chunk

    async def fake_get_instance(_blueprint_id):
        return _Blueprint()

    monkeypatch.setattr(views_utils, "get_blueprint_instance", fake_get_instance)


async def test_run_blueprint_member_keeps_deltas_when_the_final_chunk_is_a_tail(
    monkeypatch,
):
    """#1789 — the reported truncation, verbatim.

    A chunk-at-a-time adapter streams the body and marks its *terminal frame*
    final, so the last token only ever arrives on the final chunk. Before the fix
    the answer was that one token: the streamed body was discarded.
    """
    _streaming_blueprint(
        monkeypatch,
        [
            {"messages": [{"role": "assistant", "content": "The deploy "}]},
            {"messages": [{"role": "assistant", "content": "finished in "}]},
            {"messages": [{"role": "assistant", "content": "42 seconds."}], "final": True},
        ],
    )

    text = await ex._run_blueprint_member("jeeves", "how long did the deploy take?")

    assert text == "The deploy finished in 42 seconds."


async def test_run_blueprint_member_does_not_double_a_repeated_terminal_delta(
    monkeypatch,
):
    """A terminal frame that re-sends a streamed token must not be appended twice.

    The other end of the disambiguation: the final chunk *reproduces* the tail
    of the stream, so it is the same text arriving twice, not twice the text.
    """
    _streaming_blueprint(
        monkeypatch,
        [
            {"messages": [{"role": "assistant", "content": "Rolling back now."}]},
            {"messages": [{"role": "assistant", "content": "Rolling back now."}], "final": True},
        ],
    )

    text = await ex._run_blueprint_member("cli_agent", "abort the deploy")

    assert text == "Rolling back now."


async def test_run_blueprint_member_keeps_deltas_when_the_final_chunk_is_punctuation(
    monkeypatch,
):
    """#1789 — the ``"."`` case from the report: a lone trailing token."""
    _streaming_blueprint(
        monkeypatch,
        [
            {"messages": [{"role": "assistant", "content": "All three checks are green"}]},
            {"messages": [{"role": "assistant", "content": "."}], "final": True},
        ],
    )

    text = await ex._run_blueprint_member("jeeves", "status?")

    assert text == "All three checks are green."


async def test_run_blueprint_member_does_not_double_a_final_that_repeats_the_stream(
    monkeypatch,
):
    """The in-tree shape must not regress into a doubled answer.

    ``blueprint_remote_harness`` streams each delta *and* finishes with the
    assembled text (the ``final`` flag is a short-circuit hint for the API, not a
    promise that the content is disjoint from the stream). The final chunk
    reproduces what came before, so it wins outright.
    """
    assembled = "Shipped the fix and the regression test."
    _streaming_blueprint(
        monkeypatch,
        [
            {"messages": [{"role": "assistant", "content": "Shipped the fix "}]},
            {"messages": [{"role": "assistant", "content": "and the regression test."}]},
            {"messages": [{"role": "assistant", "content": assembled}], "final": True},
        ],
    )

    text = await ex._run_blueprint_member("remote_harness", "what did you do?")

    assert text == assembled


async def test_run_blueprint_member_joins_deltas_when_no_final_chunk_arrives(
    monkeypatch,
):
    """``blueprint_cli_agent``'s streaming success path ends with no final chunk.

    The answer is then the whole delta stream, and nothing may be dropped.
    """
    _streaming_blueprint(
        monkeypatch,
        [
            {"messages": [{"role": "assistant", "content": "Ran the suite: "}]},
            {"messages": [{"role": "assistant", "content": "8 passed, 0 failed."}]},
        ],
    )

    text = await ex._run_blueprint_member("cli_agent", "run the suite")

    assert text == "Ran the suite: 8 passed, 0 failed."


async def test_run_blueprint_member_ignores_progress_and_notice_chunks(
    monkeypatch,
):
    """Side-channel chunks must not leak into the reconstructed answer.

    ``progress_chunk`` / ``session_notice_chunk`` are shaped so
    ``_extract_message_from_chunk`` returns ``None``; a collector that appended
    on a looser condition would paste CLI progress banners into a team turn.
    """
    _streaming_blueprint(
        monkeypatch,
        [
            {"type": "fusion_progress", "content": "_Coordinator reasoning…_"},
            {"type": "cli_session_notice", "content": "new session"},
            {"messages": [{"role": "assistant", "content": "Real answer."}], "final": True},
        ],
    )

    text = await ex._run_blueprint_member("hybrid_team", "hello")

    assert text == "Real answer."


async def test_run_blueprint_member_still_answers_when_a_final_chunk_is_empty(
    monkeypatch,
):
    """An empty final must neither resurrect a stream nor trip the empty guard."""
    _streaming_blueprint(
        monkeypatch,
        [
            {"messages": [{"role": "assistant", "content": "partial answer"}]},
            {"messages": [{"role": "assistant", "content": ""}], "final": True},
        ],
    )

    text = await ex._run_blueprint_member("jeeves", "ping")

    assert text == "partial answer"


def test_resolve_members_for_target_comma_separated():
    roster = {
        "members": [
            {"id": "m1", "source": "blueprint:jeeves"},
            {"id": "m2", "source": "blueprint:code_reviewer"},
            {"id": "m3", "source": "blueprint:skeptic"},
        ]
    }
    resolved = ex.resolve_members_for_target(roster, "m1,m3")
    assert [m["id"] for m in resolved] == ["m1", "m3"]
    spaced = ex.resolve_members_for_target(roster, " m3 , m1 , m3 ")
    assert [m["id"] for m in spaced] == ["m3", "m1"]
    assert ex.resolve_members_for_target(roster, "m1,") == [roster["members"][0]]
    # One unknown piece fails the whole list. A quiet subset would deliver
    # the message to someone the operator did not exclusively name.
    assert ex.resolve_members_for_target(roster, "m1,missing") == []
    assert ex.resolve_members_for_target(roster, ",,") == []


def test_team_turn_lock_member_keeps_subsets_on_the_team_lock():
    assert ex.team_turn_lock_member("m1") == "m1"
    assert ex.team_turn_lock_member("  m1  ") == "m1"
    # A trailing comma is still one member. The resolver already returns
    # that member; the lock must not treat the comma as a shared transcript.
    assert ex.team_turn_lock_member("m1,") == "m1"
    assert ex.team_turn_lock_member(" , m1 , ") == "m1"
    assert ex.team_turn_lock_member("m1,m3") == ""
    # Repeated ids are two pieces. The resolver collapses them later; the
    # lock stays on the shared transcript, matching the composer.
    assert ex.team_turn_lock_member("m1,m1") == ""
    assert ex.team_turn_lock_member("all") == ""
    assert ex.team_turn_lock_member("*") == ""
    assert ex.team_turn_lock_member("") == ""
    assert ex.team_turn_lock_member(None) == ""




@pytest.mark.parametrize("ordered", [True, False])
async def test_member_quota_stops_entire_roster_before_first_leg(monkeypatch, fake_runtimes, ordered):
    from swarm.core import usage_guardrails as guard

    _patch_roster(monkeypatch, _roster([
        _member("first", "cli", "cli:first"),
        _member("second", "remote", "remote:limited"),
    ]))
    rule = guard.ProviderQuotaLimit(provider_id="limited", unit="tokens", hard_stop=50, fanout_hard_stop=0)
    monkeypatch.setattr(guard, "get_quota_limits", lambda: ({"limited": rule}, None))
    run = await ex.execute_roster("t1", "all", "hello", config={}, sequential=ordered)
    assert fake_runtimes == []
    assert "limited" in run.quota_error
    assert not run.combined
    single = await ex.execute_roster("t1", "second", "hello", config={})
    assert single.any_ok and fake_runtimes == [("remote", "limited", None)]


@pytest.mark.parametrize("ordered", [False, True])
async def test_shared_roster_reserves_duplicate_provider_legs_atomically(
    monkeypatch, fake_runtimes, tmp_path, ordered,
):
    from swarm.core import usage_guardrails as guard

    monkeypatch.setenv("SWARM_USAGE_DB", str(tmp_path / "usage.sqlite"))
    _patch_roster(monkeypatch, _roster([
        _member("one", "cli", "cli:common"),
        _member("two", "cli", "cli:common"),
    ]))
    guard.set_quota_limits(provider_limits={
        "common": guard.ProviderQuotaLimit("common", hard_stop=100, fanout_hard_stop=10),
    })
    run = await ex.execute_roster("t1", "all", "abcd" * 6, config={}, sequential=ordered,
                                  usage_session="owned", usage_receipt="batch")
    assert "cap 10" in run.quota_error
    assert not fake_runtimes
    assert guard.get_default_ledger().session_totals("owned")["tokens"] == 0
    guard.clear_quota_limits()
    run = await ex.execute_roster("t1", "all", "abcd" * 6, config={}, sequential=ordered,
                                  usage_session="owned", usage_receipt="batch")
    assert run.any_ok and len(fake_runtimes) == 2
    assert guard.get_default_ledger().session_totals("owned")["tokens"] > 12
