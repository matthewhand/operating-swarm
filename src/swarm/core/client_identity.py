"""A cache key for provider clients that cannot leak or cross credentials.

Why this exists
---------------
Provider clients are cached per-process and reused across turns, keyed by a
string. That key has to distinguish two things at once:

1. **Everything that changes the client's behaviour** — provider, base URL,
   API mode (``chat`` vs ``responses``), and the credential itself.
2. **Nothing sensitive** — the key is stored in a dict for the life of the
   process, and lands in log lines, tracebacks, and debug output.

The bug this fixes: the key used to be ``f"{provider}_{base_url}_{api_mode}"``,
which omits the credential entirely. Two profiles that share a gateway — the
normal shape for one LiteLLM or router fronting several models, each with its
own key — collided on a single cache entry, so the second profile's turns were
silently sent with the *first* profile's ``api_key``. Nothing raised. The turn
either succeeded against the wrong account or 401'd against the right one, and
the log line named the profile of whoever got there first.

The worst instance was worse still: one blueprint keyed the cache on
``f"{base_url}:{api_key}"`` — the raw secret as a dict key.

What it guarantees
------------------
``client_identity`` returns a short, stable, non-reversible fingerprint. Two
calls with the same inputs always agree, so the cache still hits; the input
values cannot be recovered from it. Callers pass the key material in and get
an opaque string back, so no call site is tempted to interpolate a secret
itself.
"""

from __future__ import annotations

import hashlib
from typing import Any

#: Bumped if the key format ever changes, so a stale in-process cache built by
#: an older shape can never be read by a newer one.
CLIENT_IDENTITY_VERSION = "v1"

#: Field separator that cannot appear in a provider id, a URL, or a base64/hex
#: key, so distinct inputs cannot be made to collide by choosing values.
_SEP = "\x1f"


def _digest(value: Any) -> str:
    """A short, stable, non-reversible fingerprint of one key component.

    ``None`` and ``""`` must NOT collapse to the same digest as a real value:
    "no key configured" and "an empty key" are different states, and treating
    them as one is how a misconfigured profile borrows a configured one's
    client. They are distinguished by the ``~`` prefix below, not by the digest
    of the empty string.
    """
    if value is None:
        return "~none"
    text = str(value)
    if not text:
        return "~empty"
    return hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()[:16]


def client_identity(provider: Any, base_url: Any, api_mode: Any, api_key: Any) -> str:
    """A cache key that separates credentials and reveals none of them.

    >>> a = client_identity("openai", "https://gw/v1", "chat", "sk-secret-1")
    >>> b = client_identity("openai", "https://gw/v1", "chat", "sk-secret-2")
    >>> a == client_identity("openai", "https://gw/v1", "chat", "sk-secret-1")
    True
    >>> "sk-secret-1" in a
    False
    >>> a != b
    True
    """
    parts = [
        CLIENT_IDENTITY_VERSION,
        _digest(provider),
        _digest(base_url),
        _digest(api_mode),
        _digest(api_key),
    ]
    return _SEP.join(parts)
