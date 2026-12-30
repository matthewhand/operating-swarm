"""
Web UI views for Open Swarm Core.
Handles rendering index, blueprint pages, login, and serving config.
"""
import hashlib
import json
import mimetypes
import re
import os
import threading
import time
from collections import deque
from dataclasses import dataclass
from functools import wraps
from pathlib import Path

from django.conf import settings
from django.contrib.auth import authenticate, login, logout
from django.contrib.auth.decorators import login_required
from django.contrib.auth.views import redirect_to_login
from django.http import HttpResponse, JsonResponse
from django.shortcuts import redirect, render
from django.utils.cache import add_never_cache_headers, patch_vary_headers
from django.utils.http import url_has_allowed_host_and_scheme
from django.views.decorators.cache import never_cache

# Import config loader if needed, or assume config is loaded elsewhere
# Import the function to discover blueprints dynamically
from swarm.core.blueprint_discovery import discover_blueprints
from swarm.core.paths import get_user_config_dir_for_swarm


def load_team_rosters_safe():
    """late-bound registry read so tests can monkeypatch cleanly."""
    from swarm.core import team_rosters as rosters_core

    return rosters_core.load_team_rosters()

# Import the setting for the blueprints directory
from swarm.settings import BLUEPRINT_DIRECTORY
from swarm.utils.env_utils import *  # noqa: F401,F403

# Explicit even though the star import above already provides it: the throttle
# reads SWARM_LOGIN_THROTTLE_* on the unauthenticated path, so it must not
# depend on a wildcard staying in place.
from swarm.utils.env_utils import env_flag, is_truthy
from swarm import remembered_owner
from swarm.trusted_login import choices as trusted_choices, sign_in as trusted_sign_in
from swarm.utils.logger_setup import setup_logger

from .utils import (
    deregister_dynamic_team,
    load_dynamic_registry,
    register_dynamic_team,
    reset_dynamic_registry,
)

logger = setup_logger(__name__)

_DEFAULT_POST_LOGIN_REDIRECT = "/"


def _safe_post_login_redirect(request, next_url: str | None) -> str:
    """Return a same-origin path redirect, else the post-login default.

    Stricter than Django's url_has_allowed_host_and_scheme alone: only relative
    paths that start with a single ``/`` are accepted. Rejects scheme-relative
    (``//evil``), backslash tricks (``\\\\``, ``/\\\\evil``), absolute URLs,
    and bare relative segments (``chatbot/``).
    """
    fallback = _DEFAULT_POST_LOGIN_REDIRECT
    if next_url is None:
        return fallback
    candidate = next_url.strip()
    if not candidate:
        return fallback
    # Header / parser footguns before Django's host/scheme check.
    if any(ch in candidate for ch in ("\\", "\r", "\n", "\t", "\x00")):
        return fallback
    if "://" in candidate or not candidate.startswith("/") or candidate.startswith("//"):
        return fallback
    if not url_has_allowed_host_and_scheme(
        url=candidate,
        allowed_hosts={request.get_host()},
        require_https=request.is_secure(),
    ):
        return fallback
    return candidate


# REQ-106: root browser/PWA icon files live in assets/brand/ (not dist/).
BRAND_ROOT_FILES = {
    "favicon.ico": "image/x-icon",
    "favicon-16.png": "image/png",
    "favicon-32.png": "image/png",
    "apple-touch-icon.png": "image/png",
    "icon-192.png": "image/png",
    "icon-512.png": "image/png",
    "manifest.json": "application/manifest+json",
    "favicon-minimal.svg": "image/svg+xml",
    "webui-geometric.svg": "image/svg+xml",
}


def brand_dir() -> Path:
    return settings.BRAND_ROOT


def brand_root_file(request, filename: str):
    """Serve a checked-in brand raster at a well-known root URL (no collectstatic)."""
    ctype = BRAND_ROOT_FILES.get(filename)
    if not ctype:
        return HttpResponse("Not Found", status=404)
    path = brand_dir() / filename
    if not path.is_file():
        return HttpResponse("Not Found", status=404)
    return asgi_file_response(path, ctype)


def asgi_file_response(path: Path, content_type: str) -> HttpResponse:
    """Buffer a file into HttpResponse.

    Django 4.2 FileResponse.streaming_content is a map(); ASGI/Daphne then
    TypeErrors on async-for and can leave CurrentThreadExecutor dead so later
    requests hang (LAN GET / looks like a hung launch).
    """
    return HttpResponse(path.read_bytes(), content_type=content_type)


# the SPA entry is a *pointer* to hashed assets. A browser that
# heuristic-caches it (no Cache-Control was sent) pins a deleted bundle for
# days — seen live as resurrected "hidden by product modes" copy. The entry
# must revalidate every load; the hashed assets are the opposite and cache
# forever.
SPA_HTML_CACHE_CONTROL = "no-cache"
SPA_ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable"


def spa_index_response(index_file: Path) -> HttpResponse:
    """Serve the SPA entry HTML with the never-cacheable contract."""
    resp = asgi_file_response(index_file, "text/html")
    resp["Cache-Control"] = SPA_HTML_CACHE_CONTROL
    return resp


def spa_asset_view(request, path: str) -> HttpResponse:
    """Serve ``/assets/*`` (content-hashed) as immutable, cache-forever.

    Request-time frontend lookup so a ``dist/`` that appears after process
    start is still served (same reasoning as ``spa_chat``); the traversal
    guard is the urls.py closure's, preserved.
    """
    frontend_path = _get_frontend_path()
    if not frontend_path:
        return HttpResponse("Not Found", status=404)
    root = (frontend_path / "assets").resolve()
    target = (root / path).resolve()
    if not str(target).startswith(str(root)) or not target.is_file():
        return HttpResponse("Not Found", status=404)
    ctype, _ = mimetypes.guess_type(str(target))
    resp = asgi_file_response(target, ctype or "application/octet-stream")
    resp["Cache-Control"] = SPA_ASSET_CACHE_CONTROL
    if re.fullmatch(r"browserComputer\.worker-[A-Za-z0-9_-]+\.js", path):
        resp["Content-Security-Policy"] = (
            "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'"
        )
    return resp


def require_browser_session(view):
    """Send signed-out visitors to sign-in before the chat client mounts.

    Apply to UI entry points only. Session and preview middleware have already
    resolved the visitor. API responses, public assets and health stay unchanged.
    """
    @wraps(view)
    def wrapped(request, *args, **kwargs):
        if (
            env_flag("SWARM_WEB_REQUIRE_LOGIN")
            and request.method in {"GET", "HEAD"}
            and not request.user.is_authenticated
        ):
            destination = _safe_post_login_redirect(request, request.get_full_path())
            response = redirect_to_login(destination, settings.LOGIN_URL)
            add_never_cache_headers(response)
            patch_vary_headers(response, ("Cookie",))
            return response
        return view(request, *args, **kwargs)

    return wrapped


@require_browser_session
def spa_fallback_view(request, path: str = "") -> HttpResponse:
    """SPA catch-all — the entry pointer, never cacheable."""
    frontend_path = _get_frontend_path()
    if frontend_path:
        index_file = frontend_path / "index.html"
        if index_file.exists():
            return spa_index_response(index_file)
    return HttpResponse("Not Found", status=404)


def _get_frontend_path() -> Path | None:
    """Resolve a prebuilt application. Never run a package manager on a GET."""
    from swarm.core.build_info import frontend_dist

    return frontend_dist(settings.BASE_DIR.parent)


def _ensure_frontend_built() -> Path | None:
    """Compatibility hook for the Django index fallback."""
    return _get_frontend_path()


@require_browser_session
def spa_chat(request):
    """Serve the React Chat shell at ``/chat`` (first-class, not fallback-only).

    REQ-5d follow-up: ``/chat`` must stay the SPA chat (composer + Connected),
    not bounce to ``/agents``. Looks up ``dist/`` at request time so Chat still
    works if assets appear after process start.
    """
    frontend_path = _get_frontend_path()
    if frontend_path:
        index_file = frontend_path / "index.html"
        if index_file.exists():
            logger.debug("Serving SPA Chat from %s", index_file)
            return spa_index_response(index_file)
    return HttpResponse("Not Found", status=404)


@require_browser_session
def index(request):
    """Render the main index page with dynamically discovered blueprint options."""
    # Try to serve static frontend first if available
    frontend_path = _ensure_frontend_built()
    if frontend_path:
        index_file = frontend_path / "index.html"
        if index_file.exists():
            logger.debug("Serving static frontend from " + str(index_file))
            return spa_index_response(index_file)

    # Fallback to Django template rendering
    logger.debug("Rendering index page with Django templates")
    try:
        # Discover blueprints dynamically each time the index is loaded
        # Consider caching this if performance becomes an issue
        discovered_metadata = discover_blueprints(BLUEPRINT_DIRECTORY)
        blueprint_names = list(discovered_metadata.keys())
        logger.debug(f"Rendering index with blueprints: {blueprint_names}")
    except Exception as e:
        logger.error(f"Error discovering blueprints for index page: {e}", exc_info=True)
        blueprint_names = [] # Show empty list on error

    context = {
        "dark_mode": request.session.get('dark_mode', True),
        "enable_admin": is_enable_admin(),
        "blueprints": blueprint_names,  # Use the dynamically discovered list
    }

    # Recent sessions for the landing page (owner-scoped; empty when anonymous).
    try:
        from swarm.auth import explorer_owner_allows
        from swarm.core import responses_store

        recent = [
            s for s in responses_store.list_summaries(limit=50)
            if explorer_owner_allows(s, request)
        ][:5]
        context["recent_sessions"] = recent
    except Exception:
        logger.debug("Could not load recent sessions for index", exc_info=True)
        context["recent_sessions"] = []

    resp = render(request, "index.html", context)
    # the template fallback is still the entry pointer.
    resp["Cache-Control"] = SPA_HTML_CACHE_CONTROL
    return resp


def _oauth_providers() -> list[dict]:
    """Social providers to offer on the login page.

    A provider appears only when it is fully usable: the URLs are mounted, its
    key and secret are present, and an allowlist is configured. Advertising a
    button that dead-ends at the provider's "client_id is not configured"
    error, or one the allowlist will refuse, is worse than not offering it.
    """
    if not getattr(settings, "SOCIAL_AUTH_AVAILABLE", False):
        return []
    from swarm.urls import social_urlpatterns_mounted

    if not social_urlpatterns_mounted():
        return []
    # Reuse the pipeline's own parsing so the button and the gate cannot
    # disagree. This used to re-derive truthiness with raw os.getenv(), which
    # rendered a dead button for SWARM_OAUTH_ALLOW_ANY=false / "off".
    from swarm.oauth_pipeline import allow_any, allowed_domains, allowed_emails

    if not (allow_any() or allowed_emails() or allowed_domains()):
        return []

    candidates = (
        # (backend slug, settings prefix, label). The settings prefix is
        # separate because it is NOT slug.upper(): "google-oauth2" would give
        # SOCIAL_AUTH_GOOGLE-OAUTH2_KEY, and that setting does not exist, so
        # the Google button could never render.
        ("github", "SOCIAL_AUTH_GITHUB", "Sign in with GitHub"),
        ("google-oauth2", "SOCIAL_AUTH_GOOGLE_OAUTH2", "Sign in with Google"),
    )
    providers = []
    for backend, prefix, label in candidates:
        key = getattr(settings, f"{prefix}_KEY", None)
        secret = getattr(settings, f"{prefix}_SECRET", None)
        if key and secret:
            providers.append({"backend": backend, "label": label})
    return providers


# ---------------------------------------------------------------------------
# sign-in hardening for the password login form
#
# `custom_login` is a plain Django function view, so none of the DRF machinery
# guards it: `AnonRateThrottle` (settings.py) only applies to DRF views, and
# the password form is the one sign-in route NOT behind the
# `SWARM_OAUTH_ALLOWED_*` allowlist. Before this, an unauthenticated caller
# could script `POST /login/` with unlimited credential guesses -- which on a
# weak, reused or default operator password is full host compromise, LLM
# spend included (`/v1/responses`).
#
# Why this is NOT layered onto `swarm.core.request_telemetry` (which does
# already record client IP + path, and is wired in as middleware): that ring
# is a *diagnostic* buffer. It is keyed by IP only (no username dimension, so
# a shared NAT/proxy IP would lock out unrelated operators), it is written by
# middleware *after* the view returns, it counts successful logins and plain
# GETs against the same budget, and its per-client dict is bounded per record
# count but not per key. Making a forensics ring load-bearing for enforcement
# would couple a security control to a module whose contract is "observational,
# never blocks". It also cannot express the per-username budget, which is the
# dimension that actually stops credential stuffing.
#
# What replaces it is deliberately the same shape of state: in-process only,
# no new dependency, no new cross-process store. `django-axes` remains the
# drop-in if a real audit/lockout model is ever wanted.

# The single error string for every failed or refused password attempt. Kept
# verbatim in the throttled response so a 429 tells an attacker nothing about
# whether the username exists (and tells a rate-limit probe nothing they
# could not already infer from the status code).
_INVALID_CREDENTIALS_MESSAGE = "Invalid username or password."


def _vary_cookie(view_func):
    """Add ``Vary: Cookie`` alongside ``@never_cache``.

    ``@never_cache`` emits ``Cache-Control: ... no-store ...`` but NOT
    ``Vary: Cookie``. Django only adds that header from SessionMiddleware when
    the session is actually *accessed*, and an anonymous GET of the login
    page never touches it. Without it an intermediary can serve a cached
    ``/accounts/login/?next=...`` body -- including a previous visitor's
    ``next`` -- to the next requester.
    """

    @wraps(view_func)
    def _wrapped(request, *args, **kwargs):
        response = view_func(request, *args, **kwargs)
        patch_vary_headers(response, ("Cookie",))
        return response

    return _wrapped


# --- throttle configuration (env-driven, read per request) ------------------

LOGIN_THROTTLE_ENABLED_ENV = "SWARM_LOGIN_THROTTLE_ENABLED"
LOGIN_THROTTLE_MAX_ATTEMPTS_ENV = "SWARM_LOGIN_THROTTLE_MAX_ATTEMPTS"
LOGIN_THROTTLE_MAX_IP_ATTEMPTS_ENV = "SWARM_LOGIN_THROTTLE_MAX_IP_ATTEMPTS"
LOGIN_THROTTLE_WINDOW_ENV = "SWARM_LOGIN_THROTTLE_WINDOW_SECONDS"
LOGIN_THROTTLE_MAX_KEYS_ENV = "SWARM_LOGIN_THROTTLE_MAX_KEYS"
LOGIN_THROTTLE_TRUST_FORWARDED_ENV = "SWARM_LOGIN_THROTTLE_TRUST_FORWARDED_FOR"

# Defaults. Chosen generous on purpose:
#   * 10 failures / 15 min for one (IP, username) pair is far above any human
#     typo rate (a fat-fingering operator burns ~3) while cutting an online
#     guesser from 10^9 tries to ~40/hour. This is the load-bearing limit:
#     it is what bounds how often any single account can be guessed.
#   * 60 / 15 min per IP is above any plausible burst of *legitimate* failures
#     from one caller (whose per-username counter does not add up across their
#     own accounts) and is set high because behind a TLS-terminating proxy
#     (settings.SECURE_PROXY_SSL_HEADER) every client shares one REMOTE_ADDR --
#     a tight per-IP budget would let one stranger lock a whole deployment out
#     of password login, which is an availability incident they get to trigger
#     for free. It still caps spraying at ~4 attempts/minute. Set
#     SWARM_LOGIN_THROTTLE_TRUST_FORWARDED_FOR=true on such a deployment to
#     bucket by the real client instead, and lower this if you want.
# The trade-off is deliberate: the throttle is ON by default, because the
# alternative (a security control that only exists if an operator reads the
# docs) leaves the weakest link in the sign-in surface wide open. It only ever
# blocks the *password* form, it is a 429 with the identical generic error
# body plus a Retry-After, and SWARM_LOGIN_THROTTLE_ENABLED=false is the
# documented off switch.
_DEFAULT_LOGIN_THROTTLE_MAX_ATTEMPTS = 10
_DEFAULT_LOGIN_THROTTLE_MAX_IP_ATTEMPTS = 60
_DEFAULT_LOGIN_THROTTLE_WINDOW_SECONDS = 900
_DEFAULT_LOGIN_THROTTLE_MAX_KEYS = 4096


@dataclass(frozen=True)
class _LoginThrottleConfig:
    enabled: bool
    window_seconds: float
    max_attempts_per_user: int
    max_attempts_per_ip: int
    max_keys: int


def _login_throttle_env_int(name: str, default: int, *, minimum: int) -> int:
    """Read a positive int from the env, falling back on junk.

    Never raises and never returns below ``minimum``: a typo in the limit must
    not silently turn into "limit 0" (which would lock every operator out) or
    "limit -1" (which would disable the throttle without anyone noticing).
    """
    raw = (os.getenv(name) or "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        logger.warning("Non-integer %s=%r; using default %d.", name, raw, default)
        return default
    if value < minimum:
        logger.warning("%s=%d is below the minimum of %d; clamping.", name, value, minimum)
        return minimum
    return value


def login_throttle_config() -> _LoginThrottleConfig:
    """Resolve the throttle config from the environment.

    Read on every call (never cached at import) so a container env change or a
    test's ``monkeypatch.setenv`` takes effect immediately, and so an operator
    can be un-throttled without a code deploy.
    """
    return _LoginThrottleConfig(
        enabled=is_truthy(os.getenv(LOGIN_THROTTLE_ENABLED_ENV, "true")),
        window_seconds=float(
            _login_throttle_env_int(
                LOGIN_THROTTLE_WINDOW_ENV, _DEFAULT_LOGIN_THROTTLE_WINDOW_SECONDS, minimum=1
            )
        ),
        max_attempts_per_user=_login_throttle_env_int(
            LOGIN_THROTTLE_MAX_ATTEMPTS_ENV, _DEFAULT_LOGIN_THROTTLE_MAX_ATTEMPTS, minimum=1
        ),
        max_attempts_per_ip=_login_throttle_env_int(
            LOGIN_THROTTLE_MAX_IP_ATTEMPTS_ENV, _DEFAULT_LOGIN_THROTTLE_MAX_IP_ATTEMPTS, minimum=1
        ),
        max_keys=_login_throttle_env_int(
            LOGIN_THROTTLE_MAX_KEYS_ENV, _DEFAULT_LOGIN_THROTTLE_MAX_KEYS, minimum=1
        ),
    )


# --- the bounded in-process store -----------------------------------------


class LoginFailureThrottle:
    """Sliding-window count of *failed* login attempts, keyed by caller.

    Keys are ``"<kind>:<sha256>"`` digests (see :func:`_login_user_key` /
    :func:`_login_ip_key`), so what is held in memory is a fixed-width digest
    rather than a raw IP/username pair, and a caller cannot grow the key
    space with a 10 kB username field.

    Memory bound: at most ``max_keys`` live keys. The cap exists because the
    key space is attacker-controlled -- a script that varies the username (or
    spoofs nothing at all and just rotates source addresses through a botnet)
    would otherwise grow this dict without limit and turn a rate limiter into
    an OOM. When the cap is hit, expired keys are swept first, then the
    oldest-inserted keys are dropped. Dropping the oldest is deliberately the
    *lenient* direction: an evicted counter costs the attacker their own
    budget, and a legitimate operator's counter is only evicted if the store
    is already full of newer failures.

    In-process by design, like :mod:`swarm.core.request_telemetry`: a restart
    resets it. It is a rate limiter, not an audit log.
    """

    def __init__(self, *, clock=time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._failures: dict[str, deque[float]] = {}

    @staticmethod
    def _trim(bucket: deque, now: float, window: float) -> None:
        """Drop stamps that have slid out of the window (oldest first)."""
        cutoff = now - window
        while bucket and bucket[0] < cutoff:
            bucket.popleft()

    def _enforce_capacity_locked(self, now: float, window: float, max_keys: int) -> None:
        cutoff = now - window
        expired = [k for k, v in self._failures.items() if not v or v[-1] < cutoff]
        for key in expired:
            del self._failures[key]
        # +1: make room for the key about to be inserted.
        overflow = len(self._failures) - max_keys + 1
        if overflow > 0:
            for key in list(self._failures)[:overflow]:
                del self._failures[key]

    def register_failure(self, key: str, *, window: float, max_keys: int, now: float | None = None) -> None:
        """Record one failed attempt for ``key``."""
        ts = self._clock() if now is None else float(now)
        with self._lock:
            bucket = self._failures.get(key)
            if bucket is None:
                # Sweep only at capacity: an unconditional sweep on every failed
                # login would make each miss O(keys).
                if len(self._failures) >= max_keys:
                    self._enforce_capacity_locked(ts, window, max_keys)
                bucket = deque()
                self._failures[key] = bucket
            self._trim(bucket, ts, window)
            bucket.append(ts)

    def failure_count(self, key: str, *, window: float, now: float | None = None) -> int:
        """Failures for ``key`` inside the trailing ``window`` seconds."""
        ts = self._clock() if now is None else float(now)
        with self._lock:
            bucket = self._failures.get(key)
            if not bucket:
                return 0
            self._trim(bucket, ts, window)
            if not bucket:
                del self._failures[key]
                return 0
            return len(bucket)

    def retry_after_seconds(self, key: str, *, window: float, now: float | None = None) -> int:
        """Seconds until ``key``'s oldest failure leaves the window."""
        ts = self._clock() if now is None else float(now)
        with self._lock:
            bucket = self._failures.get(key)
            oldest = bucket[0] if bucket else None
        if oldest is None:
            return max(1, int(window))
        return max(1, int(oldest + window - ts))

    def clear(self, key: str) -> None:
        with self._lock:
            self._failures.pop(key, None)

    def reset(self) -> None:
        with self._lock:
            self._failures.clear()

    def __len__(self) -> int:
        with self._lock:
            return len(self._failures)

    def __contains__(self, key: str) -> bool:
        with self._lock:
            return key in self._failures


_login_throttle = LoginFailureThrottle()


def login_throttle_store() -> LoginFailureThrottle:
    """Process-wide throttle store (the one place tests should reset from)."""
    return _login_throttle


def reset_login_throttle() -> None:
    """Clear every recorded failure. Used by tests and by the off switch."""
    _login_throttle.reset()


def _login_throttle_client_ip(request) -> str:
    """Client address used for bucketing.

    ``REMOTE_ADDR`` only, which is also what the telemetry middleware records.
    ``X-Forwarded-For`` is attacker-controlled on any deployment that is not
    provably behind a trusted proxy, so honouring it unconditionally would let
    anyone reset their own counter with a random header -- the exact opposite
    of the fix. Deployments that *are* behind a proxy opt in explicitly via
    SWARM_LOGIN_THROTTLE_TRUST_FORWARDED_FOR, taking the left-most (client)
    entry of the chain.
    """
    if is_truthy(os.getenv(LOGIN_THROTTLE_TRUST_FORWARDED_ENV, "")):
        forwarded = request.META.get("HTTP_X_FORWARDED_FOR") or ""
        first = forwarded.split(",")[0].strip()
        if first:
            return first[:64]
    return (request.META.get("REMOTE_ADDR") or "").strip()[:64] or "unknown"


def _login_throttle_digest(*parts: str) -> str:
    payload = "\x00".join(parts).encode("utf-8", "replace")
    return hashlib.sha256(payload).hexdigest()


def _login_user_key(client_ip: str, username: str | None) -> str:
    """Key for one (client, username) pair.

    Username is normalised (stripped, lowercased, length-capped) so that
    ``Alice``/``alice``/``" alice "`` share one budget instead of getting a
    fresh allowance per spelling.
    """
    normalized = str(username or "").strip().lower()[:150]
    return "u:" + _login_throttle_digest(str(client_ip or ""), normalized)


def _login_ip_key(client_ip: str) -> str:
    """Key for one client address, independent of username (spray detection)."""
    return "i:" + _login_throttle_digest(str(client_ip or ""))


def _login_is_throttled(request, username: str | None) -> bool:
    """True when this caller has already spent its failed-attempt budget.

    FAILS OPEN. Every failure mode -- unreadable env, broken store, a bug in
    this function -- logs and allows the attempt through. The throttle must
    never be able to lock every operator out of the one sign-in path that is
    not behind the OAuth allowlist; a slower attacker is a survivable
    incident, a deployment nobody can sign into is not.
    """
    try:
        config = login_throttle_config()
        if not config.enabled:
            return False
        client_ip = _login_throttle_client_ip(request)
        store = login_throttle_store()
        window = config.window_seconds
        user_count = store.failure_count(_login_user_key(client_ip, username), window=window)
        ip_count = store.failure_count(_login_ip_key(client_ip), window=window)
        if (
            user_count >= config.max_attempts_per_user
            or ip_count >= config.max_attempts_per_ip
        ):
            # Logged here rather than at the call site so the logging can never
            # itself become the reason a login 500s.
            logger.warning(
                "Throttled login attempt for user %r from %r "
                "(%d/%d per-username, %d/%d per-IP failures in the last %ds).",
                username,
                client_ip,
                user_count,
                config.max_attempts_per_user,
                ip_count,
                config.max_attempts_per_ip,
                int(window),
            )
            return True
        return False
    except Exception:  # noqa: BLE001 - deliberate fail-open guard
        logger.warning(
            "Login throttle check failed; allowing the attempt (fail-open).", exc_info=True
        )
        return False


def _register_login_failure(request, username: str | None) -> None:
    """Count one failed attempt against both budgets. Fails open (never raises)."""
    try:
        config = login_throttle_config()
        if not config.enabled:
            return
        client_ip = _login_throttle_client_ip(request)
        store = login_throttle_store()
        for key in (_login_user_key(client_ip, username), _login_ip_key(client_ip)):
            store.register_failure(
                key, window=config.window_seconds, max_keys=config.max_keys
            )
    except Exception:  # noqa: BLE001 - deliberate fail-open guard
        logger.warning(
            "Could not record failed login attempt; continuing (fail-open).", exc_info=True
        )


def _clear_login_failures(request, username: str | None) -> None:
    """A correct password forgives the per-username budget. Fails open."""
    try:
        config = login_throttle_config()
        if not config.enabled:
            return
        client_ip = _login_throttle_client_ip(request)
        login_throttle_store().clear(_login_user_key(client_ip, username))
    except Exception:  # noqa: BLE001 - deliberate fail-open guard
        logger.warning(
            "Could not clear login failure counter; continuing (fail-open).", exc_info=True
        )


def _throttled_login_response(request, oauth_providers: list[dict]):
    """429 for a throttled attempt.

    Same status-family body as any other failure -- identical template, same
    generic error string, no hint about the username -- plus an honest
    ``Retry-After`` so a legitimate client can back off instead of hammering.
    """
    retry_after = 60
    try:
        config = login_throttle_config()
        client_ip = _login_throttle_client_ip(request)
        username = request.POST.get("username")
        store = login_throttle_store()
        retry_after = store.retry_after_seconds(
            _login_user_key(client_ip, username), window=config.window_seconds
        )
    except Exception:  # noqa: BLE001 - a header is never worth failing a request over
        logger.warning("Could not compute Retry-After for a throttled login.", exc_info=True)
    response = render(
        request,
        "account/login.html",
        {
            "error": _INVALID_CREDENTIALS_MESSAGE,
            "oauth_providers": oauth_providers,
            "trusted_users": trusted_choices(request),
            "remember_owner_available": remembered_owner.available(request),
            "remembered_owner": remembered_owner.can_sign_in(request),
        },
        status=429,
    )
    response["Retry-After"] = str(max(1, retry_after))
    return response


@never_cache
@_vary_cookie
def custom_login(request):
    """Handle custom login at /accounts/login/, redirecting to 'next' URL on success."""
    if request.method == "POST" and "remembered_owner" in request.POST:
        destination = request.POST.get("next") or request.GET.get("next")
        return remembered_owner.sign_in(request, _safe_post_login_redirect(request, destination))
    if request.method == "POST" and "trusted_user" in request.POST:
        destination = request.POST.get("next") or request.GET.get("next")
        return trusted_sign_in(request, _safe_post_login_redirect(request, destination))

    oauth_providers = _oauth_providers()
    if request.method == "POST":
        username = request.POST.get("username")
        password = request.POST.get("password")
        # Checked *before* authenticate() so a throttled caller cannot make the
        # process burn a password hash per attempt.
        if _login_is_throttled(request, username):
            return _throttled_login_response(request, oauth_providers)
        user = authenticate(request, username=username, password=password)

        if user is not None:
            # User authenticated successfully
            _clear_login_failures(request, username)
            login(request, user)
            raw_next = request.POST.get("next") or request.GET.get("next") or _DEFAULT_POST_LOGIN_REDIRECT
            next_url = _safe_post_login_redirect(request, raw_next)
            if next_url != (raw_next or "").strip():
                # %r + lazy args, not an f-string: raw_next is attacker
                # controlled, and interpolating the rejected value verbatim
                # lets a valid-credential request forge log lines (or inject
                # terminal escapes) into the audit trail. Matches
                # swarm/oauth_pipeline.py.
                logger.warning(
                    "Invalid 'next' URL detected: %r. Falling back to default.", raw_next
                )

            # %r + lazy args: `username` is POST-controlled. The f-string
            # form let an unauthenticated request forge log lines / terminal
            # escapes in the audit trail.
            logger.info(
                "User %r logged in successfully. Redirecting to %r.", username, next_url
            )
            response = redirect(next_url)
            if request.POST.get("remember_owner") == "1":
                remembered_owner.enroll(request, response, user)
            else:
                remembered_owner.forget(request, response)
            return response
        else:
            # Authentication failed
            # Unauthenticated path -- attacker-controlled input.
            logger.warning("Failed login attempt for user %r.", username)
            _register_login_failure(request, username)
            # Dev-only 'testuser' auto-login. Honoured ONLY when BOTH
            # ALLOW_TESTUSER_AUTOLOGIN=true AND DJANGO_DEBUG=true.
            # is_testuser_autologin_allowed() raises ImproperlyConfigured if the
            # flag is enabled outside debug mode (refuse, never silently allow).
            if is_testuser_autologin_allowed():
                logger.info("ALLOW_TESTUSER_AUTOLOGIN enabled (debug mode). Attempting 'testuser' auto-login.")
                try:
                    from django.contrib.auth.models import User
                    test_user, created = User.objects.get_or_create(username="testuser")
                    if created:
                        # Never a hardcoded password: per-boot random unless
                        # TESTUSER_PASSWORD is explicitly set in the environment.
                        test_user.set_password(get_testuser_password())
                        test_user.save()
                        logger.info("Created dev-only 'testuser' account.")
                    login(request, test_user, backend='django.contrib.auth.backends.ModelBackend')
                    raw_next = request.POST.get("next") or request.GET.get("next") or _DEFAULT_POST_LOGIN_REDIRECT
                    next_url = _safe_post_login_redirect(request, raw_next)
                    if next_url != (raw_next or "").strip():
                        logger.warning(
                            "Invalid 'next' URL detected during auto-login: %r. Falling back to default.",
                            raw_next,
                        )
                    logger.info("Auto-logged in as 'testuser' (dev-only convenience). Redirecting.")
                    # The presented password was wrong (that is what got us
                    # here), but the operator is now authenticated -- don't
                    # leave their per-username budget spent.
                    _clear_login_failures(request, username)
                    return redirect(next_url)
                except Exception as auto_login_err:
                     logger.error(f"Error during 'testuser' auto-login attempt: {auto_login_err}")

            # If authentication failed and auto-login didn't happen/failed
            return render(request, "account/login.html", {
                "error": _INVALID_CREDENTIALS_MESSAGE,
                "oauth_providers": oauth_providers,
                "trusted_users": trusted_choices(request),
                "remember_owner_available": remembered_owner.available(request),
                "remembered_owner": remembered_owner.can_sign_in(request),
            })

    # If GET request, just render the login form
    return render(request, "account/login.html", {
        "oauth_providers": oauth_providers,
        "trusted_users": trusted_choices(request),
        "remember_owner_available": remembered_owner.available(request),
        "remembered_owner": remembered_owner.can_sign_in(request),
    })


@never_cache
@_vary_cookie
def custom_logout(request):
    """End the session at /accounts/logout/.

    POST performs the logout; every other method (GET, HEAD, PUT, PATCH,
    DELETE, OPTIONS) renders the confirmation form and touches nothing. The
    predicate is written positively as "POST logs out" rather than
    ``!= "POST"`` so a future method with unsafe semantics fails closed into
    the inert branch instead of ending someone's session.

    Logout is not CSRF-exempt here -- it is a normal unsafe method, so the
    POST path goes through CsrfViewMiddleware. A GET-only logout would be
    exploitable via a third-party <img src>, which is why GET only confirms.
    """
    if request.method == "POST":
        response = redirect(_safe_post_login_redirect(request, request.POST.get("next")))
        if request.POST.get("forget_owner") == "1":
            remembered_owner.forget(request, response)
        logout(request)
        logger.info("User session ended via /accounts/logout/.")
        return response

    return render(request, "account/logout.html", {"remember_owner_available": remembered_owner.available(request)})


# Default config structure to return if the actual file is missing/invalid
DEFAULT_CONFIG = {
    "llm": {
        "default": {
            "provider": "openai",
            "model": "gpt-4o", # More modern default
            "base_url": "https://api.openai.com/v1", # Standard OpenAI endpoint
            "api_key": "", # API key should usually come from env vars
            "temperature": 0.7
        }
    },
    "mcpServers": {},
    "blueprints": {}
}

def serve_swarm_config(_request):
    """Serve the main swarm configuration file (swarm_config.json) as JSON.

    Unrouted helper retained for direct/unit tests (GET-only).
    """
    # Construct path relative to Django settings.BASE_DIR
    config_path = Path(settings.BASE_DIR) / "swarm_config.json"
    logger.debug(f"Attempting to serve swarm config from: {config_path}")
    try:
        # Use Path object's read_text method for cleaner file reading
        config_content = config_path.read_text(encoding='utf-8')
        config_data = json.loads(config_content)
        logger.debug("Successfully loaded and parsed swarm_config.json")
        return JsonResponse(config_data)
    except FileNotFoundError:
        logger.error(f"Configuration file swarm_config.json not found at {config_path}. Serving default config.")
        return JsonResponse(DEFAULT_CONFIG, status=404) # Return 404 maybe? Or just default?
    except json.JSONDecodeError as e:
        logger.error(f"Error decoding JSON from {config_path}: {e}")
        # Return an error response instead of default config on parse error
        return JsonResponse({"error": f"Invalid JSON format in configuration file: {e}"}, status=500)
    except Exception as e:
         logger.error(f"Unexpected error serving swarm config: {e}", exc_info=True)
         return JsonResponse({"error": "An unexpected error occurred."}, status=500)


def _webui_enabled() -> bool:
    return is_enable_webui()


_DEMO_TEAM_ROSTER = {
    "id": "demo-team",
    "object": "team_roster",
    "name": "Demo Team",
    "description": "Example multi-agent roster",
    "members": [
        {"id": "codey", "name": "Codey", "kind": "agent", "role": "coder"},
        {"id": "stewie", "name": "Stewie", "kind": "agent", "role": "ops"},
    ],
}


def _static_team_rosters_payload() -> dict | None:
    """The static demo fixture file, if any candidate exists and parses."""
    frontend = _get_frontend_path()
    candidates = [
        *([frontend / "team_rosters.json"] if frontend else []),
        settings.BASE_DIR.parent / "webui/frontend/public/team_rosters.json",
        settings.BASE_DIR / "swarm/static/team_rosters.json",
    ]
    for path in candidates:
        if not path.is_file():
            continue
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
    return None


def team_rosters_json(request):
    """Serve team_rosters.json for the AGENTS sidepane (not /v1/teams/ aliases).

    the registry (team_rosters.json in the user config dir, the same
    store POST /v1/team-rosters/ writes) is the source of truth. The static
    demo fixture is an append-only fallback so a repo file can never shadow
    user-created rosters; registry entries win on id collision.
    """
    if env_flag("SWARM_WEB_REQUIRE_LOGIN") or bool(get_api_auth_token()):
        authenticated = bool(getattr(getattr(request, "user", None), "is_authenticated", False))
        if not authenticated:
            import hmac

            auth_header = (request.META.get("HTTP_AUTHORIZATION") or "").strip()
            expected = get_api_auth_token() or ""
            bearer_ok = False
            if expected and auth_header.lower().startswith("bearer "):
                token = auth_header[7:].strip()
                bearer_ok = bool(token) and hmac.compare_digest(token, expected)
            if not bearer_ok:
                response = JsonResponse({"error": "Authentication required"}, status=401)
                add_never_cache_headers(response)
                patch_vary_headers(response, ("Cookie", "Authorization"))
                return response
    try:
        from swarm.core.team_rosters import serialize_roster

        registry = list(load_team_rosters_safe().values())
    except Exception:  # pragma: no cover - defensive: registry failures degrade
        registry = []
    if registry:
        return JsonResponse(
            {"object": "list", "data": [serialize_roster(entry) for entry in registry]},
            safe=False,
        )
    static_payload = _static_team_rosters_payload()
    if static_payload:
        fallback = static_payload.get("data") if isinstance(static_payload, dict) else static_payload
        if isinstance(fallback, list) and fallback:
            return JsonResponse({"object": "list", "data": fallback}, safe=False)
    return JsonResponse({"object": "list", "data": [_DEMO_TEAM_ROSTER]})


@require_browser_session
def team_launcher(request):
    """
    Render a minimal Team Launcher UI that allows selecting a blueprint (team),
    entering an instruction, and launching via /v1/chat/completions with stream=true.
    Gated behind ENABLE_WEBUI.
    """
    if not _webui_enabled():
        return HttpResponse("Web UI disabled. Set ENABLE_WEBUI=true to enable.", status=404)

    context = {
        "api_auth_enabled": bool(get_api_auth_token()),
        **_profiles_ctx(),
    }
    return render(request, "teams_launch.html", context)


@login_required
def team_admin(request):
    """Simple admin page to list and add dynamic teams (authenticated).

    Note: deliberately NOT @csrf_exempt — this view mutates state on POST and
    its forms in teams_admin.html include {% csrf_token %}.
    """
    if not _webui_enabled():
        return HttpResponse("Web UI disabled. Set ENABLE_WEBUI=true to enable.", status=404)

    if request.method == "POST":
        action = (request.POST.get("action") or "add").lower()
        if action == "delete":
            team_id = (request.POST.get("team_id") or "").strip()
            if team_id:
                try:
                    deregister_dynamic_team(team_id)
                except Exception as e:
                    teams = list(load_dynamic_registry().values())
                    return render(
                        request,
                        "teams_admin.html",
                        {"error": f"Failed to delete team: {e}", "teams": teams, **_profiles_ctx()},
                    )
            return redirect("teams_admin")
        if action == "reset":
            try:
                reset_dynamic_registry()
            except Exception as e:
                teams = list(load_dynamic_registry().values())
                return render(
                    request,
                    "teams_admin.html",
                    {"error": f"Failed to reset teams: {e}", "teams": teams, **_profiles_ctx()},
                )
            return redirect("teams_admin")

        # Add / Import flow
        if action == "import":
            import_format = (request.POST.get("import_format") or "json").lower()
            import_data = request.POST.get("import_data") or ""
            overwrite = bool(request.POST.get("overwrite"))
            err = None
            added = 0
            updated = 0
            try:
                if import_format == "json":
                    import json
                    payload = json.loads(import_data)
                    if isinstance(payload, dict):
                        for tid, entry in payload.items():
                            if not isinstance(entry, dict):
                                continue
                            team_id = "".join(c.lower() if c.isalnum() else "-" for c in (tid or "")).strip("-")
                            if not team_id:
                                continue
                            exists = team_id in load_dynamic_registry()
                            if exists and not overwrite:
                                continue
                            register_dynamic_team(team_id, description=entry.get("description"), llm_profile=entry.get("llm_profile"))
                            if exists:
                                updated += 1
                            else:
                                added += 1
                    else:
                        err = "JSON must be an object of id → entry."
                else:
                    # CSV format
                    lines = [ln for ln in import_data.splitlines() if ln.strip()]
                    if not lines:
                        err = "CSV is empty."
                    else:
                        # Expect header
                        header = [h.strip() for h in lines[0].split(",")]
                        col_id = header.index("id") if "id" in header else 0
                        col_llm = header.index("llm_profile") if "llm_profile" in header else None
                        col_desc = header.index("description") if "description" in header else None
                        for row in lines[1:]:
                            cols = row.split(",")
                            raw_id = cols[col_id] if len(cols) > col_id else ""
                            team_id = "".join(c.lower() if c.isalnum() else "-" for c in raw_id).strip("-")
                            if not team_id:
                                continue
                            llm_profile = (cols[col_llm] if col_llm is not None and len(cols) > col_llm else None)
                            description = (cols[col_desc] if col_desc is not None and len(cols) > col_desc else None)
                            exists = team_id in load_dynamic_registry()
                            if exists and not overwrite:
                                continue
                            register_dynamic_team(team_id, description=description, llm_profile=llm_profile)
                            if exists:
                                updated += 1
                            else:
                                added += 1
            except Exception as e:
                err = f"Import failed: {e}"
            teams = list(load_dynamic_registry().values())
            ctx = {"teams": teams, **_profiles_ctx()}
            if err:
                ctx["error"] = err
            else:
                ctx["message"] = f"Imported: {added} added, {updated} updated."
            return render(request, "teams_admin.html", ctx)

        # Add flow continues
        team_name = (request.POST.get("team_name") or "").strip()
        llm_profile = (request.POST.get("llm_profile") or "").strip() or None
        description = (request.POST.get("description") or "").strip() or None
        teams_current = list(load_dynamic_registry().values())
        # Basic validation
        if not team_name:
            return render(request, "teams_admin.html", {"error": "Team name is required.", "teams": teams_current, **_profiles_ctx()})
        # Slugify: lowercase alnum and '-'
        slug = "".join(c.lower() if c.isalnum() else "-" for c in team_name).strip("-")
        if not slug:
            return render(request, "teams_admin.html", {"error": "Team name must contain letters or numbers.", "teams": teams_current, **_profiles_ctx()})
        if len(slug) > 64:
            return render(request, "teams_admin.html", {"error": "Team name too long (max 64).", "teams": teams_current, **_profiles_ctx()})
        # Uniqueness vs dynamic registry
        if any(t.get("id") == slug for t in teams_current):
            return render(request, "teams_admin.html", {"error": f"Team '{slug}' already exists.", "teams": teams_current, **_profiles_ctx()})
        # Guard against collisions with statically discovered blueprints.
        # Fail closed: discovery errors must not allow shadowing a static blueprint.
        try:
            discovered = discover_blueprints(BLUEPRINT_DIRECTORY)
        except Exception:
            logger.exception("Blueprint collision check failed; refusing team create.")
            return render(
                request,
                "teams_admin.html",
                {
                    "error": "Unable to verify team name against existing blueprints. Please try again.",
                    "teams": teams_current,
                    **_profiles_ctx(),
                },
            )
        if isinstance(discovered, dict) and slug in discovered:
            return render(
                request,
                "teams_admin.html",
                {
                    "error": f"Name '{slug}' conflicts with an existing blueprint.",
                    "teams": teams_current,
                    **_profiles_ctx(),
                },
            )
        try:
            register_dynamic_team(slug, description=description, llm_profile=llm_profile)
        except Exception as e:
            return render(
                request,
                "teams_admin.html",
                {"error": f"Failed to save team: {e}", "teams": teams_current, **_profiles_ctx()},
            )
        return redirect("teams_admin")

    teams = list(load_dynamic_registry().values())
    return render(
        request,
        "teams_admin.html",
        {"teams": teams, **_profiles_ctx(), **_herdr_members_ctx()},
    )


def _herdr_members_ctx():
    """Persisted Herdr members (kind=herdr) for Teams to pick."""
    try:
        from swarm.models import HerdrAgent

        return {"herdr_agents": list(HerdrAgent.objects.all().order_by("name"))}
    except Exception:
        logger.exception("Error loading Herdr members for Teams")
        return {"herdr_agents": []}


def _profiles_ctx():
    """Builds a context dict containing available LLM profile names for form suggestions."""
    profiles: list[str] = []
    try:
        # Prefer repo-local swarm_config.json for demo simplicity
        import json
        cfg_path = Path(settings.BASE_DIR) / "swarm_config.json"
        paths = [cfg_path]
        # Also include XDG user config swarm_config.json
        xdg_cfg = get_user_config_dir_for_swarm() / "swarm_config.json"
        paths.append(xdg_cfg)
        for path in paths:
            if path.exists():
                data = json.loads(path.read_text())
                llm = data.get("llm", {})
                if isinstance(llm, dict):
                    if "profiles" in llm and isinstance(llm["profiles"], dict):
                        profiles.extend(list(llm["profiles"].keys()))
                    else:
                        profiles.extend(list(llm.keys()))
        # De-duplicate while preserving order
        seen = set()
        ordered = []
        for p in profiles:
            if p not in seen:
                seen.add(p)
                ordered.append(p)
        profiles = ordered
    except Exception:
        profiles = []
    return {"profiles": profiles}


@login_required
def teams_export(request):
    """Export the dynamic team registry as JSON or CSV (authenticated)."""
    reg = load_dynamic_registry()
    fmt = request.GET.get("format", "json").lower()
    if fmt == "csv":
        def _csv_safe(value: str) -> str:
            # Neutralise spreadsheet formula injection (=, +, -, @ prefixes)
            # and strip commas/quotes that would break naive row parsing.
            v = (value or "").replace(",", " ").replace('"', "'")
            if v.startswith(("=", "+", "-", "@")):
                v = "'" + v
            return v

        lines = ["id,llm_profile,description"]
        for k, v in reg.items():
            llm = _csv_safe(v.get("llm_profile") or "")
            desc = _csv_safe(v.get("description") or "")
            lines.append(f"{k},{llm},{desc}")
        body = "\n".join(lines) + "\n"
        resp = HttpResponse(body, content_type="text/csv")
        resp["Content-Disposition"] = "attachment; filename=teams.csv"
        return resp
    # default JSON
    return JsonResponse(reg)


@login_required
def profiles_page(request):
    """Show detected LLM profiles with model/provider/base_url."""
    profiles = []
    try:
        import json
        cfgs = []
        for path in [Path(settings.BASE_DIR) / "swarm_config.json", get_user_config_dir_for_swarm() / "swarm_config.json"]:
            if path.exists():
                cfgs.append(json.loads(path.read_text()))
        seen = set()
        for cfg in cfgs:
            llm = cfg.get("llm", {}) if isinstance(cfg, dict) else {}
            # support both nested profiles and flat mapping
            if "profiles" in llm and isinstance(llm["profiles"], dict):
                iterable = llm["profiles"].items()
            else:
                iterable = llm.items()
            for name, data in iterable:
                if name in seen or not isinstance(data, dict):
                    continue
                seen.add(name)
                profiles.append({
                    "name": name,
                    "provider": data.get("provider"),
                    "model": data.get("model"),
                    "base_url": data.get("base_url"),
                })
    except Exception:
        profiles = []
    return render(request, "profiles.html", {"profiles": profiles})
