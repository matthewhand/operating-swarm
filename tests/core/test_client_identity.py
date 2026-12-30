"""Two profiles on one gateway must not share a provider client.

The client cache is keyed per blueprint instance and reused for the life of the
process. The key has to separate two things: everything that changes how the
client behaves, and nothing that would leak a credential into a dict that
outlives the turn. The key it needs to carry the credential, because the normal
deployment shape is one gateway fronting several models, each profile holding
its own key. Keyed on provider + base URL alone, those profiles collided: the
second profile's turn went out under the first profile's ``api_key``. Nothing
raised. It either billed the wrong account or 401'd against the right one.
"""

import pytest

from swarm.core.client_identity import client_identity
from swarm.core.blueprint_base import BlueprintBase


class ConcreteBlueprint(BlueprintBase):
    async def run(self, messages, **kwargs):
        yield {"messages": [{"role": "assistant", "content": "ok"}]}

    @property
    def metadata(self):
        return {"title": "Test Blueprint", "description": "A test blueprint"}


class RecordingAsyncOpenAI:
    """Stand-in for ``AsyncOpenAI`` that records what it was built with."""

    built: list[dict] = []

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        RecordingAsyncOpenAI.built.append(kwargs)


def _config():
    return {
        "llm": {
            "cheap": {
                "provider": "openai",
                "model": "gpt-4o-mini",
                "api_key": "sk-cheap-profile-key",
                "base_url": "https://gateway.internal/v1",
            },
            "premium": {
                "provider": "openai",
                "model": "gpt-4o",
                "api_key": "sk-premium-profile-key",
                "base_url": "https://gateway.internal/v1",
            },
        },
        "settings": {"default_llm_profile": "cheap"},
        "blueprints": {},
    }


@pytest.fixture
def recording_client(monkeypatch):
    RecordingAsyncOpenAI.built = []
    monkeypatch.setattr("openai.AsyncOpenAI", RecordingAsyncOpenAI)
    return RecordingAsyncOpenAI


def _client_for(blueprint, profile):
    """The client object *profile* actually gets, via its public model accessor."""
    model = blueprint._get_model_instance(profile)
    # ``agents`` model wrappers keep the injected client private; the observable
    # proof that a profile got the right one is that object's identity and the
    # kwargs it was constructed with.
    return model, getattr(model, "_client", None)


class TestClientIdentity:
    """The fingerprint the cache key is built from."""

    def test_distinguishes_credentials_on_a_shared_gateway(self):
        cheap = client_identity("openai", "https://gw/v1", "chat", "sk-cheap")
        premium = client_identity("openai", "https://gw/v1", "chat", "sk-premium")
        assert cheap != premium

    def test_stable_across_calls_so_the_cache_still_hits(self):
        args = ("openai", "https://gw/v1", "chat", "sk-cheap")
        assert client_identity(*args) == client_identity(*args)

    def test_never_reveals_the_credential(self):
        key = client_identity("openai", "https://gw/v1", "chat", "sk-super-secret-value")
        assert "sk-super-secret-value" not in key
        assert "gw" not in key

    def test_distinguishes_absent_key_from_empty_key(self):
        """Two different misconfigurations, two different clients.

        A profile with no key configured and a profile with an empty key must
        not collapse to one cache entry, or the second borrows the first's
        credential.
        """
        absent = client_identity("openai", "https://gw/v1", "chat", None)
        empty = client_identity("openai", "https://gw/v1", "chat", "")
        assert absent != empty

    def test_separator_cannot_be_forged_into_a_collision(self):
        """A value carrying the separator cannot be shifted between fields."""
        shifted = client_identity("openai", "https://gw/v1", "chat", "a\x1fb")
        plain = client_identity("openai", "https://gw/v1", "chat", "b")
        assert shifted != plain
        assert shifted.count("\x1f") == 4


class TestSharedGatewayClientIsolation:
    """The observable property: one gateway, two keys, two clients."""

    def test_second_profile_does_not_inherit_first_profile_credential(
        self, recording_client
    ):
        blueprint = ConcreteBlueprint("test_blueprint", config=_config())

        cheap_model, cheap_client = _client_for(blueprint, "cheap")
        premium_model, premium_client = _client_for(blueprint, "premium")

        assert cheap_client is not None, "no client was built for the cheap profile"
        assert premium_client is not None, "no client was built for the premium profile"
        assert cheap_client is not premium_client, (
            "both profiles on the same gateway were handed the same client object, "
            "so the second profile's turns are sent with the first profile's api_key"
        )
        assert cheap_client.kwargs.get("api_key") == "sk-cheap-profile-key"
        assert premium_client.kwargs.get("api_key") == "sk-premium-profile-key"

    def test_one_client_is_built_per_credential_not_per_gateway(
        self, recording_client
    ):
        """Both profiles build their own client: two constructions, two keys."""
        blueprint = ConcreteBlueprint("test_blueprint", config=_config())

        _client_for(blueprint, "cheap")
        _client_for(blueprint, "premium")

        keys = [row.get("api_key") for row in RecordingAsyncOpenAI.built]
        assert keys == ["sk-cheap-profile-key", "sk-premium-profile-key"]

    def test_repeat_turn_reuses_the_same_client(self, recording_client):
        """A non-regression guard: caching still works.

        The same profile asked for twice must not build a second client. The fix
        separates credentials, and must not turn the cache into a no-op.
        """
        blueprint = ConcreteBlueprint("test_blueprint", config=_config())

        _, first = _client_for(blueprint, "cheap")
        _, second = _client_for(blueprint, "cheap")

        assert first is second, "the client cache stopped caching"
        assert len(RecordingAsyncOpenAI.built) == 1

    def test_no_credential_reaches_the_cache_key(self, recording_client):
        """The key outlives the turn; it must not be the secret."""
        blueprint = ConcreteBlueprint("test_blueprint", config=_config())

        _client_for(blueprint, "cheap")

        for key in blueprint._openai_client_cache:
            assert "sk-cheap-profile-key" not in key
