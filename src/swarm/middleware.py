# src/swarm/middleware.py
import asyncio  # Import asyncio
import inspect
import ipaddress
import logging
import os
import time

from asgiref.sync import sync_to_async
from django.conf import settings
from django.core.exceptions import PermissionDenied
from django.http import JsonResponse
from django.utils.decorators import sync_and_async_middleware
from django.utils.functional import SimpleLazyObject

logger = logging.getLogger(__name__)


def _response_size(response):
    """Body size of a response in bytes, or None when it is not knowable.

    ``Content-Length`` is authoritative for DRF/Django responses; a streaming
    or chunked response has no length, and that is reported as unknown rather
    than guessed — a wrong number in a log is worse than no number.
    """
    try:
        length = response.get("Content-Length")
        if length is not None:
            return int(length)
        content_length = getattr(response, "content_length", None)
        if content_length is not None:
            return int(content_length)
        body = getattr(response, "content", None)
        if isinstance(body, (bytes, bytearray)):
            return len(body)
    except Exception:
        return None
    return None


class ApiErrorResponseMiddleware:
    """Use a JSON envelope for framework errors on machine-facing routes."""

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        response = self.get_response(request)
        if response.status_code < 400 or response.streaming:
            return response
        if response.get("Content-Type", "").split(";", 1)[0].lower() != "text/html":
            return response
        match = getattr(request, "resolver_match", None)
        if not (
            request.path_info.startswith(("/v1/", "/api/"))
            or getattr(getattr(match, "func", None), "session_json_api", False)
        ):
            return response

        message = {
            400: "Invalid request.",
            401: "Please sign in and try again.",
            403: "Access denied. Refresh the page or sign in and try again.",
            404: "API endpoint or resource not found.",
            405: "Method not allowed.",
            429: "Too many requests.",
        }.get(response.status_code)
        if message is None:
            message = (
                "The server could not complete the request."
                if response.status_code >= 500 else response.reason_phrase
            )
        error = JsonResponse({"error": message}, status=response.status_code)
        for name, value in response.items():
            if name.lower() not in {"content-type", "content-length", "content-encoding", "etag"}:
                error[name] = value
        error.cookies.update(response.cookies)
        return error


class ContentSecurityPolicyMiddleware:
    """Attach Content-Security-Policy when settings.CONTENT_SECURITY_POLICY is set.

    Production (DEBUG=False) enables a self-centric policy; see docs/AUTH.md §7
    (script-src/style-src 'self' only — no 'unsafe-inline').
    """

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        response = self.get_response(request)
        policy = getattr(settings, "CONTENT_SECURITY_POLICY", None)
        if policy and "Content-Security-Policy" not in response:
            response["Content-Security-Policy"] = policy
        return response


# Mark the middleware as compatible with both sync and async views
@sync_and_async_middleware
def AsyncAuthMiddleware(get_response):
    """
    Ensures request.user is loaded asynchronously before reaching async views,
    preventing SynchronousOnlyOperation errors during authentication checks
    that might involve database access (like session loading).

    This should be placed *after* Django's built-in AuthenticationMiddleware.
    """

    # One-time configuration and initialization.
    # (Not needed for this simple middleware)

    async def async_middleware(request):
        # Code to be executed for each request before
        # the view (and later middleware) are called.

        # Check if request.user is a SimpleLazyObject and hasn't been evaluated yet.
        # Django's AuthenticationMiddleware sets request.user to a SimpleLazyObject
        # wrapping the get_user function. Accessing request.user triggers evaluation.
        if isinstance(request.user, SimpleLazyObject):
            # Use sync_to_async to safely evaluate the lazy object (which calls
            # the synchronous get_user function) in an async context.
            # We don't need the result here, just to trigger the load.
            try:
                logger.debug("[AsyncAuthMiddleware] Attempting async user load...")
                _ = await sync_to_async(request.user._setup)() # Access internal _setup to force load
                is_auth = await sync_to_async(lambda: getattr(request.user, 'is_authenticated', False))()
                logger.debug(f"[AsyncAuthMiddleware] User loaded via SimpleLazyObject: {request.user}, Authenticated: {is_auth}")
            except Exception as e:
                # Log potential errors during user loading but don't block the request
                logger.error(f"[AsyncAuthMiddleware] Error during async user load: {e}", exc_info=True)
                # You might want to handle specific auth errors differently
        else:
            # If it's not a SimpleLazyObject, it might be already loaded or AnonymousUser
            is_auth = getattr(request.user, 'is_authenticated', False)
            logger.debug(f"[AsyncAuthMiddleware] User already loaded or not lazy: {request.user}, Authenticated: {is_auth}")


        response = await get_response(request)

        # Code to be executed for each request/response after
        # the view is called.

        return response

    # Return the correct function based on whether get_response is async or sync
    if inspect.iscoroutinefunction(get_response):
        return async_middleware
    else:
        # Provide a synchronous wrapper that evaluates lazy user and then
        # calls the next sync middleware/view.
        def middleware(request):
            try:
                if isinstance(request.user, SimpleLazyObject):
                    # Force evaluation synchronously
                    request.user._setup()
            except Exception as e:
                logger.error(f"[AsyncAuthMiddleware] Sync path user load error: {e}", exc_info=True)
            return get_response(request)

        return middleware


def is_lan_or_loopback(ip: str | None) -> bool:
    """True for loopback, RFC1918, and link-local (including IPv6 ULA/link-local)."""
    if not ip:
        return False
    try:
        addr = ipaddress.ip_address(ip.strip())
    except ValueError:
        return False
    return bool(
        addr.is_loopback
        or addr.is_private
        or addr.is_link_local
    )


def client_ip_from_scope(scope: dict | None) -> str | None:
    """Channels ASGI ``scope['client']`` is ``(host, port)``."""
    if not isinstance(scope, dict):
        return None
    client = scope.get("client")
    if isinstance(client, (list, tuple)) and client:
        return str(client[0])
    return None


def swarm_allow_anonymous(
    client_ip: str | None = None,
    *,
    debug: bool | None = None,
    testing: bool | None = None,
) -> bool:
    """Auth-free preview: explicit env, or DEBUG + LAN/loopback (not pytest).

    ``SWARM_ALLOW_ANONYMOUS=1`` forces on (any IP). ``=0``/false forces off.
    ``SWARM_DEMO_MODE=1`` also forces on (public demo, REQ-882).
    Otherwise, ``DJANGO_DEBUG=true`` auto-logs LAN and loopback clients so a
    phone on the same network can use the operator UI and websockets without
    a password. Production (DEBUG=False) and the pytest suite stay gated.
    """
    # An explicit network list replaces implicit debug preview for both
    # browser and socket entry. Logging out must leave the user signed out.
    if bool(os.environ.get("SWARM_TRUSTED_LOGIN_NETWORKS", "").strip()):
        return False
    raw = os.environ.get("SWARM_ALLOW_ANONYMOUS", "").strip().lower()
    if raw in {"0", "false", "no", "n", "off"}:
        return False
    if raw in {"1", "true", "yes", "y", "on"}:
        return True
    from swarm.demo.mode import is_demo_mode

    if is_demo_mode():
        return True
    if testing is None:
        testing = bool(os.environ.get("PYTEST_CURRENT_TEST"))
    if testing:
        return False
    if debug is None:
        from swarm.utils.env_utils import is_django_debug
        debug = is_django_debug()
    return bool(debug) and is_lan_or_loopback(client_ip)


# The one Django account AllowAnonymousPreviewMiddleware logs every anonymous
# visitor into. Room APIs reject this principal by this name; do not mint a
# second spelling.
PREVIEW_USERNAME = "swarm-anon-preview"


def is_shared_preview_user(user) -> bool:
    """Shared preview and trusted logins cannot own private resources."""
    get_username = getattr(user, "get_username", None)
    if not callable(get_username):
        return False
    return get_username() == PREVIEW_USERNAME or getattr(user, "swarm_shared_login", False) is True


def get_or_create_preview_user():
    from django.contrib.auth import get_user_model
    from django.contrib.auth.hashers import make_password

    User = get_user_model()
    # Create the reserved principal with an unusable password in the same
    # database operation. Never reset or repurpose a colliding existing account.
    user, _ = User.objects.get_or_create(
        username=PREVIEW_USERNAME,
        defaults={"email": "anon-preview@localhost", "password": make_password(None)},
    )
    if (
        user.has_usable_password()
        or not user.is_active
        or user.is_staff
        or user.is_superuser
        or user.groups.exists()
        or user.user_permissions.exists()
        or (hasattr(user, "social_auth") and user.social_auth.exists())
    ):
        raise PermissionDenied("Shared preview account is unavailable.")
    return user


_STATELESS_HEALTH_PATHS = frozenset(
    {"/health", "/health/", "/v1/health", "/v1/health/", "/healthz", "/healthz/"}
)


class AllowAnonymousPreviewMiddleware:
    """Dev LAN / loopback: auto-login a dummy user so pages and WS share a session.

    Forced on with ``SWARM_ALLOW_ANONYMOUS=1``; forced off with ``=0``.
    Default: only when ``DJANGO_DEBUG=true`` and the client IP is LAN/loopback.
    """

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        if getattr(request, "path", "") in _STATELESS_HEALTH_PATHS:
            return self.get_response(request)
        from swarm.trusted_login import enforce_network

        enforce_network(request)
        ip = (request.META.get("REMOTE_ADDR") or "").strip() or None
        if swarm_allow_anonymous(ip):
            user = getattr(request, "user", None)
            if user is None or not getattr(user, "is_authenticated", False):
                from django.contrib.auth import login
                preview = get_or_create_preview_user()
                login(request, preview, backend="django.contrib.auth.backends.ModelBackend")
        return self.get_response(request)


# escape hatch. Anonymous preview on a host that looks public is a
# legitimate thing to want (a public demo, a kiosk), so the guard below does
# not forbid it — but it must not happen by accident, so enabling it on a
# DEBUG=false deployment takes a second, deliberate, greppable opt-in.
PUBLIC_ANONYMOUS_OPT_IN_ENV = "SWARM_ALLOW_PUBLIC_ANONYMOUS"

_TRUTHY_ENV = frozenset({"1", "true", "yes", "y", "on"})


def _truthy_env(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in _TRUTHY_ENV


def anonymous_preview_forced_by_env() -> list[str]:
    """Env var names that force :func:`swarm_allow_anonymous` on, in order.

    Only the *explicit* switches count. The DEBUG+LAN/loopback and pytest
    allowances are already closed when ``DJANGO_DEBUG`` is false, so they can
    never hand a session out on the public path the guard protects.
    """
    forced: list[str] = []
    if _truthy_env("SWARM_ALLOW_ANONYMOUS"):
        forced.append("SWARM_ALLOW_ANONYMOUS")
    from swarm.demo.mode import is_demo_mode

    if is_demo_mode():
        forced.append("SWARM_DEMO_MODE")
    return forced


def public_anonymous_opt_in() -> bool:
    """True when the operator explicitly accepted public anonymous access."""
    return _truthy_env(PUBLIC_ANONYMOUS_OPT_IN_ENV)


def _describe_allowed_hosts() -> str:
    """Best-effort ALLOWED_HOSTS for the boot warning (never raises)."""
    try:
        hosts = getattr(settings, "ALLOWED_HOSTS", None) or []
        return ", ".join(str(h) for h in hosts) or "unset"
    except Exception:  # settings not configured yet, or ALLOWED_HOSTS is odd
        return "unset"


def assert_public_anonymous_allowed() -> None:
    """refuse anonymous preview on a public (``DEBUG=false``) host.

    :class:`AllowAnonymousPreviewMiddleware` hands any unauthenticated caller a
    full logged-in session, and that session satisfies ``HasValidTokenOrSession``
    for the whole DRF surface — including ``/v1/responses`` (LLM spend). With
    ``DJANGO_DEBUG`` false the deployment is meant to be reachable by strangers,
    so an env flag alone must not open it: the operator also has to set
    ``SWARM_ALLOW_PUBLIC_ANONYMOUS=1``.

    Raises:
        ImproperlyConfigured: ``DJANGO_DEBUG`` is false, ``SWARM_ALLOW_ANONYMOUS``
            or ``SWARM_DEMO_MODE`` is truthy, and the public opt-in is absent.
            The message names the offending variable, the public deployment, and
            the opt-in escape hatch.

    Returns silently (no raise) when: no anonymous flag is set; ``DJANGO_DEBUG``
    is true, so the dev/demo path keeps working; or
    ``SWARM_ALLOW_PUBLIC_ANONYMOUS`` is set — that case logs a loud warning with
    ``ALLOWED_HOSTS`` so the deliberate exposure stays visible at boot.
    """
    forced = anonymous_preview_forced_by_env()
    if not forced:
        return

    from swarm.utils.env_utils import is_django_debug

    if is_django_debug():
        return

    names = " and ".join(forced)
    verb = "is" if len(forced) == 1 else "are"
    if public_anonymous_opt_in():
        logger.warning(
            "%s %s set on a public host (DJANGO_DEBUG=false) together with %s=1: "
            "every unauthenticated caller gets a full logged-in session "
            "(ALLOWED_HOSTS=%s).",
            names,
            verb,
            PUBLIC_ANONYMOUS_OPT_IN_ENV,
            _describe_allowed_hosts(),
        )
        return

    from django.core.exceptions import ImproperlyConfigured

    raise ImproperlyConfigured(
        f"{names} {verb} set but DJANGO_DEBUG is not enabled, so this deployment "
        "looks public. AllowAnonymousPreviewMiddleware would give any "
        "unauthenticated caller a full logged-in session, including access to "
        f"/v1/responses (LLM spend). Unset {names} to keep a private deployment, "
        "set DJANGO_DEBUG=true for local development, or set "
        f"{PUBLIC_ANONYMOUS_OPT_IN_ENV}=1 to deliberately run a public anonymous "
        "deployment (a public demo, for example)."
    )


class RequestTelemetryMiddleware:
    """observe every request into the burst-telemetry window.

    Purely observational — it never short-circuits or mutates responses.
    The 429 exception handler reads the window back for forensics.
    """

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        from swarm.core.request_telemetry import default_telemetry

        started = time.monotonic()
        response = self.get_response(request)
        try:
            duration_ms = (time.monotonic() - started) * 1000.0
            default_telemetry().record(
                client_ip=request.META.get("REMOTE_ADDR") or "unknown",
                method=request.method,
                path=request.path,
                status_code=response.status_code,
                user_key=str(getattr(getattr(request, "user", None), "pk", "") or ""),
                source=request.headers.get("X-Swarm-Client-Source", ""),
                duration_ms=duration_ms,
                # Response size, so the one-line request record can be
                # correlated with payload volume without a second pass.
                response_bytes=_response_size(response),
            )
        except Exception:
            logger.debug("request telemetry record failed", exc_info=True)
        return response
