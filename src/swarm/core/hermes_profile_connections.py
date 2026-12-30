"""Projection of configured Hermes gateway profiles without changing their routes.

The legacy registration is still the transport/auth/history identity. The
server connection only groups exact /p/<profile> URLs at the same origin.
"""
import re
from pathlib import Path
from urllib.parse import urlsplit

from swarm.core.remote_config_io import locked_remote_config

_PROFILE_PATH = re.compile(r"/p/[A-Za-z0-9_-][A-Za-z0-9_.-]*/?")


def gateway_origin(spec):
    if spec.kind != "hermes":
        return None
    try:
        raw = getattr(spec, "base_url", "")
        if not isinstance(raw, str) or not raw.isascii() or any(character.isspace() for character in raw):
            return None
        url = urlsplit(raw)
        if (
            url.scheme not in ("http", "https") or not url.hostname or "@" in url.netloc
            or "\\" in raw or "?" in raw or "#" in raw or url.port == 0
            or not _PROFILE_PATH.fullmatch(url.path)
        ):
            return None
        return url.scheme, url.hostname, url.port or (443 if url.scheme == "https" else 80)
    except ValueError:
        return None


def profile_members(specs, remote_id):
    spec = next((row for row in specs if row.id == remote_id), None)
    origin = gateway_origin(spec) if spec else None
    if origin is None:
        return ()
    rows = [row for row in specs if gateway_origin(row) == origin]
    # Two credential-bearing registrations targeting the very same profile are
    # ambiguous; do not project them as distinct bots or silently collapse them.
    if len({urlsplit(row.base_url).path.rstrip("/") for row in rows}) != len(rows):
        return ()
    members = tuple(sorted(row.id for row in rows))
    return members if len(members) > 1 else ()


@locked_remote_config
def delete_hermes_profile_connection(
    anchor: str, expected_members: tuple[str, ...], *, config_path=None
) -> tuple[tuple[str, ...], Path]:
    """Disconnect exactly the confirmed configured profiles, one atomic write.

    This does not touch provider data, chat history, or credentials.
    A changed roster is not permission to remove a new member.
    """
    from swarm.core.config_ownership import refresh_app_config
    from swarm.core.remotes import load_raw_config, list_configured_remotes
    from swarm.core.remote_config_io import RemoteError, write_remote_config

    cfg, path = load_raw_config(config_path)
    members = profile_members(list_configured_remotes(cfg), anchor)
    if not members or members[0] != anchor or tuple(sorted(expected_members)) != members:
        raise RemoteError("Hermes profiles changed. Refresh and confirm the connection again.")
    raw = cfg.get("remotes") if isinstance(cfg.get("remotes"), dict) else {}
    if not all(rid in raw for rid in members):
        raise RemoteError("A profile is managed by environment configuration. Remove that configuration first.")
    # Keep the existing guard against breaking named role-agent dependencies.
    from swarm.views.blueprint_library_views import get_user_blueprint_library
    for row in get_user_blueprint_library().get("custom") or []:
        binding = row.get("remote") if isinstance(row, dict) else None
        if isinstance(binding, dict) and binding.get("id") in members:
            raise RemoteError("Agents still use these profiles. Disconnect their provider bindings first.")
    cfg["remotes"] = {rid: block for rid, block in raw.items() if rid not in members}
    team = cfg.get("agent_team")
    if isinstance(team, dict) and isinstance(team.get("members"), list):
        cfg["agent_team"] = {**team, "members": [item for item in team["members"] if str(item).strip().lower() not in members]}
    write_remote_config(path, cfg)
    refresh_app_config(cfg)
    return members, path
