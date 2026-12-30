"""#1828 — write-only LLM-profile credentials: presence, and never a value.

What this module is for
-----------------------
OpenRig stores a *credential reference*, never a credential: a profile's
``api_key`` is a ``${ENV_NAME}`` placeholder and the value lives in the process
environment. That design is correct and is not revisited here. What was missing
is everything the operator needs on the other side of it:

* **presence** — whether a profile has a credential configured, and when it was
  last set, with no way to read the value back;
* **a write path that cannot lose data** — an empty or absent credential in a
  save must keep what is stored, not clear it.

The two failure modes this exists to close, both reproduced before the fix
(traces in the PR body):

1. ``POST /v1/llm-profiles/`` with ``api_key: ""`` persisted ``"api_key": ""``,
   erasing the stored reference.
2. A save whose spec simply omitted ``api_key`` dropped the stored reference
   entirely, because the profile dict is replaced wholesale.

So: an absent or blank credential means **keep what is stored**, always. There is
no clear path here on purpose — clearing a working credential is a destructive
action, and #1830 owns destructive confirmation in this pane.

Nothing in this module returns, logs, or raises a credential value.
"""

from __future__ import annotations

from typing import Any

#: The profile field that holds a credential *reference*.
CREDENTIAL_KEY = "api_key"

#: The write-side spelling of a credential reference: the environment variable's
#: name. A client sends this; the ``${NAME}`` placeholder syntax stays here, where
#: it cannot be misspelled into ``${}`` or a bare word. Matches the convention
#: the remotes, image-gen and speech surfaces already use.
ENV_NAME_FIELD = "api_key_env"

#: When the operator last set or rotated the reference. Metadata, not a secret.
#: Absent means "never rotated through the API", which is the honest answer for
#: a profile that predates this field.
#:
#: Spelled without a secret needle on purpose. `config_ownership.SECRET_KEY_NEEDLES`
#: contains ``api_key``, so a sibling key called ``api_key_set_at`` would be
#: refused by the plaintext-secret guard on its first write — and the obvious fix,
#: exempting it, would leave a hole where any value could hide behind a
#: timestamp-shaped field name. ``key_reference_set_at`` matches no needle, so the
#: guard keeps applying to it with no exemption to maintain.
CREDENTIAL_SET_AT_KEY = "key_reference_set_at"

_PLACEHOLDER_PREFIX = "${"
_PLACEHOLDER_SUFFIX = "}"


def credential_env_name(value: object) -> str:
    """The environment variable a stored credential reference names.

    Accepts ``${NAME}``, ``${NAME:-fallback}`` and a bare ``NAME``. Returns ``""``
    for anything else — including a real credential value, which is refused
    before it can be persisted and never reaches here.
    """
    text = value.strip() if isinstance(value, str) else ""
    if not text:
        return ""
    if text.startswith(_PLACEHOLDER_PREFIX) and text.endswith(_PLACEHOLDER_SUFFIX):
        inner = text[2:-1].strip()
        if ":-" in inner:
            inner = inner.split(":-", 1)[0].strip()
        return inner if inner.replace("_", "").isalnum() and inner[:1].isalpha() else ""
    return text if text == text.upper() and text.replace("_", "").isalnum() else ""


def credential_is_configured(profile: dict[str, Any] | None) -> bool:
    """True when a profile records a credential reference at all.

    A ``${NAME}`` placeholder *is* a configured reference — it names where the key
    is read from. What it does not say is whether that variable is set in this
    process; ``credential_presence`` reports both facts separately, because
    conflating them is how a live probe gets told a key exists when none does.
    """
    if not isinstance(profile, dict):
        return False
    return bool(credential_env_name(profile.get(CREDENTIAL_KEY)))


def credential_presence(profile: dict[str, Any] | None) -> dict[str, Any]:
    """The whole public answer about a profile's credential.

    ``api_key_env`` — the variable *name*, which is the credential reference and
    is safe to show. ``api_key_set`` — whether that variable is set in this
    process. ``key_reference_set_at`` — when the operator last set or rotated the
    reference, when that is known.

    There is deliberately no field here that can hold a value. Adding one would
    be the bug this ticket is about.
    """
    if not isinstance(profile, dict):
        return {"api_key_env": "", "api_key_set": False}
    env_name = credential_env_name(profile.get(CREDENTIAL_KEY))
    return {
        "api_key_env": env_name,
        # "configured" and "set" are different questions: a profile can name a
        # variable the operator has not exported yet.
        "api_key_set": bool(env_name) and _env_is_set(env_name),
        "api_key_set_at": str(profile.get(CREDENTIAL_SET_AT_KEY) or ""),
    }


def _env_is_set(name: str) -> bool:
    import os

    return bool(name) and bool(os.environ.get(name, "").strip())


def merge_credential(
    stored: dict[str, Any] | None,
    spec: dict[str, Any],
    *,
    now: str | None = None,
) -> dict[str, Any]:
    """The credential fields a save writes, from a stored profile and a spec.

    The rule is one sentence: **a blank or absent credential keeps what is
    stored.** There is no third state.

    * key absent, ``None``, or blank — the spec is not talking about the
      credential. The stored reference is carried forward untouched, stamp and
      all. This is the edit-another-field case, and it is data loss without it.
    * key present and naming a variable — a rotation. The reference is replaced
      and the stamp is refreshed, so "when was this last set" has an answer. An
      unchanged reference is not a rotation: restamping it would make the stamp a
      lie on every unrelated save.
    * key present, non-blank, and **not** naming a variable — handed through
      unchanged so :mod:`swarm.core.config_ownership` refuses it with the message
      that explains why. This branch matters: treating a pasted credential as an
      "empty field" would silently ignore it and leave the operator believing
      they had configured one.
    """
    from datetime import UTC, datetime

    stored = stored if isinstance(stored, dict) else {}
    absent = CREDENTIAL_KEY not in spec
    incoming = spec.get(CREDENTIAL_KEY)
    blank = incoming is None or (isinstance(incoming, str) and not incoming.strip())
    if absent or blank:
        carried = stored.get(CREDENTIAL_KEY)
        stamp = str(stored.get(CREDENTIAL_SET_AT_KEY) or "")
        # Nothing stored and nothing incoming: contribute no fields at all, so a
        # profile that never had a credential does not acquire a `null` one on an
        # unrelated edit. The save is a no-op for the credential, which is the
        # whole point — it must not be able to *add* one either.
        if not carried and not stamp:
            return {}
        return {CREDENTIAL_KEY: carried, CREDENTIAL_SET_AT_KEY: stamp}

    reference = credential_env_name(incoming)
    if not reference:
        # Not a reference. Pass it on verbatim and let the ownership layer refuse
        # it, rather than quietly discarding a credential the operator believed
        # they had saved.
        return {CREDENTIAL_KEY: incoming}

    stamp = now or datetime.now(tz=UTC).replace(microsecond=0).isoformat()
    unchanged = credential_env_name(stored.get(CREDENTIAL_KEY)) == reference
    return {
        CREDENTIAL_KEY: incoming if isinstance(incoming, str) else f"${{{reference}}}",
        CREDENTIAL_SET_AT_KEY: (
            str(stored.get(CREDENTIAL_SET_AT_KEY) or "") if unchanged else stamp
        ),
    }


def merge_section_upsert(stored_section: dict[str, Any] | None, upsert: Any) -> Any:
    """Apply :func:`merge_credential` across a whole ``llm`` section upsert.

    There are two ways a profile is written: ``POST /v1/llm-profiles/`` and
    ``PATCH /v1/config/sections/llm/``. The second is the one the Settings
    add/edit form uses, and it replaces each profile dict wholesale — so before
    this, editing a profile's base URL through it erased the stored credential
    even though the client had said nothing about one. A write path that cannot
    be reached from the settings pane is not a write path that is safe.

    One rule, applied at both boundaries, so the two spellings cannot drift:
    an absent or blank credential keeps what is stored.

    The stored probe verdict rides the same rule, and for the same reason. It is
    the one other server-written field on this record, and this wholesale
    replacement is the Settings add/edit form's write path — so without a
    carry-forward here, editing a connection's base URL erased the answer to
    "did my last check pass?" and the operator could not tell "never checked"
    from "checked, then forgotten".
    """
    from swarm.core.llm_profile_probe import health_fields

    if not isinstance(upsert, dict):
        return upsert
    stored_section = stored_section if isinstance(stored_section, dict) else {}
    merged: dict[str, Any] = {}
    for name, value in upsert.items():
        if not isinstance(value, dict):
            merged[name] = value
            continue
        spec = dict(value)
        # Accept the same spelling the profiles endpoint takes, so a client has
        # one way to name a variable rather than two that mean the same thing.
        env_name = str(spec.pop(ENV_NAME_FIELD, "") or "").strip()
        if env_name and CREDENTIAL_KEY not in spec:
            spec[CREDENTIAL_KEY] = f"${{{env_name}}}"
        stored_row = stored_section.get(name)
        merged[name] = {
            **spec,
            **merge_credential(stored_row, spec),
            **health_fields(stored_row),
        }
    return merged