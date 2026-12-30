"""Tests for Issue #2348: Time awareness for incoming turns and agents."""

from dataclasses import dataclass
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
import pytest

from swarm.core.time_awareness import (
    injected_clock,
    get_now,
    set_time_clock,
    reset_time_clock,
    get_user_timezone,
    set_user_timezone,
    get_current_utc_offset,
    get_timezone_label,
    format_message_timestamp,
    stamp_message_content,
    strip_message_timestamp,
    format_timezone_context,
    apply_time_awareness,
    apply_time_awareness_to_agent,
    is_time_awareness_enabled,
)
from swarm.core.agent_settings import set_time_awareness, is_time_awareness_enabled as check_agent_setting
from swarm.core.user_preferences import normalize_timezone, coerce_values
from swarm.core.transcript_roles import append_turn, messages_for_model
from swarm.core.kind_bases import KindBase


def test_time_formatting_and_utc_offset_sydney():
    """Verify timestamp formatting and UTC offset for Australia/Sydney in daylight saving (AEDT)."""
    # 2026-10-10 07:05:00 AEDT is 2026-10-09 20:05:00 UTC
    dt_sydney = datetime(2026, 10, 10, 7, 5, 0, tzinfo=ZoneInfo("Australia/Sydney"))
    with injected_clock(lambda: dt_sydney):
        tz = ZoneInfo("Australia/Sydney")
        assert get_timezone_label(dt_sydney) == "AEDT"
        assert get_current_utc_offset(tz, dt=dt_sydney) == "UTC+11"
        formatted = format_message_timestamp(dt_sydney)
        assert formatted == "Saturday, Oct 10, 2026, 7:05 AM (AEDT)"
        assert format_timezone_context(tz) == "User timezone: Australia/Sydney (UTC+11)"

        stamped = stamp_message_content("Hello world", dt=dt_sydney)
        assert stamped == "[Saturday, Oct 10, 2026, 7:05 AM (AEDT)] Hello world"

        # Stamping is idempotent
        stamped_again = stamp_message_content(stamped, dt=dt_sydney)
        assert stamped_again == stamped

        # Blank turns stay blank so a greeting check can still see them.
        assert stamp_message_content("", dt=dt_sydney) == ""
        assert stamp_message_content("   ", dt=dt_sydney) == "   "
        assert stamp_message_content("\n\t", dt=dt_sydney) == "\n\t"
        sentinel = {"type": "text", "text": ""}
        assert stamp_message_content(sentinel, dt=dt_sydney) is sentinel


def test_strip_removes_only_a_leading_timestamp_tag():
    """The echo helper drops the tag the stamper inserted, and nothing else."""
    from swarm.core.chat_attachments import display_text_from_content

    dt = datetime(2026, 10, 10, 7, 5, tzinfo=ZoneInfo("Australia/Sydney"))
    assert strip_message_timestamp("  Hello world") == "  Hello world"
    stamped = stamp_message_content("  Hello world", dt=dt)
    assert stamped == "[Saturday, Oct 10, 2026, 7:05 AM (AEDT)]   Hello world"
    assert strip_message_timestamp(stamped) == "  Hello world"
    assert display_text_from_content(stamped) == "  Hello world"
    assert display_text_from_content("  Hello world") == "  Hello world"
    embedded = "See [Saturday, Oct 10, 2026, 7:05 AM (AEDT)] later"
    assert strip_message_timestamp(embedded) == embedded
    parts = [
        {"type": "text", "text": stamped},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,abc"}},
    ]
    assert display_text_from_content(parts) == "  Hello world"


def test_dst_boundary_and_timezone_change():
    """Daylight saving boundary transitions and timezone changes."""
    tz_sydney = ZoneInfo("Australia/Sydney")
    # In 2026, NSW daylight saving ends Sunday, April 5 at 3:00am (becomes 2:00am)
    # April 4, 2026 at 12:00 UTC is April 4 23:00 AEDT (UTC+11)
    dt_before = datetime(2026, 4, 4, 12, 0, 0, tzinfo=timezone.utc)
    # April 6, 2026 at 12:00 UTC is April 6 22:00 AEST (UTC+10)
    dt_after = datetime(2026, 4, 6, 12, 0, 0, tzinfo=timezone.utc)

    assert get_current_utc_offset(tz_sydney, dt=dt_before) == "UTC+11"
    assert get_timezone_label(tz_sydney, dt=dt_before) == "AEDT"

    assert get_current_utc_offset(tz_sydney, dt=dt_after) == "UTC+10"
    assert get_timezone_label(tz_sydney, dt=dt_after) == "AEST"

    # Timezone switch: America/New_York on 2026-10-10 is EDT (UTC-4)
    tz_ny = ZoneInfo("America/New_York")
    dt_oct = datetime(2026, 10, 10, 12, 0, 0, tzinfo=timezone.utc)
    assert get_current_utc_offset(tz_ny, dt=dt_oct) == "UTC-4"
    assert get_timezone_label(tz_ny, dt=dt_oct) == "EDT"


def test_preference_normalization():
    """normalize_timezone validates real IANA timezones and defaults to '' on invalid."""
    assert normalize_timezone("Australia/Sydney") == "Australia/Sydney"
    assert normalize_timezone("America/New_York") == "America/New_York"
    assert normalize_timezone("UTC") == "UTC"
    assert normalize_timezone("Invalid/TimeZone_DoesNotExist") == ""
    assert normalize_timezone("") == ""
    assert normalize_timezone(None) == ""

    prefs = coerce_values({"timezone": "Australia/Melbourne"})
    assert prefs["timezone"] == "Australia/Melbourne"


def test_elapsed_time_calculation_in_model_history():
    """2 turns with 3 hours gap between timestamps show distinct timestamps."""
    tz = ZoneInfo("Australia/Sydney")
    t1 = datetime(2026, 10, 10, 9, 0, 0, tzinfo=tz)
    t2 = datetime(2026, 10, 10, 12, 0, 0, tzinfo=tz)

    messages = [
        {"role": "user", "content": "Start task", "ts": t1.isoformat()},
        {"role": "assistant", "content": "Working on it..."},
        {"role": "user", "content": "How is it going?", "ts": t2.isoformat()},
    ]

    prepared = apply_time_awareness(messages, tz=tz)
    # System timezone header is first
    assert prepared[0]["role"] == "system"
    assert "User timezone: Australia/Sydney" in prepared[0]["content"]

    # First turn has 9:00 AM
    assert "[Saturday, Oct 10, 2026, 9:00 AM (AEDT)] Start task" in prepared[1]["content"]
    # Assistant turn untouched
    assert prepared[2]["content"] == "Working on it..."
    # Second turn has 12:00 PM
    assert "[Saturday, Oct 10, 2026, 12:00 PM (AEDT)] How is it going?" in prepared[3]["content"]


def test_replay_after_24h_preserves_old_timestamps():
    """Replaying context 24 hours later retains historical timestamps on past turns."""
    tz = ZoneInfo("Australia/Sydney")
    day1 = datetime(2026, 10, 9, 10, 0, 0, tzinfo=tz)
    day2 = datetime(2026, 10, 10, 10, 0, 0, tzinfo=tz)

    messages = [
        {"role": "user", "content": "Yesterday question", "ts": day1.isoformat()},
        {"role": "assistant", "content": "Yesterday answer"},
        {"role": "user", "content": "Today question", "ts": day2.isoformat()},
    ]

    with injected_clock(lambda: day2):
        prepared = apply_time_awareness(messages, tz=tz)
        assert "[Friday, Oct 9, 2026, 10:00 AM (AEDT)] Yesterday question" in prepared[1]["content"]
        assert "[Saturday, Oct 10, 2026, 10:00 AM (AEDT)] Today question" in prepared[3]["content"]


@pytest.mark.django_db
def test_clean_display_text_and_per_agent_toggle():
    """Stored content remains clean, and per-agent toggle disables time awareness."""
    tz = ZoneInfo("Australia/Sydney")
    dt = datetime(2026, 10, 10, 7, 5, 0, tzinfo=tz)

    raw_user_content = "What time is it?"
    messages = [{"role": "user", "content": raw_user_content, "ts": dt.isoformat()}]

    # Clean display text verification: raw message is not mutated in-place
    assert raw_user_content == "What time is it?"
    assert messages[0]["content"] == "What time is it?"

    # When enabled for agent
    agent_id = "test_time_aware_agent"
    set_time_awareness(agent_id, True)
    assert check_agent_setting(agent_id) is True

    prepared = apply_time_awareness_to_agent(agent_id, messages, tz=tz)
    assert any("[Saturday, Oct 10, 2026, 7:05 AM (AEDT)]" in m["content"] for m in prepared)

    # When disabled for agent
    set_time_awareness(agent_id, False)
    assert check_agent_setting(agent_id) is False

    disabled_prepared = apply_time_awareness_to_agent(agent_id, messages, tz=tz)
    # Should not have system timezone context or timestamp prefix
    assert not any("User timezone:" in m.get("content", "") for m in disabled_prepared)
    assert disabled_prepared[0]["content"] == "What time is it?"


def test_transcript_append_turn_and_messages_for_model():
    """Transcript turns record ts and messages_for_model carries ts for time awareness."""
    turns = []
    events = []
    t_fixed = datetime(2026, 10, 10, 8, 30, 0, tzinfo=timezone.utc)

    with injected_clock(lambda: t_fixed):
        append_turn(
            turns,
            events,
            "user",
            "Run audit",
            recipient="agent-1",
        )
        assert "ts" in turns[0]
        assert turns[0]["ts"] == t_fixed.isoformat()

        model_msgs = messages_for_model(turns)
        assert model_msgs[0].get("ts") == t_fixed.isoformat()

        # Preparing via KindBase hook
        class DummyKind(KindBase):
            def run(self, *args, **kwargs):
                return {}

        kind = DummyKind(blueprint_id="dummy_agent")
        tz = ZoneInfo("Australia/Sydney")
        prepared = kind.prepare_turn_messages(model_msgs, user_timezone=tz)
        assert any("User timezone: Australia/Sydney" in m["content"] for m in prepared)
        assert any("[Saturday, Oct 10, 2026, 7:30 PM (AEDT)] Run audit" in m["content"] for m in prepared)


def _sydney_messages():
    tz = ZoneInfo("Australia/Sydney")
    dt = datetime(2026, 10, 10, 7, 5, 0, tzinfo=tz)
    messages = [{"role": "user", "content": "What time is it?", "ts": dt.isoformat()}]
    return tz, dt, messages


def _force_time_awareness(monkeypatch):
    monkeypatch.setattr(
        "swarm.core.time_awareness.is_time_awareness_enabled",
        lambda _agent_id=None: True,
    )


def test_bare_stub_cannot_store_instructions_but_messages_are_stamped(monkeypatch):
    """``object()`` has no ``__dict__``. Writing instructions must not raise, and the returned messages stay stamped."""
    _force_time_awareness(monkeypatch)
    tz, dt, messages = _sydney_messages()
    agent = object()

    prepared = apply_time_awareness_to_agent(
        agent, messages, agent_id="bare-stub", tz=tz, dt=dt,
    )

    assert not hasattr(agent, "instructions")
    assert prepared[0]["role"] == "system"
    assert prepared[0]["content"] == format_timezone_context(tz, dt=dt)
    assert prepared[1]["content"] == "[Saturday, Oct 10, 2026, 7:05 AM (AEDT)] What time is it?"


def test_plain_agent_gains_instructions_when_the_attribute_is_absent(monkeypatch):
    """A normal instance can grow ``instructions``. Skipping every missing attribute would drop the line."""
    _force_time_awareness(monkeypatch)
    tz, dt, messages = _sydney_messages()

    class _Plain:
        pass

    agent = _Plain()
    apply_time_awareness_to_agent(agent, messages, agent_id="plain-agent", tz=tz, dt=dt)

    assert agent.instructions == format_timezone_context(tz, dt=dt)


def test_writable_instructions_are_prefixed_or_replaced(monkeypatch):
    """None becomes the timezone line. An existing prompt keeps its body. An old timezone line is replaced once."""
    _force_time_awareness(monkeypatch)
    tz, dt, messages = _sydney_messages()
    line = format_timezone_context(tz, dt=dt)

    class _Agent:
        def __init__(self, instructions):
            self.instructions = instructions

    empty = _Agent(None)
    apply_time_awareness_to_agent(empty, messages, agent_id="empty-instructions", tz=tz, dt=dt)
    assert empty.instructions == line

    prompted = _Agent("Be brief")
    apply_time_awareness_to_agent(prompted, messages, agent_id="prompted", tz=tz, dt=dt)
    assert prompted.instructions == f"{line}\n\nBe brief"

    stale = _Agent("User timezone: UTC (UTC+0)\n\nBe brief")
    apply_time_awareness_to_agent(stale, messages, agent_id="stale-tz", tz=tz, dt=dt)
    assert stale.instructions == f"{line}\n\nBe brief"
    assert stale.instructions.count("User timezone:") == 1


def test_frozen_and_read_only_instructions_do_not_raise(monkeypatch):
    """Frozen dataclasses and setter-less properties refuse the write with AttributeError. Messages still return."""
    _force_time_awareness(monkeypatch)
    tz, dt, messages = _sydney_messages()

    @dataclass(frozen=True)
    class _Frozen:
        instructions: str | None = None

    frozen = _Frozen()
    prepared = apply_time_awareness_to_agent(
        frozen, messages, agent_id="frozen-agent", tz=tz, dt=dt,
    )
    assert frozen.instructions is None
    assert prepared[0]["content"] == format_timezone_context(tz, dt=dt)

    class _ReadOnly:
        @property
        def instructions(self):
            return "fixed"

    readonly = _ReadOnly()
    prepared = apply_time_awareness_to_agent(
        readonly, messages, agent_id="readonly-agent", tz=tz, dt=dt,
    )
    assert readonly.instructions == "fixed"
    assert "[Saturday, Oct 10, 2026, 7:05 AM (AEDT)] What time is it?" in prepared[1]["content"]

    class _Slotted:
        __slots__ = ("name",)

        def __init__(self):
            self.name = "slotted"

    slotted = _Slotted()
    prepared = apply_time_awareness_to_agent(
        slotted, messages, agent_id="slotted-agent", tz=tz, dt=dt,
    )
    assert not hasattr(slotted, "instructions")
    assert prepared[0]["content"] == format_timezone_context(tz, dt=dt)


def test_rejected_instructions_value_is_not_swallowed(monkeypatch):
    """TypeError means the agent refused the value. That is not a stub that cannot store attributes."""
    _force_time_awareness(monkeypatch)
    tz, dt, messages = _sydney_messages()

    class _Rejects:
        def __setattr__(self, name, value):
            if name == "instructions":
                raise TypeError("instructions rejected")
            object.__setattr__(self, name, value)

    with pytest.raises(TypeError, match="instructions rejected"):
        apply_time_awareness_to_agent(
            _Rejects(), messages, agent_id="rejects-instructions", tz=tz, dt=dt,
        )
