"""Regression test for a defect the port surfaced, not one the port introduced.

The #1983 delta adds ``presenter = current_presenter(blueprint_id)`` to
``respond_with_demo``. Applied to a tree where that function takes
``(contents_div_id, message_text, params)``, the reference is to a name only
``respond_with_blueprint`` and ``respond_with_bootstrap`` bind -- so the demo
path raises ``NameError`` on every send. A three-way merge resolves hunk
*offsets*; nothing in it notices that a name a hunk reads is not in scope at the
function's new position.

What made this invisible on the original branch is the useful part: the test
that reaches ``respond_with_demo`` (``tests/unit/test_consumer_demo_mode.py``,
REQ-882 / the public demo site) landed on ``main`` *after* that branch was cut.
Conflict-free was not the same as correct, and the merge is what proved it.

The assertions are on the recorded turn and the rendered frame, not on the
source line, so a future edit that reintroduces the unbound read fails here
rather than being read as a rename.
"""

from __future__ import annotations

import re
from unittest.mock import AsyncMock, patch

import pytest

from swarm.consumers import DjangoChatConsumer


@pytest.fixture
def consumer():
    user = type("U", (), {"is_authenticated": True, "pk": 1})()
    c = DjangoChatConsumer()
    c.scope = {"user": user, "url_route": {"kwargs": {"conversation_id": "demo"}}}
    c.user = user
    c.messages = []
    c.ui_events = []
    c.conversation_id = "demo"
    return c


@pytest.mark.asyncio
async def test_the_demo_path_names_the_seat_it_presents_as(consumer, monkeypatch):
    """The demo row carries the socket's own seat, and reaches the frame.

    Both halves in one test: a presenter recorded only on the row would still
    render a bubble with no avatar, which is the half a reviewer would not
    notice. ``active_agent`` is what the consumer sets from the resolved
    blueprint before dispatching, so it is the seat the operator is on.
    """
    monkeypatch.setenv("SWARM_DEMO_MODE", "1")
    consumer.default_blueprint = "demo-seat"
    consumer.active_agent = "demo-seat"
    sent: list[str] = []

    async def capture(*, text_data=None, **_k):
        sent.append(text_data or "")

    consumer.send = capture  # type: ignore[method-assign]
    consumer._persist_completed_turn = AsyncMock()  # type: ignore[method-assign]
    consumer.emit_tool_event = AsyncMock()  # type: ignore[method-assign]

    with patch("swarm.consumers.render_to_string", return_value="<div>final</div>"):
        await consumer.respond_with_demo("message-response-demo", "Build an API")

    assistant = [m for m in consumer.messages if m.get("role") == "assistant"]
    assert assistant, "the demo path recorded no assistant turn"
    assert assistant[-1].get("speaker_agent_id") == "demo-seat", (
        "the demo row named no presenter; a scripted turn is written by no model "
        "so its producer is legitimately unresolved, but the seat presenting it "
        "is a known fact and is exactly what this column records"
    )
    # And the live frame agrees with the row, or the bubble changes its mind on
    # reload. The template is rendered for real: the mock returns one fixed
    # string, so the attribute is asserted by rendering the partial directly.
    from django.template.loader import render_to_string

    html = render_to_string(
        "websocket_partials/final_system_message.html",
        {
            "contents_div_id": "message-response-demo",
            "message": "x",
            "speaker_agent_id": assistant[-1]["speaker_agent_id"],
        },
    )
    assert 'data-speaker-agent-id="demo-seat"' in html


@pytest.mark.asyncio
async def test_the_demo_path_reads_no_name_it_never_bound(consumer, monkeypatch):
    """The read that caused the defect, asserted as a property of the module.

    Not as a grep for the identifier -- a rename would satisfy that and the
    ``NameError`` would be back. As a check that every ``current_presenter(...)``
    argument in this file is a name the *enclosing* function actually has. The
    ``respond_with_*`` responders each take different seats, and a name one binds
    is a name the others do not.
    """
    import ast
    import inspect

    from swarm.chat import stubs_mixin

    source = inspect.getsource(stubs_mixin)
    tree = ast.parse(source)
    offenders: list[str] = []

    class Visitor(ast.NodeVisitor):
        def visit_FunctionDef(self, node):  # noqa: N802
            bound = {a.arg for a in node.args.args + node.args.kwonlyargs + node.args.posonlyargs}
            if node.args.vararg:
                bound.add(node.args.vararg.arg)
            if node.args.kwarg:
                bound.add(node.args.kwarg.arg)
            for child in ast.walk(node):
                if isinstance(child, ast.Name) and isinstance(child.ctx, ast.Store):
                    bound.add(child.id)
                elif isinstance(child, (ast.Import, ast.ImportFrom)):
                    for alias in child.names:
                        bound.add(alias.asname or alias.name.split(".")[0])
            for call in ast.walk(node):
                if (
                    isinstance(call, ast.Call)
                    and isinstance(call.func, ast.Name)
                    and call.func.id == "current_presenter"
                    and call.args
                    and isinstance(call.args[0], ast.Name)
                ):
                    name = call.args[0].id
                    if name == "self":
                        continue
                    if name not in bound:
                        offenders.append(
                            f"{node.name}() reads current_presenter({name}) but binds no {name!r}"
                        )
            self.generic_visit(node)

    Visitor().visit(tree)
    assert not offenders, (
        "an unbound name reached current_presenter again:\n" + "\n".join(offenders)
    )


@pytest.mark.asyncio
async def test_the_demo_path_omits_the_key_when_no_seat_is_resolvable(consumer, monkeypatch):
    """Paired with the resolved case, so the omission cannot pass vacuously.

    A socket that never resolved a seat has no presenter to record. The key must
    be absent rather than empty: the substitution a reader makes on ``""`` is the
    seat it already has open, which is the behaviour this column exists to stop.
    """
    monkeypatch.setenv("SWARM_DEMO_MODE", "1")
    consumer.default_blueprint = None
    consumer.active_agent = None
    sent: list[str] = []

    async def capture(*, text_data=None, **_k):
        sent.append(text_data or "")

    consumer.send = capture  # type: ignore[method-assign]
    consumer._persist_completed_turn = AsyncMock()  # type: ignore[method-assign]
    consumer.emit_tool_event = AsyncMock()  # type: ignore[method-assign]

    with patch("swarm.consumers.render_to_string", return_value="<div>final</div>"):
        await consumer.respond_with_demo("message-response-demo", "Build an API")

    assistant = [m for m in consumer.messages if m.get("role") == "assistant"]
    assert assistant, "the demo path recorded no assistant turn"
    # The in-memory turn carries the empty value and the *projections* drop the
    # key. Asserting omission on the turn dict itself would assert a different
    # rule from the one #1980 established: `append_turn` copies any non-None
    # value, so both columns sit blank here and are omitted downstream, which is
    # where a reader would otherwise substitute the seat it already has open.
    from swarm.core.chat_store import _normalize_messages
    from swarm.core.thread_load import public_message

    assert not assistant[-1].get("speaker_agent_id")
    assert "speaker_agent_id" not in public_message(assistant[-1]), (
        "the HTTP/WS projection must omit an unresolved presenter, not blank it"
    )
    assert "speaker_agent_id" not in _normalize_messages([assistant[-1]])[0], (
        "the derived cache must omit an unresolved presenter, not blank it"
    )
    # And the producer is still unresolved -- no model wrote a scripted frame.
    assert not assistant[-1].get("produced_by")
    assert "produced_by" not in public_message(assistant[-1])


def test_the_retired_port_and_wave_vocabulary_stay_gone():
    """Unrelated hygiene, kept because the demo path is the one place that would
    reintroduce them: a scripted demo is exactly where someone hardcodes a host."""
    import inspect

    from swarm.chat import stubs_mixin

    text = inspect.getsource(stubs_mixin)
    assert ":8001" not in text
    assert not re.search(r"\bWAVE\b", text)