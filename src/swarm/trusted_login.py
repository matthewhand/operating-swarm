"""Network-scoped browser sign-in for explicitly shared, passwordless accounts."""

import ipaddress
import os
from functools import lru_cache

from channels.db import database_sync_to_async
from django.contrib.auth import get_user_model, login
from django.core.exceptions import PermissionDenied
from django.http import HttpResponseForbidden
from django.shortcuts import redirect

from swarm.middleware import PREVIEW_USERNAME, is_shared_preview_user
from swarm.utils.env_utils import env_flag

SESSION_MARKER = "swarm_trusted_login"
_PROXY_HEADERS = {"forwarded", "x-forwarded-for", "x-real-ip"}


@lru_cache(maxsize=8)
def _networks(value):
    """Reject the entire configuration if a range is ambiguous or universal."""
    try:
        ranges = tuple(ipaddress.ip_network(item.strip()) for item in value.split(","))
    except ValueError:
        return ()
    return ranges if all(net.prefixlen > 0 for net in ranges) else ()


def network_allowed(peer, headers):
    """Use only the directly connected peer. Forwarded requests need normal login."""
    if not env_flag("SWARM_TRUSTED_LOGIN", default=True) or not peer:
        return False
    if _PROXY_HEADERS.intersection(headers):
        return False
    try:
        address = ipaddress.ip_address(peer)
    except ValueError:
        return False
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    networks = _networks(os.environ.get("SWARM_TRUSTED_LOGIN_NETWORKS", ""))
    return any(address in network for network in networks)


def _allowed_names():
    raw = os.environ.get("SWARM_TRUSTED_LOGIN_USERS", PREVIEW_USERNAME)
    return {entry.strip() for entry in raw.split(",") if entry.strip()}


def _eligible(user):
    # A shared network identifies a group. Personal, social and privileged
    # accounts must still use their normal authentication method.
    return (
        user.is_authenticated
        and user.is_active
        and not user.is_staff
        and not user.is_superuser
        and user.get_username() in _allowed_names()
        and not user.has_usable_password()
        and not user.groups.exists()
        and not user.user_permissions.exists()
        and not (hasattr(user, "social_auth") and user.social_auth.exists())
    )


def _direct_request(request):
    return network_allowed(
        request.META.get("REMOTE_ADDR"), (name.lower() for name in request.headers)
    )


def choices(request):
    if not _direct_request(request) or request.user.is_authenticated:
        return []
    allowed = _allowed_names()
    if PREVIEW_USERNAME in allowed:
        from swarm.consumers import get_or_create_preview_user

        try:
            get_or_create_preview_user()
        except PermissionDenied:
            # A reserved-name collision must not prevent ordinary sign-in.
            allowed.discard(PREVIEW_USERNAME)
    users = (
        get_user_model()
        .objects.filter(username__in=allowed)
        .order_by("username")
    )
    return [user for user in users if _eligible(user)]


def sign_in(request, destination):
    """The button submits an account choice, never an authorization decision."""
    names = request.POST.getlist("trusted_user")
    if len(names) == 1:
        for user in choices(request):
            if user.get_username() == names[0]:
                login(
                    request, user, backend="django.contrib.auth.backends.ModelBackend"
                )
                request.session[SESSION_MARKER] = True
                request.session.set_expiry(0)
                return redirect(destination)
    return HttpResponseForbidden(
        "Trusted login unavailable. Use your usual sign-in method."
    )


def _network_session(session, user):
    # A preview cookie issued before trusted login was configured must not
    # keep granting access after the device leaves the allowlisted network.
    return session.get(SESSION_MARKER) or (
        bool(os.environ.get("SWARM_TRUSTED_LOGIN_NETWORKS", "").strip()) and is_shared_preview_user(user)
    )


def enforce_network(request):
    from django.contrib.auth import logout

    if not hasattr(request, "session") or not _network_session(
        request.session, request.user
    ):
        return
    if not (_direct_request(request) and _eligible(request.user)):
        logout(request)
        return
    # Owner-only APIs must treat every shared identity as preview, including
    # additional display names configured by the operator.
    request.user.swarm_shared_login = True


class TrustedSocketGate:
    """Apply the same policy on new socket connections and reconnects."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        from swarm.middleware import client_ip_from_scope

        if _network_session(scope["session"], scope["user"]):
            headers = (
                name.decode("latin1").lower() for name, _ in scope.get("headers", ())
            )
            if not network_allowed(
                client_ip_from_scope(scope), headers
            ) or not await database_sync_to_async(_eligible)(scope["user"]):
                # Match chat's accept-then-close contract so browsers see 4401.
                if (await receive())["type"] == "websocket.connect":
                    await send({"type": "websocket.accept"})
                    await send({"type": "websocket.close", "code": 4401})
                return
            scope["user"].swarm_shared_login = True
        return await self.app(scope, receive, send)
