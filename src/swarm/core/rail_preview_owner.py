"""Opaque owner tag for private rail preview data. This is not a credential."""
from django.utils.crypto import salted_hmac

from swarm.middleware import is_shared_preview_user


def rail_preview_owner(user) -> str | None:
    user_id = getattr(user, "pk", None)
    if not getattr(user, "is_authenticated", False) or user_id is None or is_shared_preview_user(user):
        return None
    return salted_hmac("swarm.rail-preview-cache.v2", str(user_id), algorithm="sha256").hexdigest()
