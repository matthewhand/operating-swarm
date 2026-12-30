"""Assert that a payload carries no credential *value*.

#1828 turned `"api_key" not in json.dumps(payload)` into these calls. The
substring was a proxy: it could not tell a leaked value from the presence fields
the payload is *supposed* to carry (`api_key_env`, `api_key_set`,
`api_key_set_at`), and it would have passed on a value hiding in a key it did
not know about.

This walks the decoded payload instead, which is strictly stronger: a
credential-value *field* is refused by name, and a credential-*shaped* string is
refused wherever it sits, under any key.
"""

from __future__ import annotations

#: Fields that could carry a credential value. A profile is allowed to carry the
#: reference (`api_key_env`) and presence (`api_key_set`) — that is the feature —
#: and never the value.
CREDENTIAL_VALUE_FIELDS = frozenset(
    {"api_key", "apikey", "api_secret", "credential", "authorization", "password"}
)

#: Content shapes, the second half of the check: a field name is one way a value
#: leaks, its content is the other.
CREDENTIAL_SHAPES = ("sk-", "ghp_", "github_pat_", "xoxb-", "Bearer ")


def credential_value_paths(payload) -> list[str]:
    """Every place a credential value would be, as ``path`` strings. Empty is good."""
    found: list[str] = []

    def walk(node, path: str) -> None:
        if isinstance(node, dict):
            for key, value in node.items():
                here = f"{path}.{key}" if path else str(key)
                if str(key).lower() in CREDENTIAL_VALUE_FIELDS:
                    found.append(here)
                walk(value, here)
        elif isinstance(node, list):
            for index, item in enumerate(node):
                walk(item, f"{path}[{index}]")
        elif isinstance(node, str):
            for shape in CREDENTIAL_SHAPES:
                if shape in node:
                    found.append(f"{path} ({shape})")

    walk(payload, "")
    return found


def assert_no_credential_value(payload, where: str) -> None:
    """Fail with every offending path named, not just the first."""
    found = credential_value_paths(payload)
    assert not found, f"{where} carries a credential value at: {sorted(found)}"
