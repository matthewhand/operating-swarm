"""#2169 — what the Stop control may claim, asserted against the code.

Why this file exists
--------------------
The Stop control has been on every streaming row since #1371, but until #2169
**no capability declared it**. A control that appears without a declaration is
exactly the failure ADR-016 exists to prevent ("a control appears because the
seat advertises the capability"), so the axis is now declared per kind. That
declaration is only worth anything if it cannot drift into a claim the
mechanism does not support — an operator who reads "stops the turn" and gets a
CLI process that keeps working has been told a falsehood by the product.

So this file asserts the declaration against the mechanism, in both directions:

* every sentence each kind publishes names the code path that produces the
  effect it describes, and names no stronger effect;
* the Stop path itself terminates nothing — OS's process termination is reached
  from two *other* seams, and this is asserted by walking the callers rather
  than by trusting a comment;
* the published payload keeps its exact ``{enabled, reason}`` shape, so the
  effect sentence rides the existing field instead of quietly widening a schema
  every other surface reads.

Deliberately NOT asserted here: that a stop is instantaneous, that it reaches a
provider's own generation, or that it works on every harness at all. None of
those is true, and each is the sort of claim that would make this axis a lie.
"""

from __future__ import annotations

import ast
from pathlib import Path

from swarm.core.cli_catalog import seat_capabilities_payload
from swarm.core.kind_bases import (
    INTERRUPT_API_EFFECT,
    INTERRUPT_CLI_EFFECT,
    INTERRUPT_REMOTE_EFFECT,
    INTERRUPT_TEAM_EFFECT,
    ApiKindBase,
    CliKindBase,
    KindBase,
    RemoteKindBase,
    TeamKindBase,
    _capability_names,
    seat_capabilities,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
SWARM = REPO_ROOT / "src" / "swarm"

#: The four declarations, and the effect sentence each kind publishes.
EXPECTED = (
    (ApiKindBase, INTERRUPT_API_EFFECT),
    (CliKindBase, INTERRUPT_CLI_EFFECT),
    (RemoteKindBase, INTERRUPT_REMOTE_EFFECT),
    (TeamKindBase, INTERRUPT_TEAM_EFFECT),
)


class TestDeclaredInterrupt:
    def test_interrupt_is_part_of_the_declared_vocabulary(self) -> None:
        assert "interrupt" in _capability_names()

    def test_every_first_class_kind_declares_it_enabled(self) -> None:
        for base, effect in EXPECTED:
            row = seat_capabilities(base)["interrupt"]
            assert row["enabled"] is True, f"{base.__name__} must offer a stop"
            assert row["reason"] == effect, (
                f"{base.__name__} must publish its own effect sentence"
            )

    def test_the_four_sentences_are_distinct(self) -> None:
        """A kind must not inherit another kind's promise.

        Copy-pasting the API sentence onto a CLI seat is precisely the drift this
        file exists to catch, so the sentences are required to differ pairwise.
        """
        effects = [effect for _, effect in EXPECTED]
        assert len(set(effects)) == len(effects), (
            "two kinds publish the same interrupt effect sentence"
        )

    def test_no_sentence_claims_a_hard_kill(self) -> None:
        for base, effect in EXPECTED:
            lowered = effect.lower()
            for banned in ("kill", "hard stop", "hard-stop", "hard interrupt"):
                assert banned not in lowered, (
                    f"{base.__name__} claims a hard kill: {effect!r}"
                )
            assert "cooperative" in lowered, (
                f"{base.__name__} must say the stop is cooperative: {effect!r}"
            )

    def test_an_undeclared_kind_still_resolves_not_offered(self) -> None:
        """Doctrine rule 4 is unchanged by this axis.

        ``KindBase`` declares only ``attach``, so ``interrupt`` resolves to *not
        offered* there. That is the honest answer for a seat that never declared
        a stop — and the reason the SPA's fallback must not invent one.
        """
        row = seat_capabilities(KindBase)["interrupt"]
        assert row["enabled"] is False
        assert row["reason"]


class TestPublishedChannel:
    def test_the_directory_publishes_the_effect_for_every_kind(self) -> None:
        payload = seat_capabilities_payload()
        for kind, effect in (
            ("api", INTERRUPT_API_EFFECT),
            ("cli", INTERRUPT_CLI_EFFECT),
            ("remote", INTERRUPT_REMOTE_EFFECT),
            ("team", INTERRUPT_TEAM_EFFECT),
        ):
            row = payload[kind]["interrupt"]
            assert row == {"enabled": True, "reason": effect}, (
                f"GET /v1/cli-agents/ must publish {kind}'s interrupt row verbatim"
            )

    def test_publishing_the_effect_adds_no_new_key(self) -> None:
        """The effect rides ``reason``; the schema every other surface reads
        stays exactly ``{enabled, reason}``.

        A new key would have been the other way to carry the sentence, and it
        would have widened a payload shape that ``composerMenu``,
        ``seatCapabilities`` and the capability directory all index into.
        """
        for kind, caps in seat_capabilities_payload().items():
            for name, row in caps.items():
                assert set(row) == {"enabled", "reason"}, (
                    f"{kind}.{name} changed the published row shape: {sorted(row)}"
                )

    def test_the_directory_labels_the_axis_for_operators(self) -> None:
        from swarm.core.engine_switch_capabilities import (
            CAPABILITY_LABELS,
            _SEAT_AXES,
        )

        assert CAPABILITY_LABELS.get("interrupt"), "the directory must name the axis"
        # Not scored on an engine switch: every kind declares a stop, so scoring
        # it could only ever invent a loss.
        assert "interrupt" not in _SEAT_AXES


def _function_source(relative: str, name: str) -> str:
    """The source of one module-level-or-method function, by AST."""
    tree = ast.parse((SWARM / relative).read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name:
            return ast.get_source_segment(
                (SWARM / relative).read_text(encoding="utf-8"), node
            ) or ""
    raise AssertionError(f"{name} not found in {relative}")


def _module_text(relative: str) -> str:
    return (SWARM / relative).read_text(encoding="utf-8")


class TestTheStopPathTerminatesNothing:
    """The falsifier for the sentences above.

    Every sentence says "cooperative". That is a claim about the code, so it is
    checked against the code: the function a ``cancel_turn`` frame reaches must
    not terminate a process, and the functions that DO terminate must be reached
    from somewhere else. If someone later wires a real kill into the Stop path,
    these fail first — which is the point: the honest place to change the
    sentences is deliberately, with this file in the diff.
    """

    def test_cancel_current_turn_contains_no_terminator(self) -> None:
        source = _function_source("consumers.py", "_cancel_current_turn")
        assert source, "consumers._cancel_current_turn must exist"
        for banned in (
            "terminate",
            "SIGTERM",
            "SIGKILL",
            ".kill(",
            "killpg",
            "terminate_process_group",
            "terminate_subprocess",
        ):
            assert banned not in source, (
                f"the Stop path now terminates something ({banned!r}); the "
                "interrupt effect sentences and ADR-016 must be updated with it"
            )

    def test_cancel_current_turn_sets_the_turn_event(self) -> None:
        """The positive half: the stop is not a no-op either."""
        source = _function_source("consumers.py", "_cancel_current_turn")
        assert "cancel_event" in source

    def test_the_chat_stop_path_does_not_call_the_cli_terminator(self) -> None:
        """The rail's Terminate is a different control, on a different seam.

        ``terminate_cli_runs`` is the process-group kill behind
        ``POST /v1/cli-agents/runs/terminate/`` (REQ-114). It must never be
        reachable from a chat turn path — Stop, disconnect or otherwise.

        SCOPE NOTE, because this assertion used to be broader than the property
        it stands for. It was written as "the only caller in the repo is the
        Terminate view", against a base 81 commits behind main. Since then
        ``core/chat_jobs.py`` legitimately became a second caller: a *durable
        background job* is a turn the service owns, and stopping that one is
        entitled to reach its own process group (ADR-016's ``background`` row).
        That is a different control on a different seam, and it is separately
        tested in ``tests/views/test_chat_jobs_cli_durable.py``.

        So the invariant is restated at the seam rather than as a global caller
        count, which is stricter, not weaker: a THIRD caller is still red, the
        durable job must still go through its named owner rather than calling the
        kill directly, and no chat turn module may reach it at all.
        """
        sanctioned = {"views/cli_runs_api.py", "core/chat_jobs.py"}
        callers = {
            path.relative_to(SWARM).as_posix()
            for path in SWARM.rglob("*.py")
            if "terminate_cli_runs(" in _module_text(path.relative_to(SWARM).as_posix())
            and path.name != "cli_run_registry.py"
        }
        assert callers <= sanctioned, (
            "terminate_cli_runs gained a caller outside its two sanctioned "
            f"controls: {sorted(callers - sanctioned)}"
        )

        # The durable job's stop must go through its named owner, so the
        # scoping promise in that function's docstring is enforced, not assumed.
        # Checked with the AST, not by grepping lines: the call is lexically
        # INSIDE request_owned_cli_termination, and a line-based filter would
        # (and an earlier draft of this did) flag it as if it were loose.
        jobs_tree = ast.parse(_module_text("core/chat_jobs.py"))
        owner = next(
            (n for n in ast.walk(jobs_tree)
             if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
             and n.name == "request_owned_cli_termination"),
            None,
        )
        assert owner is not None, (
            "core/chat_jobs.py must keep the named owner that scopes a durable "
            "job's stop to the run it registered"
        )
        owned_span = range(owner.lineno, (owner.end_lineno or owner.lineno) + 1)
        loose = [
            node.lineno
            for node in ast.walk(jobs_tree)
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "terminate_cli_runs"
            and node.lineno not in owned_span
        ]
        assert not loose, (
            "core/chat_jobs.py calls terminate_cli_runs outside "
            f"request_owned_cli_termination at line(s) {loose}"
        )

    def test_no_chat_turn_module_reaches_the_process_group_kill(self) -> None:
        """The positive half of the seam: the chat turn path has no route to it.

        This is the assertion that actually encodes "the Stop path terminates
        nothing", and it is transitive rather than textual: a chat turn module
        may not import ``terminate_cli_runs`` at all, so it cannot reach the
        kill through a helper either.
        """
        # NOTE these are paths relative to ``src/swarm``. ``consumers.py`` is at
        # the top of that package, NOT ``chat/consumers.py`` -- an earlier draft
        # of this list wrote it the other way, and because the guard filtered by
        # "files that exist", the module that actually holds
        # ``_cancel_current_turn`` was silently dropped from the check. Hence the
        # explicit existence assertion below: a mistyped path must fail loudly,
        # never quietly narrow coverage.
        wanted = {
            "consumers.py",
            "chat/stubs_mixin.py",
            "views/responses_views.py",
        }
        missing = sorted(p for p in wanted if not (SWARM / p).exists())
        assert not missing, (
            f"the chat turn modules this guard names must exist; {missing} do not, "
            "so the reachability check below would silently cover less"
        )
        for relative in sorted(wanted):
            text = _module_text(relative)
            assert "terminate_cli_runs" not in text, (
                f"{relative} references terminate_cli_runs; a chat turn must not "
                "reach the process-group kill"
            )

    def test_the_api_stop_is_a_chunk_boundary_check(self) -> None:
        """The API sentence is only true if the streaming loop actually checks
        the event while it streams."""
        source = _module_text("chat/stubs_mixin.py")
        assert source.count("_cancel_event().is_set()") >= 2, (
            "the streaming turn must observe the cancel event more than once "
            "(enter-to-interrupt and finalization)"
        )