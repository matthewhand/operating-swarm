import json
import sys

import pytest

from swarm.core.cli_adapter import CliAdapter, CliAgentConfig
from swarm.core.provider_handoff_previous import _known_blocker, _unsafe_startup
from swarm.models import ChatConversation


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("native_error", "reason"),
    [
        ({"type": "provider.auth", "status": 401}, "OpenCode authorization failed."),
        ({"status": 429, "response": {"body": '{"error":{"code":"insufficient_quota"}}'}},
         "OpenCode provider quota is exhausted."),
        ({"status": 429}, "OpenCode refused the configured provider turn."),
    ],
)
async def test_open_code_classifies_structured_hard_failures_even_on_nonzero_exit(tmp_path, native_error, reason):
    output = json.dumps({"type": "error", "error": native_error})
    adapter = CliAdapter(CliAgentConfig(
        name="opencode",
        cmd=[sys.executable, "-c", f"print({output!r}); raise SystemExit(1)"],
        prompt_mode="stdin",
        parse="jsonl:opencode.final",
    ))
    result = await adapter.run("Disposable test", workdir=str(tmp_path))
    assert not result.ok
    assert result.parse_error == reason


@pytest.mark.django_db
def test_known_blocker_is_shared_across_owned_conversations_and_scoped_to_account(django_user_model):
    first = django_user_model.objects.create_user(username="first-handoff-owner")
    other = django_user_model.objects.create_user(username="second-handoff-owner")
    message = "OpenCode authorization failed."
    ChatConversation.objects.create(
        pk="previous-blocked", student=first, context_meta={"handoff_previous_gates": {"binding-a": message}},
    )
    next_chat = ChatConversation.objects.create(pk="another-conversation", student=first)
    assert _known_blocker(next_chat.student_id, "binding-a") == message
    assert _known_blocker(next_chat.student_id, "binding-b") is None
    assert _known_blocker(other.pk, "binding-a") is None


def test_configured_extensions_require_a_safe_route():
    assert _unsafe_startup({"plugin": ["configured-plugin"]})
    assert _unsafe_startup({"mcp": {"configured-server": {"type": "local"}}})
    assert not _unsafe_startup({"mcp": {"disabled-server": {"enabled": False}}})
