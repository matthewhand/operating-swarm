"""Paperclip task reads preserve every execution state in a stored receipt."""

from __future__ import annotations

import ast
import pathlib

import pytest

from swarm.core.external_task import EXTERNAL_TASK_STATES, external_task_status

BRIDGE = pathlib.Path(__file__).resolve().parents[3] / "src/swarm/core/remote_impls/paperclip.py"


def _bridge_task_states() -> set[str]:
    """Every state literal the bridge's task read can actually assign.

    Read out of the module's AST rather than grepped, so a bare ``state =`` in a
    comment or a docstring cannot join the vocabulary, and a state the bridge can
    no longer emit cannot keep it alive.
    """
    tree = ast.parse(BRIDGE.read_text(encoding="utf-8"))
    read_task = next(item for item in tree.body
                     if isinstance(item, ast.FunctionDef) and item.name == "_paperclip_task")
    found: set[str] = set()
    for node in ast.walk(read_task):
        if not isinstance(node, ast.Assign):
            continue
        if not any(isinstance(target, ast.Name) and target.id == "state" for target in node.targets):
            continue
        values = [node.value]
        while values:
            value = values.pop()
            if isinstance(value, ast.IfExp):
                values.extend((value.body, value.orelse))
            elif isinstance(value, ast.Constant) and isinstance(value.value, str):
                found.add(value.value)
            else:
                pytest.fail("A bridge execution state could not be read by the vocabulary probe.")
    return found


def test_the_bridge_emits_eight_execution_states_and_the_probe_reads_them_all() -> None:
    emitted = _bridge_task_states()
    assert emitted == {
        "submitted",
        "running",
        "cancelled",
        "failed",
        "result",
        "terminal_no_result",
        "unknown",
        "cancel_requested",
    }, (
        "The bridge's task-read state set changed. This probe pins it on purpose: "
        "a new state must be added to EXTERNAL_TASK_STATES in the same change, or "
        "it will project to 'submitted' and read back as never-executed."
    )


@pytest.mark.parametrize(
    ("emitted", "expected"),
    [
        ("submitted", "submitted"),
        ("running", "running"),
        ("cancelled", "cancelled"),
        ("failed", "failed"),
        ("result", "terminal"),
        ("terminal_no_result", "terminal"),
        ("unknown", "unknown"),
        ("cancel_requested", "cancel_requested"),
    ],
)
def test_no_state_the_bridge_emits_is_downgraded_to_submitted(emitted: str, expected: str) -> None:
    assert external_task_status(emitted) == expected


def test_a_finished_task_does_not_read_back_as_never_executed() -> None:
    """The measured failure, as a single readable case.

    A worker recorded a result, so the read reports ``result``. The receipt must
    say the task reached a terminal state; ``submitted`` claims the opposite.
    """
    assert external_task_status("result") == "terminal"
    assert external_task_status("result") != "submitted"


def test_upstream_cancellation_spelling_still_collapses_to_one_os_word() -> None:
    assert external_task_status("canceled") == "cancelled"
    assert external_task_status("cancelled") == "cancelled"


def test_an_unknown_word_still_fails_closed_to_submitted() -> None:
    """The deliberate default must survive: only *known* words are widened."""
    assert external_task_status("some_other_harness_state") == "submitted"
    assert external_task_status("") == "submitted"


def test_the_declared_vocabulary_is_exactly_what_the_projection_can_return() -> None:
    """``EXTERNAL_TASK_STATES`` is the frontend's mirrored list; drift is a bug.

    The TS mirror uses the same canonical words. If this set and the
    normalizer's behaviour ever disagree, the browser silently falls back to
    ``submitted`` for a state the server resolved correctly.
    """
    resolved = {
        external_task_status(state)
        for state in _bridge_task_states()
    }
    assert resolved <= EXTERNAL_TASK_STATES, (
        f"{sorted(resolved - EXTERNAL_TASK_STATES)} resolves outside the declared "
        "vocabulary, so the browser would re-collapse it to 'submitted'."
    )
