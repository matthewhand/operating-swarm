"""#1673 hardening (5) — a credential reference must not become a credential URL.

#1673's own words about the latent footgun:

> ``_expand`` uses ``os.path.expandvars``. A ``${...}`` reference placed in a
> **base URL** is therefore expanded in place, so an operator who writes
> ``http://user:${SOME_TOKEN}@host:8791`` would put a live secret into the URL,
> where it is far more likely to be surfaced in Settings, error text, or logs
> than a header is. […] *the base-URL path arguably should refuse expansion of
> secret-shaped references, or at least redact userinfo when rendering a
> remote.*

Both halves are here, because neither alone closes it: refusing the expansion
stops the *resolved* secret from appearing, and redacting the render also covers
a password an operator typed literally.

The two properties asserted are the ones that must not regress:

* a ``${ENV}`` anywhere **outside** userinfo still expands — a plain
  ``http://${HOST}:8791`` remote keeps working, or this would have broken every
  env-addressed remote to fix a footgun;
* ``public_dict`` — what every API entry point and the Settings row read — never
  carries the userinfo, while the spec itself keeps it, because that is what a
  request actually uses.

The resolution rule has one more consequence worth pinning: the unexpanded
address **fails closed**. It authenticates as the literal ``${TOKEN}`` string
rather than as the secret, so the misconfiguration is visible instead of
quietly becoming a working, leaking credential.
"""

from __future__ import annotations

import pytest

from swarm.core import remotes as remotes_core
from swarm.core.remote_impls import _wiring

SECRET = "do-not-render-this-value"  # noqa: S105 — a fixture literal, not a real secret


# --- expansion: userinfo is exempt, everything else is not -------------------


def test_a_reference_inside_userinfo_is_not_expanded() -> None:
    monkey = pytest.MonkeyPatch()
    monkey.setenv("TF_TOKEN", SECRET)
    try:
        out = _wiring.base_url_expand("http://user:${TF_TOKEN}@host:8791")
    finally:
        monkey.undo()
    assert SECRET not in out
    assert "${TF_TOKEN}" in out


def test_a_reference_outside_userinfo_still_expands() -> None:
    """The fix must not cost every env-addressed remote its address."""
    monkey = pytest.MonkeyPatch()
    monkey.setenv("TF_HOST", "192.0.2.36")
    try:
        out = _wiring.base_url_expand("http://${TF_HOST}:8791")
    finally:
        monkey.undo()
    assert out == "http://192.0.2.36:8791"


def test_a_reference_outside_userinfo_still_expands_even_when_userinfo_holds_one() -> None:
    """The refusal is scoped to the credential, not to the whole address."""
    monkey = pytest.MonkeyPatch()
    monkey.setenv("TF_TOKEN", SECRET)
    monkey.setenv("TF_HOST", "192.0.2.36")
    monkey.setenv("TF_TENANT", "acme")
    try:
        out = _wiring.base_url_expand(
            "http://user:${TF_TOKEN}@${TF_HOST}:8791/api?tenant=${TF_TENANT}"
        )
    finally:
        monkey.undo()
    assert out == "http://user:${TF_TOKEN}@192.0.2.36:8791/api?tenant=acme"
    assert SECRET not in out


def test_a_reference_in_a_username_position_is_still_refused() -> None:
    """Only the *password* is the obvious leak, but the whole userinfo is the
    credential half; refusing a username reference too keeps one rule."""
    monkey = pytest.MonkeyPatch()
    monkey.setenv("TF_USER", "alice")
    monkey.setenv("TF_HOST", "192.0.2.36")
    try:
        out = _wiring.base_url_expand("http://${TF_USER}@${TF_HOST}:8791")
    finally:
        monkey.undo()
    assert "${TF_USER}" in out
    assert "192.0.2.36" in out


def test_a_literal_userinfo_password_is_not_an_expansion_case() -> None:
    """Nothing to expand, so nothing is refused: the literal path is unchanged."""
    out = _wiring.base_url_expand("http://user:hunter2@host:8791")
    assert out == "http://user:hunter2@host:8791"


def test_a_dollar_without_braces_is_not_a_reference() -> None:
    """An ordinary path containing `$` must not be mistaken for one."""
    assert _wiring.base_url_expand("http://host/cost$5") == "http://host/cost$5"


def test_no_userinfo_is_reported_for_a_plain_address() -> None:
    assert _wiring.url_userinfo_of("http://192.0.2.36:8791") == ""
    assert _wiring.url_userinfo_of("") == ""
    assert _wiring.url_userinfo_of("http://host/a@b") == ""


def test_userinfo_is_read_from_a_scheme_less_address_too() -> None:
    # `_normalize_base_url` accepts this shape, so it must classify as well.
    assert _wiring.url_userinfo_of("user:pass@host:8791") == "user:pass"


# --- rendering: public_dict never carries the credential -------------------


def test_public_dict_masks_the_whole_userinfo_and_keeps_the_address() -> None:
    spec = remotes_core.RemoteSpec(
        id="trueforge", title="TrueForge", host_label="local fixture",
        kind="trueforge",
        base_url=f"http://user:{SECRET}@192.0.2.36:8791",
        api_key="",
    )
    payload = spec.public_dict(config={"remotes": {}})
    assert SECRET not in str(payload)
    assert payload["base_url"] == "http://<redacted>@192.0.2.36:8791"
    # The shape survives, so a renderer can still resolve host and port.
    assert "192.0.2.36" in payload["base_url"]
    assert "8791" in payload["base_url"]


def test_public_dict_leaves_an_address_without_userinfo_byte_identical() -> None:
    spec = remotes_core.RemoteSpec(
        id="trueforge", title="TrueForge", host_label="local fixture",
        kind="trueforge",
        base_url="http://192.0.2.36:8791",
        api_key="",
    )
    payload = spec.public_dict(config={"remotes": {}})
    assert payload["base_url"] == "http://192.0.2.36:8791"


def test_public_dict_masks_a_passwordless_userinfo_too() -> None:
    """`redact_uri_credentials` returns `user@host` untouched; this must not."""
    spec = remotes_core.RemoteSpec(
        id="trueforge", title="TrueForge", host_label="local fixture",
        kind="trueforge",
        base_url="http://token@host:8791",
        api_key="",
    )
    payload = spec.public_dict(config={"remotes": {}})
    assert payload["base_url"] == "http://<redacted>@host:8791"


def test_the_spec_itself_keeps_its_userinfo_for_the_request_it_makes() -> None:
    """Redaction is a rendering rule, not a transport rule."""
    spec = remotes_core.RemoteSpec(
        id="trueforge", title="TrueForge", host_label="local fixture",
        kind="trueforge",
        base_url=f"http://user:{SECRET}@192.0.2.36:8791",
        api_key="",
    )
    assert spec.base_url == f"http://user:{SECRET}@192.0.2.36:8791"
    assert spec.origin() == ("192.0.2.36", 8791)


def test_a_configured_remote_with_a_reference_in_userinfo_fails_closed(
    monkeypatch,
) -> None:
    """End to end through `load_remote`: the secret never enters the spec."""
    monkeypatch.setenv("TF_TOKEN", SECRET)
    cfg = {
        "remotes": {
            "trueforge": {
                "base_url": "http://user:${TF_TOKEN}@192.0.2.36:8791",
                "api_key_env": "TF_API_KEY",
            }
        }
    }
    spec = remotes_core.load_remote("trueforge", config=cfg)
    assert SECRET not in spec.base_url
    # Fails closed and says so: the literal reference is still there, so an
    # operator sees their own mistake instead of a mysteriously 401ing remote.
    assert "${TF_TOKEN}" in spec.base_url
    assert "192.0.2.36" in spec.base_url
    assert spec.origin() == ("192.0.2.36", 8791)
    # And the rendered row is clean as well.
    payload = spec.public_dict(config=cfg)
    assert SECRET not in str(payload)


def test_an_env_addressed_remote_is_unaffected_end_to_end(monkeypatch) -> None:
    monkeypatch.setenv("TF_HOST", "192.0.2.36")
    cfg = {
        "remotes": {
            "trueforge": {"base_url": "http://${TF_HOST}:8791", "api_key_env": "TF_API_KEY"}
        }
    }
    spec = remotes_core.load_remote("trueforge", config=cfg)
    assert spec.base_url == "http://192.0.2.36:8791"
    assert spec.origin() == ("192.0.2.36", 8791)
