from __future__ import annotations

import pytest
from rest_framework.exceptions import APIException

from swarm.views.responses_views import ResponsesView


@pytest.mark.asyncio
async def test_failed_blueprint_response_never_replays_an_ambiguous_submission():
    """A provider may have acted before transport failure; do not submit again."""

    class ProviderMayHaveActed:
        calls = 0

        async def run(self, _messages, *, stream=False, user_id=None):
            assert stream is False and user_id is None
            self.calls += 1
            raise ConnectionError("connection lost after provider accepted the prompt")
            yield {}  # This must remain an async generator.

    provider = ProviderMayHaveActed()
    with pytest.raises(APIException):
        await ResponsesView()._handle_non_streaming(
            provider,
            [{"role": "user", "content": "a single authorised operation"}],
            "at-most-once-regression",
            "fixture",
            store=False,
        )
    assert provider.calls == 1, "Ambiguous blueprint sends must not be replayed"
