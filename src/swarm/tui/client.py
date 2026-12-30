"""HTTP client for the Wave 0 TUI — same REST the SPA rail reads.

Does not talk to Herdr over SSH, does not hit ``:8001``, and does not invent
local agents when the API is down.
"""

from __future__ import annotations

import json
import os
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from http.cookies import CookieError, SimpleCookie
from typing import Any
from urllib.parse import quote, unquote, urlencode, urljoin, urlsplit, urlunsplit

import httpx

from swarm.tui.session_auth import (
    CSRF_COOKIE,
    SESSION_FILE_ENV,
    SessionCredential,
    SessionFileError,
    load_session_credential,
    normalise_origin,
    same_origin,
)

# Compose / swarm-api default. Oracle / FF preview is :8001 — do not use it.
DEFAULT_BASE_URL = "http://127.0.0.1:8000"
BASE_URL_ENV = "SWARM_API_BASE"
TOKEN_ENV_NAMES = ("API_AUTH_TOKEN", "SWARM_API_KEY")

#: The route whose ``GET`` hands a CSRF cookie to a cookie client. This is the
#: WebUI's own target — ``ensureCsrfCookie`` in ``webui/frontend/src/lib/api/
#: client.ts`` fetches ``/login/`` for exactly this — so the CLI and the browser
#: depend on one canonical route instead of the client inventing a private one.
#: ``/login/`` renders ``account/login.html``, which carries ``{% csrf_token %}``.
CSRF_COOKIE_PATH = "/login/"

#: Methods Django's CSRF middleware treats as safe. Only these may be sent
#: without a CSRF token, and only these are exempt from needing a Referer.
SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})

GETTER = Callable[[str, dict[str, str]], httpx.Response]
# POST /v1/chat/completions — body is JSON-serialisable (Wave 2b SSE send).
POSTER = Callable[[str, dict[str, Any], dict[str, str]], httpx.Response]


class SwarmApiError(RuntimeError):
    """Honest API failure — never papered over with fake seats."""


class SwarmApiStatusError(SwarmApiError):
    """An API failure whose HTTP status is known and interpretable.

    Subclasses :class:`SwarmApiError`, so every handler that already catches
    the base class keeps working unchanged — including the TUI's. ``status`` is
    the part an unattended caller needs: it picks a documented exit class
    instead of matching on an error string, which is the one thing an error
    message must never be asked to be.
    """

    def __init__(self, message: str, *, status: int) -> None:
        super().__init__(message)
        self.status = status


@dataclass(frozen=True)
class RailSeat:
    """One AGENTS-rail row the TUI can show."""

    id: str
    name: str
    kind: str
    source: str


def resolve_base_url(explicit: str | None = None) -> str:
    """Prefer ``--base-url``, then ``SWARM_API_BASE``, then loopback :8000."""
    raw = (explicit or os.environ.get(BASE_URL_ENV) or DEFAULT_BASE_URL).strip()
    return raw.rstrip("/")


def resolve_token() -> str | None:
    """Bearer from env. Docs name the variables; values stay out of the repo."""
    for key in TOKEN_ENV_NAMES:
        value = os.environ.get(key, "").strip()
        if value:
            return value
    return None


@dataclass(frozen=True)
class Credential:
    """One identity for one request: a bearer token, **or** a browser session.

    Never both. ``StaticTokenAuthentication`` is first in
    ``DEFAULT_AUTHENTICATION_CLASSES`` and returns ``AnonymousUser``, so DRF
    would keep the anonymous user even with a perfectly valid session cookie on
    the same request: the turn would act as a token principal while the caller
    believed it was signed in, and the receipt would be written to a token
    owner that owns no conversation. Dropping the ``Authorization`` header is the
    only way the session is the principal.

    ``token`` keeps the caller's ``None`` / ``""`` distinction — ``auth_sent``
    below is ``token is not None``, exactly the rule the token-only path used
    before sessions existed, so no existing message or exit class moves.
    """

    token: str | None = None
    session: SessionCredential | None = None

    @property
    def auth_sent(self) -> bool:
        return self.token is not None or self.session is not None

    @property
    def kind(self) -> str:
        """``"session"``, ``"token"`` or ``"none"`` — the word a message needs.

        Named, not printed: a refusal that says "the Bearer token sent is not
        accepted" while a session cookie was sent is the kind of wrong message
        that sends an operator looking at the wrong credential.
        """
        if self.session is not None:
            return "session"
        if self.token:
            return "token"
        return "none"


def _resolve_credential(token: str | None) -> Credential:
    """An explicit ``token`` argument wins; otherwise the environment decides.

    A configured session file replaces the bearer entirely rather than joining
    it, for the reason in :class:`Credential`. Unsetting ``SWARM_SESSION_FILE``
    is therefore the complete, reversible way back to token-only behaviour.

    A file that cannot be used is reported as a :class:`SwarmApiError` rather
    than a ``ValueError``: the sentence in ``SessionFileError`` is already the
    actionable one, and the CLI's documented exit classes only exist for its own
    error type. It is **not** downgraded to "no credential" — degrading would
    send the request as the token principal, which is the accident this mode
    exists to prevent.
    """
    if token is not None:
        return Credential(token=token)
    try:
        session = load_session_credential()
    except SessionFileError as exc:
        raise SwarmApiError(str(exc)) from exc
    if session is not None:
        return Credential(session=session)
    return Credential(token=resolve_token())


def active_credential() -> Credential:
    """The credential this invocation would use, for messages about refusals.

    A CLI resource needs this only to word its refusal correctly — "your session
    was refused" versus "no credential was sent" — so it validates the file on
    the error path and nowhere else. It is the same resolution every request
    performs; nothing is cached across processes.
    """
    try:
        return _resolve_credential(None)
    except SessionFileError:
        # An unusable file is reported by the request that tried to use it. This
        # accessor must not become a second, quieter report of the same fault.
        return Credential()


def is_rail_seat(row: dict[str, Any]) -> bool:
    """Match ``webui/frontend/src/lib/railSeats.ts`` ``isRailSeat``."""
    kind = str(row.get("kind") or "").strip().lower()
    if kind in {"cli", "herdr", "api"}:
        return True
    return row.get("rail") is True


# Wave 1b: the rail groups seats under the four user-facing kind sections
# (README "Kinds lock" / ADR-006). Teams are a Blueprint subtype and Herdr is
# a Remote implementation (README "Team = Blueprint subtype"; ADR-011), so
# their seats classify into Blueprint / Remote rather than extra headings.
RAIL_KIND_SECTIONS: tuple[str, ...] = ("CLI", "API", "Blueprint", "Remote")

_RAIL_SECTION_BY_KIND = {
    "cli": "CLI",
    "api": "API",
    "blueprint": "Blueprint",
    "team": "Blueprint",
    "remote": "Remote",
    "herdr": "Remote",
}


def rail_section(kind: str) -> str:
    """Map a seat ``kind`` to its rail kind-section heading (Wave 1b)."""
    return _RAIL_SECTION_BY_KIND.get((kind or "").strip().lower(), "Blueprint")


def sectioned_seats(
    seats: list[RailSeat],
) -> list[tuple[str, list[RailSeat]]]:
    """Group seats into the four kind sections; empty sections are omitted."""
    buckets: dict[str, list[RailSeat]] = {}
    for seat in seats:
        buckets.setdefault(rail_section(seat.kind), []).append(seat)
    return [
        (label, buckets[label])
        for label in RAIL_KIND_SECTIONS
        if label in buckets
    ]


def _headers(token: str | None) -> dict[str, str]:
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def _url(base: str, path: str) -> str:
    return urljoin(base.rstrip("/") + "/", path.lstrip("/"))


def _display_url(url: str) -> str:
    """The URL as it is safe to print: inline credentials are dropped.

    ``--base-url`` / ``SWARM_API_BASE`` may legitimately carry
    ``user:pass@``, and every message in this module quotes the origin back so
    an operator can see which server answered or refused. That echo is the one
    place such a value would otherwise land in a terminal scrollback and in any
    transcript pasted from it, so it is stripped here — in the single helper
    every message goes through — rather than at each call site.
    """
    parts = urlsplit(url)
    if "@" not in parts.netloc:
        return url
    return urlunsplit(
        (parts.scheme, parts.netloc.rsplit("@", 1)[-1], parts.path, parts.query, parts.fragment)
    )


def _transport_error_message(url: str, exc: httpx.HTTPError) -> str:
    """Wave 1c: name the failure and how to point the TUI elsewhere."""
    return (
        f"API unreachable at {_display_url(url)}: {exc}. "
        "Is the swarm-api running there? If not, set SWARM_API_BASE "
        f"(default {DEFAULT_BASE_URL})."
    )


def _request(getter: GETTER, url: str, headers: dict[str, str]) -> httpx.Response:
    try:
        return getter(url, headers)
    except httpx.HTTPError as exc:
        raise SwarmApiError(_transport_error_message(url, exc)) from exc


def _auth_failure_message(status: int, auth_sent: bool) -> str:
    """Wave 1c: 401/403 named, and the cause told apart — no token vs rejected.

    Env-var **names** only; a raw token is never echoed back to the terminal.
    """
    if auth_sent:
        return (
            f"API auth failed ({status}) \u2014 the Bearer token sent is not "
            "accepted by the swarm-api. Set API_AUTH_TOKEN or SWARM_API_KEY to "
            "a token the API accepts (env-var names only)."
        )
    return (
        f"API auth required ({status}) \u2014 the swarm-api has auth enabled but this "
        "shell sets no API_AUTH_TOKEN / SWARM_API_KEY (env-var names only)."
    )


def _credential_failure_message(status: int, credential: Credential) -> str:
    """The refusal, worded for the credential that was actually sent.

    Token-only callers get :func:`_auth_failure_message` byte-identically — the
    default keeps every existing message and exit class where it was. A session
    caller gets its own sentence, because the actionable cause is different in
    every one of its parts: the cookie may be expired, revoked, or exported for
    another origin, and none of those is fixed by changing an API token.
    """
    if credential.session is None:
        return _auth_failure_message(status, credential.auth_sent)
    return (
        f"API auth failed ({status}) \u2014 the browser session named by "
        f"{SESSION_FILE_ENV} ({credential.session.source}) was not accepted. It "
        "is expired, was signed out, or was exported for a different origin. "
        "Sign in again and re-export the session (docs/AUTH.md, 'A CLI session "
        f"credential'); unset {SESSION_FILE_ENV} to go back to the "
        "static-token credential."
    )


class SessionTransport:
    """Cookie state for one CLI process: origin, cookies, and one CSRF token.

    Three properties live here so no call site can forget one:

    * **Origin scoping.** Every request is checked against the origin the cookie
      was exported from, at the point the ``Cookie`` header is built. A cookie is
      a credential for one deployment; a redirect or a re-pointed ``--base-url``
      must not carry it to another.
    * **No redirect following.** A cookie client that followed a 302 would either
      re-present the credential to the redirect target or silently accept an
      unauthenticated answer. The refusal is a real error, not a hop.
    * **CSRF only where Django requires it.** Safe methods carry no token and no
      Referer; unsafe methods carry both, exactly as the browser does.
    """

    def __init__(self, credential: Credential, base: str, timeout: float) -> None:
        self._credential = credential
        self._session = credential.session
        assert self._session is not None  # only ever built for a session credential
        self._origin = normalise_origin(base)
        self._timeout = timeout
        self._cookies = dict(self._session.cookies)
        self._csrf = self._session.csrf_token
        # Bound once, here, before any request is built: a file exported from one
        # deployment must not be usable against another by pointing ``--base-url``
        # somewhere new. Refusing at construction keeps the failure free of the
        # extra CSRF round trip a later check would have already spent.
        if not same_origin(self._session.origin, self._origin):
            raise SwarmApiError(
                f"refusing to use the session exported for "
                f"{self._session.origin}: this process is talking to "
                f"{self._origin or '(an unparseable origin)'}. A session "
                "credential is bound to the origin it was exported from; point "
                f"SWARM_API_BASE at {self._session.origin}, or export a session "
                "for the origin you are using."
            )

    @property
    def origin(self) -> str:
        return self._origin

    def headers(self, method: str, url: str) -> dict[str, str]:
        """The header set for one request, CSRF included only when required."""
        self._require_origin(url)
        if method.upper() in SAFE_METHODS:
            return {"Accept": "application/json", "Cookie": self._cookie_header()}
        # The token is obtained *before* the cookie header is built: Django
        # compares the header against the cookie's secret, so a write carrying
        # ``X-CSRFToken`` without a ``csrftoken`` cookie is refused as
        # "CSRF cookie not set" no matter how correct the token is.
        token = self.csrf_token()
        headers = {"Accept": "application/json", "Cookie": self._cookie_header()}
        headers["X-CSRFToken"] = token
        # Django checks the Referer for an unsafe request and refuses when it is
        # missing over HTTPS. The browser always sends it, so the CLI does too:
        # a value equal to the request's own origin is what the check compares.
        headers["Referer"] = f"{self._origin}/"
        return headers

    def _cookie_header(self) -> str:
        return "; ".join(f"{name}={value}" for name, value in self._cookies.items())

    def _require_origin(self, url: str) -> None:
        """Refuse to present this cookie to any request outside the selected origin.

        The file's own origin was checked once at construction; this is the
        per-request half, because a request URL is assembled from a path and a
        base and a mistake in either would otherwise be caught by the server
        rather than here.
        """
        target = normalise_origin(url)
        if target and same_origin(target, self._origin):
            return
        where = target or "(an unparseable origin)"
        raise SwarmApiError(
            f"refusing to send the session cookie to {where}: it was exported "
            f"for {self._session.origin} and this process is talking to "
            f"{self._origin}. A session credential is never presented at "
            "another origin, and a redirect is never followed to reach one."
        )

    def csrf_token(self) -> str:
        """The CSRF token for an unsafe request, obtained once per operation.

        The exported cookie is used when the file carries one. Otherwise the
        token is read from the canonical endpoint's ``Set-Cookie``, which is the
        same request the WebUI makes. It is then reused for the rest of this
        client operation because Django's cookie value is stable for the life of
        the session; a rejected write therefore surfaces as a 403 about the
        *write*, not as a second failure to obtain a token. The cache is per
        operation rather than per process: a long-lived ``--wait`` must be able
        to notice a rotated cookie instead of reusing a stale one forever.
        """
        if self._csrf:
            return self._csrf
        token = _fetch_csrf_token(self._origin, self._cookie_header(), self._timeout)
        if not token:
            raise SwarmApiError(
                f"could not obtain a CSRF token from {self._origin}"
                f"{CSRF_COOKIE_PATH}; Django refused to set one for this "
                "session. A write cannot be made without it — see "
                "docs/AUTH.md, 'A CLI session credential'."
            )
        self._csrf = token
        self._cookies[CSRF_COOKIE] = token
        return token


def _set_cookie(response: httpx.Response, name: str) -> str | None:
    """One cookie value from the response's ``Set-Cookie`` headers, or ``None``.

    Parsed from the headers rather than read off ``response.cookies`` because the
    jar needs a request to scope against, and a refusal to read the header would
    be a refusal to report a CSRF token the server plainly sent.
    """
    jar: SimpleCookie = SimpleCookie()
    for header in response.headers.get_list("set-cookie"):
        try:
            jar.load(header)
        except CookieError:  # pragma: no cover - a malformed header from the server
            continue
    morsel = jar.get(name)
    return morsel.value if morsel is not None else None


def _fetch_csrf_token(origin: str, cookie_header: str, timeout: float) -> str | None:
    """``GET <origin>/login/`` and read the ``csrftoken`` it sets.

    A safe method, so no CSRF token is needed to obtain one. The request carries
    the session cookie (the login page is per-deployment, and the cookie is what
    ties the token to the session) and never a bearer token.
    """
    url = f"{origin.rstrip('/')}{CSRF_COOKIE_PATH}"
    try:
        with httpx.Client(timeout=timeout, follow_redirects=False) as client:
            response = client.get(
                url, headers={"Accept": "text/html", "Cookie": cookie_header}
            )
    except httpx.HTTPError as exc:
        raise SwarmApiError(_transport_error_message(url, exc)) from exc
    value = _set_cookie(response, CSRF_COOKIE)
    return unquote(value) if value else None


def _perform(
    credential: Credential,
    transport: SessionTransport | None,
    method: str,
    url: str,
    headers: dict[str, str],
    *,
    timeout: float,
    body: dict[str, Any] | None = None,
) -> httpx.Response:
    """Send one request carrying the selected credential; never follow a redirect.

    One helper for every session-capable resource so none of them can grow a
    second transport with a second opinion about cookies. ``follow_redirects``
    is stated rather than inherited: httpx defaults it to ``False``, and relying
    on a default to keep a credential off a redirect target is not a property
    anyone can review.
    """
    try:
        with httpx.Client(timeout=timeout, follow_redirects=False) as client:
            if method.upper() in SAFE_METHODS:
                response = client.request(method, url, headers=headers)
            else:
                response = client.request(
                    method, url, json=body if body is not None else {}, headers=headers
                )
    except httpx.HTTPError as exc:
        # Same contract as the plain-GET `_request` below: a transport failure
        # becomes `SwarmApiError`, so a caller that already maps that class to a
        # documented exit code covers this one too. Without this the exception
        # escaped every binding and reached the user as a traceback with exit 1 —
        # measured against a closed port, `os task --agent agy --prompt hi`
        # printed one. "The server could not answer at all" is a class the
        # published exit table already defines, so it must arrive as that class
        # and not as a crash an unattended caller cannot branch on.
        raise SwarmApiError(_transport_error_message(url, exc)) from exc
    if transport is not None and response.status_code in _LOGIN_REDIRECT_STATUSES:
        raise SwarmApiStatusError(
            f"{method} {_display_url(url)} answered {response.status_code}: the "
            f"session was not accepted for {transport.origin}. A cookie client "
            "never follows a redirect, so the credential was not re-presented "
            "to the redirect target.",
            status=response.status_code,
        )
    return response


def _transport_for(
    credential: Credential, base: str, timeout: float
) -> SessionTransport | None:
    """The session transport for this credential, or ``None`` for token-only."""
    if credential.session is None:
        return None
    return SessionTransport(credential, base, timeout)


def _request_headers(
    credential: Credential,
    transport: SessionTransport | None,
    method: str,
    url: str,
) -> dict[str, str]:
    """Headers for one request: the session's, or the token's.

    The two branches are the whole reason :class:`Credential` refuses to hold
    both. A token request keeps exactly the headers it always sent, so every
    existing refusal message and exit class is unchanged.
    """
    if transport is not None:
        return transport.headers(method, url)
    return _headers(credential.token)


def _describe_credential() -> str:
    """``"a browser session cookie"`` / ``"a static API token"`` / ``"nothing"``.

    For the one sentence a resource appends to a 401/403 so the operator knows
    which credential to go and fix. Env-var **names** only, never a value.
    """
    kind = active_credential().kind
    return {
        "session": f"the browser session named by {SESSION_FILE_ENV}",
        "token": "the static API token in the environment",
    }.get(kind, "no credential")


def _json_object(
    response: httpx.Response, url: str, *, auth_sent: bool, credential: Credential | None = None
) -> dict[str, Any]:
    if response.status_code in {401, 403}:
        message = (
            _credential_failure_message(response.status_code, credential)
            if credential is not None
            else _auth_failure_message(response.status_code, auth_sent)
        )
        raise SwarmApiStatusError(f"{message} at {url}", status=response.status_code)
    if response.status_code >= 400:
        raise SwarmApiStatusError(
            f"API error {response.status_code} at {url}",
            status=response.status_code,
        )
    try:
        payload = response.json()
    except ValueError as exc:
        raise SwarmApiError(f"API returned non-JSON at {url}") from exc
    if not isinstance(payload, dict):
        raise SwarmApiError(f"API returned a non-object at {url}")
    return payload


def _optional_json(
    getter: GETTER,
    url: str,
    headers: dict[str, str],
    *,
    auth_sent: bool,
    credential: Credential | None = None,
) -> dict[str, Any] | None:
    """Secondary catalogs may 404; transport / auth failures stay fatal."""
    try:
        response = getter(url, headers)
    except httpx.HTTPError as exc:
        raise SwarmApiError(_transport_error_message(url, exc)) from exc
    if response.status_code == 404:
        return None
    return _json_object(response, url, auth_sent=auth_sent, credential=credential)


def _seats_from_blueprints(payload: dict[str, Any]) -> list[RailSeat]:
    seats: list[RailSeat] = []
    for row in payload.get("data") or []:
        if not isinstance(row, dict) or not is_rail_seat(row):
            continue
        seat_id = str(row.get("id") or "").strip()
        if not seat_id:
            continue
        name = str(row.get("name") or seat_id).strip() or seat_id
        kind = str(row.get("kind") or "blueprint").strip() or "blueprint"
        seats.append(RailSeat(id=seat_id, name=name, kind=kind, source="blueprints"))
    return seats


def _seats_from_cli_agents(payload: dict[str, Any]) -> list[RailSeat]:
    seats: list[RailSeat] = []
    for row in payload.get("rail") or []:
        if not isinstance(row, dict):
            continue
        seat_id = str(row.get("id") or "").strip()
        if not seat_id:
            continue
        name = str(row.get("name") or seat_id).strip() or seat_id
        kind = str(row.get("kind") or "cli").strip() or "cli"
        seats.append(RailSeat(id=seat_id, name=name, kind=kind, source="cli-agents"))
    return seats


def _remote_seat_id(catalog_id: str) -> str:
    """SPA rail id ``remote:<catalog-id>`` (``remoteHideId`` / GET /chat/thread/)."""
    raw = catalog_id
    if raw.startswith("remote:"):
        raw = raw[len("remote:") :]
    elif raw.startswith("remote-"):
        raw = raw[len("remote-") :]
    return f"remote:{raw}"


def _seats_from_remotes(payload: dict[str, Any]) -> list[RailSeat]:
    seats: list[RailSeat] = []
    # SPA Settings / rail use ``configured`` (opt-in). ``data`` includes defaults.
    for row in payload.get("configured") or []:
        if not isinstance(row, dict):
            continue
        catalog_id = str(row.get("id") or "").strip()
        if not catalog_id:
            continue
        name = str(row.get("title") or row.get("label") or catalog_id).strip() or catalog_id
        seats.append(
            RailSeat(id=_remote_seat_id(catalog_id), name=name, kind="remote", source="remotes")
        )
    return seats


def _seats_from_team_rosters(payload: dict[str, Any]) -> list[RailSeat]:
    """Each saved roster is one team seat, namespaced ``team:<id>`` (SPA rail id).

    Nested teams (a roster listed as a ``kind=team`` member of another roster)
    are surfaced through their parent, exactly like the SPA rail's root teams.
    """
    rosters = [r for r in payload.get("data") or [] if isinstance(r, dict)]
    child_ids = {
        str(member.get("team_id") or member.get("id") or "").strip()
        for roster in rosters
        for member in roster.get("members") or []
        if isinstance(member, dict) and str(member.get("kind") or "").strip() == "team"
    }
    seats: list[RailSeat] = []
    for roster in rosters:
        roster_id = str(roster.get("id") or "").strip()
        if not roster_id or roster_id in child_ids:
            continue
        name = str(roster.get("name") or roster_id).strip() or roster_id
        seats.append(
            RailSeat(
                id=f"team:{roster_id}",
                name=name,
                kind="team",
                source="team-rosters",
            )
        )
    return seats


def _seats_from_herdr_agents(payload: dict[str, Any]) -> list[RailSeat]:
    """Persisted Herdr members become rail seats ``herdr:<name>`` (SPA id)."""
    seats: list[RailSeat] = []
    for row in payload.get("data") or []:
        if not isinstance(row, dict):
            continue
        name = str(row.get("name") or "").strip()
        if not name:
            continue
        seats.append(
            RailSeat(id=f"herdr:{name}", name=name, kind="herdr", source="herdr-agents")
        )
    return seats


def _dedupe(seats: list[RailSeat]) -> list[RailSeat]:
    seen: set[str] = set()
    out: list[RailSeat] = []
    for seat in seats:
        if seat.id in seen:
            continue
        seen.add(seat.id)
        out.append(seat)
    return out


# --- Wave 2a: hydrate one seat's real transcript (GET /chat/thread/) --------


@dataclass(frozen=True)
class ThreadMessage:
    """One stored transcript turn as the SPA would render it."""

    role: str
    content: str
    ts: str | None = None
    edited: bool = False
    message_id: str = ""


@dataclass(frozen=True)
class AgentThread:
    """Hydrated transcript for one rail seat (Wave 2a)."""

    agent_id: str
    conversation_id: str
    messages: list[ThreadMessage]
    kind: str = ""
    editable: bool = False
    session_missing: bool = False


# ``GET /chat/thread/`` is ``@login_required`` (session cookie). Redirects and
# HTML login pages are login-gated; 401/403 JSON are Bearer auth failures.
# Never invent an empty thread for either.
_LOGIN_REDIRECT_STATUSES = frozenset({301, 302, 303, 307})
_AUTH_STATUSES = frozenset({401, 403})
_SESSION_GATED_STATUSES = _LOGIN_REDIRECT_STATUSES | _AUTH_STATUSES


def _login_page(response: httpx.Response) -> bool:
    return "html" in (response.headers.get("content-type") or "").lower()


def _thread_from_payload(payload: dict[str, Any], agent: str) -> AgentThread:
    messages: list[ThreadMessage] = []
    for row in payload.get("messages") or []:
        if not isinstance(row, dict):
            continue
        content = row.get("content")
        if isinstance(content, list):  # parts array — not a v1 transcript row
            content = ""
        ts = row.get("ts") or row.get("timestamp")
        messages.append(
            ThreadMessage(
                role=str(row.get("role") or "").strip(),
                content=str(content or ""),
                ts=str(ts).strip() if ts else None,
                edited=row.get("edited") is True,
                message_id=str(row["reply_link"].get("id") or "") if isinstance(row.get("reply_link"), dict) else "",
            )
        )
    return AgentThread(
        agent_id=str(payload.get("agent_id") or agent),
        conversation_id=str(payload.get("conversation_id") or agent),
        messages=messages,
        kind=str(payload.get("kind") or ""),
        editable=payload.get("editable") is True,
        session_missing=payload.get("session_missing") is True,
    )


def fetch_thread(
    *,
    agent: str,
    conversation_id: str | None = None,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 8.0,
    getter: GETTER | None = None,
) -> AgentThread:
    """Hydrate a seat's real transcript — same endpoint as the SPA (Wave 2a).

    ``GET /chat/thread/?agent=<id>`` plus an optional ``conversation_id`` for a
    specific session (omitted = the server's default thread for the agent). A
    transport failure, an HTTP error, or a session-gated status is
    an explicit ``SwarmApiError`` — a first miss never falls open to a fake
    empty thread. ``GET /chat/thread/`` is ``@login_required``: a Bearer token
    does not authenticate it, so with a token selected this still refuses, and
    with ``SWARM_SESSION_FILE`` set it reads the real thread as that user. The
    refusal sentence says which credential was sent, because "needs a session
    cookie" is only actionable if the reader knows none was offered.
    """
    base = resolve_base_url(base_url)
    credential = _resolve_credential(token)
    transport = _transport_for(credential, base, timeout)
    url = f"{base}/chat/thread/?agent={quote(agent)}"
    if conversation_id:
        url += f"&conversation_id={quote(conversation_id)}"
    headers = _request_headers(credential, transport, "GET", url)

    def default_getter(url: str, hdrs: dict[str, str]) -> httpx.Response:
        return _perform(credential, transport, "GET", url, hdrs, timeout=timeout)

    fetch = getter or default_getter
    try:
        response = fetch(url, headers)
    except httpx.HTTPError as exc:
        raise SwarmApiError(_transport_error_message(url, exc)) from exc
    login_gated = response.status_code in _LOGIN_REDIRECT_STATUSES or (
        _login_page(response) and response.status_code in _AUTH_STATUSES
    )
    if login_gated:
        offered = (
            f"This process sent {credential.session.source} and it was not accepted."
            if credential.session is not None
            else "Bearer sends (Wave 2b) but do not authenticate this endpoint, and "
            "no session cookie was configured."
        )
        raise SwarmApiError(
            "Chat hydrate is login-gated: GET /chat/thread/ needs a browser "
            f"session cookie (status {response.status_code} at {url}). {offered} "
            "Set SWARM_SESSION_FILE to a session exported from a real sign-in "
            "(docs/AUTH.md, 'A CLI session credential'). No fake empty thread is "
            "shown."
        )
    if response.status_code in _AUTH_STATUSES:
        message = (
            _credential_failure_message(response.status_code, credential)
            if credential.session is not None
            else _auth_failure_message(response.status_code, credential.auth_sent)
        )
        raise SwarmApiStatusError(f"{message} at {url}", status=response.status_code)
    if response.status_code >= 400:
        raise SwarmApiStatusError(
            f"API error {response.status_code} at {url}",
            status=response.status_code,
        )
    try:
        payload = response.json()
    except ValueError as exc:
        raise SwarmApiError(f"API returned non-JSON at {url}") from exc
    if not isinstance(payload, dict):
        raise SwarmApiError(f"API returned a non-object at {url}")
    return _thread_from_payload(payload, agent)


# --- Wave 2b: send + stream via POST /v1/chat/completions (REST SSE) --------


def sendable_model(seat: RailSeat) -> str | None:
    """REST ``model`` for a rail seat, else None (honest unsupported).

    ``/v1/chat/completions`` runs **blueprint** seats (the same recipe id the
    WebUI / curl use). CLI-tool, team and remote/Herder rows are not blueprint
    models over REST v1 — those seats send over the SPA websocket
    (Wave 3b skipped), so the TUI reports them as unsupported instead of
    inventing a model.
    """
    if seat.source == "blueprints" and seat.id:
        return seat.id
    return None


def stream_assistant(
    *,
    model: str,
    messages: list[dict[str, str]],
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 120.0,
    poster: POSTER | None = None,
) -> list[str]:
    """POST ``/v1/chat/completions`` (stream) and return all assistant deltas.

    Convenience over :func:`iter_assistant` (single-shot accumulator).
    """
    return list(
        iter_assistant(
            model=model,
            messages=messages,
            base_url=base_url,
            token=token,
            timeout=timeout,
            poster=poster,
        )
    )


def iter_assistant(
    *,
    model: str,
    messages: list[dict[str, str]],
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 120.0,
    poster: POSTER | None = None,
) -> Iterator[str]:
    """Yield assistant deltas as the REST SSE stream arrives (Wave 2c).

    Same Bearer contract as every other REST client (Wave 1c). The POST and
    status checks happen eagerly on call; content is then yielded delta by
    delta from OpenAI ``choices[].delta.content``. A mid-stream ``error``
    event, an HTTP error, a transport failure (including a reset mid-read), or
    a stream that ends without ``[DONE]`` raises ``SwarmApiError`` inside the
    iterator — never a fake local reply.
    """
    base = resolve_base_url(base_url)
    auth = token if token is not None else resolve_token()
    headers = _headers(auth)
    headers["Content-Type"] = "application/json"

    def default_poster(url: str, body: dict[str, Any], hdrs: dict[str, str]) -> httpx.Response:
        with httpx.Client(timeout=timeout) as client:
            return client.post(url, json=body, headers=hdrs)

    post = poster or default_poster
    url = f"{base}/v1/chat/completions"
    body: dict[str, Any] = {"model": model, "messages": messages, "stream": True}
    try:
        response = post(url, body, headers)
    except httpx.HTTPError as exc:
        raise SwarmApiError(_transport_error_message(url, exc)) from exc
    if response.status_code in _SESSION_GATED_STATUSES:
        raise SwarmApiStatusError(
            _auth_failure_message(response.status_code, auth is not None),
            status=response.status_code,
        )
    if response.status_code >= 400:
        raise SwarmApiStatusError(
            f"API error {response.status_code} at {url}",
            status=response.status_code,
        )
    yield from _iter_sse_deltas(response, url)


def _iter_sse_deltas(response: httpx.Response, url: str) -> Iterator[str]:
    """Lazily yield content from a ``text/event-stream`` body."""
    try:
        for line in response.iter_lines():
            line = (line or "").strip()
            if not line.startswith("data:"):
                continue
            data = line[len("data:"):].strip()
            if data == "[DONE]":
                return  # clean end — iterator stops normally
            try:
                event = json.loads(data)
            except ValueError:
                continue  # keepalive / unknown frame
            if not isinstance(event, dict):
                continue
            error = event.get("error")
            if isinstance(error, dict):
                # Any error event is fatal — never keep streaming after it.
                raise SwarmApiError(str(error.get("message") or "stream error"))
            for choice in event.get("choices") or []:
                if not isinstance(choice, dict):
                    continue
                delta = choice.get("delta") or choice.get("message") or {}
                content = delta.get("content")
                if isinstance(content, str) and content:
                    yield content
    except httpx.HTTPError as exc:
        # A reset / read error while streaming is still an honest API-down.
        raise SwarmApiError(_transport_error_message(url, exc)) from exc
    raise SwarmApiError("SSE stream ended without [DONE]")


def list_rail_agents(
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 8.0,
    getter: GETTER | None = None,
) -> list[RailSeat]:
    """List AGENTS-rail seats from the running swarm-api.

    ``GET /v1/blueprints/`` (rail filter) is required. ``/v1/cli-agents/``
    ``.rail``, ``/v1/remotes/`` ``.configured``, ``/v1/team-rosters/`` and
    ``/v1/herdr-agents/`` merge when present (Wave 1b parity with the SPA
    AgentSidebar). Seats dedupe by id; remotes / teams / Herdr keep their
    ``remote:`` / ``team:`` / ``herdr:`` rail ids so a roster never collides
    with a catalog seat of the same name.

    Auth matches the WebUI REST contract (Wave 1c): ``API_AUTH_TOKEN`` or
    ``SWARM_API_KEY`` from the shell becomes ``Authorization: Bearer``. A
    401/403 names the cause (no token set vs token rejected) and never echoes
    the value; a connection failure names the origin and ``SWARM_API_BASE``.
    Empty catalogs stay empty — no agents are ever invented.
    """
    base = resolve_base_url(base_url)
    auth = token if token is not None else resolve_token()
    auth_sent = auth is not None
    headers = _headers(auth)

    def default_getter(url: str, hdrs: dict[str, str]) -> httpx.Response:
        with httpx.Client(timeout=timeout) as client:
            return client.get(url, headers=hdrs)

    fetch = getter or default_getter

    blueprints_url = _url(base, "/v1/blueprints/")
    payload = _json_object(
        _request(fetch, blueprints_url, headers), blueprints_url, auth_sent=auth_sent
    )
    seats = _seats_from_blueprints(payload)

    cli_payload = _optional_json(
        fetch, _url(base, "/v1/cli-agents/"), headers, auth_sent=auth_sent
    )
    if cli_payload is not None:
        seats.extend(_seats_from_cli_agents(cli_payload))

    remotes_payload = _optional_json(
        fetch, _url(base, "/v1/remotes/"), headers, auth_sent=auth_sent
    )
    if remotes_payload is not None:
        seats.extend(_seats_from_remotes(remotes_payload))

    teams_payload = _optional_json(
        fetch, _url(base, "/v1/team-rosters/"), headers, auth_sent=auth_sent
    )
    if teams_payload is not None:
        seats.extend(_seats_from_team_rosters(teams_payload))

    herdr_payload = _optional_json(
        fetch, _url(base, "/v1/herdr-agents/"), headers, auth_sent=auth_sent
    )
    if herdr_payload is not None:
        seats.extend(_seats_from_herdr_agents(herdr_payload))

    # product-modes gating is retired — every seat ships.
    return [seat for seat in _dedupe(seats)]


#: The provider/model connection collection. Named once so the CLI, the tests
#: and the endpoint this reads cannot drift onto three spellings of one path.
LLM_PROFILES_PATH = "/v1/llm-profiles/"


def fetch_llm_profiles(
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 15.0,
    getter: GETTER | None = None,
) -> dict[str, Any]:
    """Read ``GET /v1/llm-profiles/`` — the payload the Settings pane reads.

    One GET over the same origin resolution, bearer resolution and error
    vocabulary as every other call in this module, so an unattended command
    inherits them instead of restating them. There is no second client, no
    second auth path and no second opinion about what a refusal means.

    The returned dict is the server's payload **unchanged** — same keys, same
    rows, same order. A caller that reshaped it here would own a schema the
    endpoint does not publish, and the WebUI and the CLI could then disagree
    about what a connection's last check found. Every row for a *stored*
    connection carries ``health`` (the resolved verdict, from
    :func:`swarm.core.llm_profile_probe.resolve_profile_health`); the catalog
    also lists each profile's model ids as rows of their own, and those have no
    verdict of their own, so ``health`` being present is what identifies a row
    as a connection record.

    Auth and failure text are the shared ones: ``API_AUTH_TOKEN`` /
    ``SWARM_API_KEY`` become ``Authorization: Bearer``, a 401/403 names the
    cause without echoing the value, a connection failure names the origin and
    ``SWARM_API_BASE``, and no response body is ever quoted in a message.
    """
    base = resolve_base_url(base_url)
    credential = _resolve_credential(token)
    transport = _transport_for(credential, base, timeout)
    url = _url(base, LLM_PROFILES_PATH)
    headers = _request_headers(credential, transport, "GET", url)

    def default_getter(target: str, hdrs: dict[str, str]) -> httpx.Response:
        return _perform(credential, transport, "GET", target, hdrs, timeout=timeout)

    return _json_object(
        _request(getter or default_getter, url, headers),
        _display_url(url),
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )


def probe_llm_profile(
    profile_id: str,
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 60.0,
    poster: POSTER | None = None,
) -> dict[str, Any]:
    """POST ``/v1/llm-profiles/test/`` for a *stored* connection and read it back.

    This is the write half of what :func:`fetch_llm_profiles` reads. The server
    resolves the stored record itself, probes it and persists the verdict onto
    that record, so the answer an unattended caller gets back is the same
    ``{state, checked_at, reason}`` the Settings pane will render — the request
    carries the record's **id**, never a base URL, a credential or a model.

    Sending the id rather than the connection is the point, and it is why this
    cannot be a ``config`` command: ``os-cli config`` edits a local
    ``swarm_config.json``, while the verdict lives on the record the *server*
    stores. Two stores, two commands.

    The body carries the id and nothing else. ``action`` is left off so the
    endpoint applies its own default (``llm_profile_probe.ACTION_TEST``) exactly
    as the Settings pane's Test button does: one spelling of "check this
    connection", owned by the server, rather than a second one a client could
    spell differently. Only ``test`` persists a verdict, so a caller cannot ask
    this for a measurement that would assert health.

    The default timeout is longer than a catalog GET because this request can
    wait on the provider itself, not only on the swarm-api.
    """
    base = resolve_base_url(base_url)
    credential = _resolve_credential(token)
    transport = _transport_for(credential, base, timeout)
    url = _url(base, LLM_PROFILE_PROBE_PATH)
    headers = _request_headers(credential, transport, "POST", url)
    headers["Content-Type"] = "application/json"

    def default_poster(
        target: str, payload: dict[str, Any], hdrs: dict[str, str]
    ) -> httpx.Response:
        return _perform(
            credential, transport, "POST", target, hdrs, timeout=timeout, body=payload
        )

    body = {"profile_id": str(profile_id)}

    def do_post(req_url: str, hdrs: dict[str, str]) -> httpx.Response:
        return (poster or default_poster)(req_url, body, hdrs)

    return _api_object(
        _request(do_post, url, headers),
        _display_url(url),
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )


# --- Agent settings -------------------------------------------------------
#
# ``/v1/agents/<agent_id>/settings/`` is the server-owned home of one agent's
# settings, including its default model pair. It is the only place that value
# lives, so this adds the *transport* for it and nothing else: the resolution
# ladder, the validation and the store stay with ``swarm.core.agent_settings``
# and ``swarm.core.agent_model_default``, which own them for the WebUI too.
#
# Spelled once so the CLI, the tests and the endpoint cannot drift onto three
# paths. The trailing slash is the canonical route name (``agent-settings-api``
# in ``swarm/urls.py``); the no-slash twin exists for the SPA and is unused.
AGENT_SETTINGS_PATH = "/v1/agents/{agent_id}/settings/"

#: PATCH body is JSON-serialisable, the same shape POST already takes.
PATCHER = Callable[[str, dict[str, Any], dict[str, str]], httpx.Response]

#: The live probe of a *stored* connection. ``/v1/llm-profiles/test/`` is the
#: only writer of the persisted verdict ``llm_profiles.list`` reads back, so it
#: is the one endpoint in this family that needs a POST. Named once, beside the
#: collection path it belongs to, so the CLI, the tests and the URL conf in
#: ``swarm/urls.py`` cannot drift onto three spellings of one route.
LLM_PROFILE_PROBE_PATH = "/v1/llm-profiles/test/"

#: One stored connection. The *write* half of the family lives at the row path:
#: ``POST`` upserts onto the collection, ``DELETE`` removes the row, and the row
#: id is one percent-encoded segment for the same reason
#: :func:`agent_settings_path` encodes an agent id — a profile id may contain a
#: ``/``, and an unencoded one would address a different resource entirely.
LLM_PROFILE_PATH = "/v1/llm-profiles/{profile_id}/"

#: One authenticated llm-profiles request: ``(url, method, body, headers) ->
#: response``. The *method* is passed to the sender rather than hidden behind one
#: callable per verb, for the reason :data:`ROUTINE_SENDER` states: the property
#: worth pinning is "POST went to the collection and DELETE went to the row", and
#: a per-verb ``poster``/``deleter`` pair would let a client answer a write with
#: GET and still satisfy the type. ``body`` is ``{}`` for a bodyless verb, never
#: ``None``, so a sender can always send JSON.
LLM_PROFILE_SENDER = Callable[[str, str, dict[str, Any], dict[str, str]], httpx.Response]

#: The keys a REST API uses to explain its own refusal, read in this order.
_SERVER_ERROR_KEYS = ("error", "detail", "message")

#: An echoed refusal stays one line: a CLI diagnostic is not a transcript.
_SERVER_EXCERPT_CHARS = 300


def agent_settings_path(agent_id: str) -> str:
    """``/v1/agents/<id>/settings/`` with the id encoded as one path segment.

    Agent ids are not always bare slugs — a row id can be ``chat:<id>`` — so
    the id is percent-encoded as a single segment. An unencoded ``:`` is read as
    a port by some servers and would address the wrong path; a ``/`` in the id
    would address a different resource entirely.
    """
    return AGENT_SETTINGS_PATH.format(agent_id=quote(str(agent_id), safe=""))


def _server_excerpt(response: httpx.Response) -> str:
    """One short line from an API error body, or ``""``.

    Only the keys an API uses to explain a rejection are read, never the whole
    body and never the request headers. A 400 that says *which* field was
    refused is the difference between an actionable diagnostic and a status
    code, and the server's own sentence is the accurate account of it.

    A DRF ``ValidationError`` raised with a list renders as a top-level JSON
    **array** of sentences — ``chat_jobs`` refuses a seat kind that way — so an
    object-only reader turns a refusal that states its own reason into a bare
    status code. The first array element that is a string is used instead.
    """
    payload = _decoded_body(response)
    if isinstance(payload, list):
        for value in payload:
            if isinstance(value, str) and value.strip():
                return " ".join(value.split())[:_SERVER_EXCERPT_CHARS]
        return ""
    if not isinstance(payload, dict):
        return ""
    for key in _SERVER_ERROR_KEYS:
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return " ".join(value.split())[:_SERVER_EXCERPT_CHARS]
    return ""


def _decoded_body(response: httpx.Response) -> object:
    """The response's JSON, or ``None`` when it is not JSON at all."""
    try:
        return response.json()
    except ValueError:
        return None


def _api_object(
    response: httpx.Response,
    url: str,
    *,
    auth_sent: bool,
    credential: Credential | None = None,
) -> dict[str, Any]:
    """A JSON-object payload, or the shared refusal vocabulary plus its reason.

    The status, the wording and the "never quote the token" rule all come from
    :func:`_json_object`, so this adds no second opinion about what a refusal
    means. What it adds is the server's own sentence, appended afterwards: the
    settings and routines resources answer a refusal with ``{"error": ...}``
    naming the field they refused, and an unattended caller cannot act on a bare
    status code.
    """
    try:
        return _json_object(response, url, auth_sent=auth_sent, credential=credential)
    except (SwarmApiError, SwarmApiStatusError) as exc:
        excerpt = _server_excerpt(response)
        if isinstance(exc, SwarmApiStatusError) and excerpt:
            raise SwarmApiStatusError(
                f"{exc} — server said: {excerpt}", status=exc.status
            ) from exc
        raise


def llm_profile_path(profile_id: str) -> str:
    """``/v1/llm-profiles/<id>/`` with the id encoded as one path segment."""
    return LLM_PROFILE_PATH.format(profile_id=quote(str(profile_id), safe=""))


def _llm_profile_request(
    method: str,
    path: str,
    *,
    base_url: str | None,
    token: str | None,
    timeout: float,
    body: dict[str, Any] | None = None,
    sender: LLM_PROFILE_SENDER | None = None,
) -> tuple[httpx.Response, str, Credential]:
    """Send one llm-profiles request.

    Returns the response, the URL as it is safe to print (inline credentials
    stripped by :func:`_display_url`), and the credential that was presented —
    the three things every caller below needs in order to report a refusal
    honestly. Same shape, and the same credential resolution, as
    :func:`_routine_request`: one credential for one request, chosen by
    :func:`_resolve_credential`, so a session file reaches this family on exactly
    the terms it reaches preferences and routines rather than through a second
    opinion that only knew about the bearer token.
    """
    base = resolve_base_url(base_url)
    credential = _resolve_credential(token)
    transport = _transport_for(credential, base, timeout)
    url = _url(base, path)
    headers = _request_headers(credential, transport, method, url)
    headers["Content-Type"] = "application/json"

    def default_send(
        target: str, verb: str, payload: dict[str, Any], hdrs: dict[str, str]
    ) -> httpx.Response:
        return _perform(
            credential, transport, verb, target, hdrs, timeout=timeout, body=payload
        )

    send = sender or default_send
    payload = body if body is not None else {}

    def do(req_url: str, hdrs: dict[str, str]) -> httpx.Response:
        return send(req_url, method, payload, hdrs)

    return _request(do, url, headers), _display_url(url), credential


def upsert_llm_profile(
    body: dict[str, Any],
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 15.0,
    sender: LLM_PROFILE_SENDER | None = None,
) -> dict[str, Any]:
    """``POST /v1/llm-profiles/`` — create or change one stored connection.

    One request, and it is the *server's* upsert, so ``create`` and ``update``
    are the same call: the record is addressed by its ``id`` in the body and the
    endpoint decides whether that names something new. ``body`` is sent verbatim.

    Nothing is validated here and nothing is merged here. The record's owner is
    :func:`swarm.core.llm_task_routing.persist_named_llm_profile`, which already
    carries a stored credential reference and connection field forward when a
    spec omits it, refuses an internally or externally contradictory record with
    a ``code``, and answers **409** when the write would claim a model id another
    connection already publishes. A client that pre-checked any of that would be
    a second validator racing the one that has the whole config in hand, and it
    could only be less accurate.

    The answered payload is the endpoint's own ``_payload()`` — the whole
    collection as it stands *after* the write, plus ``persisted_to`` — which is
    what makes ``create``/``update`` followed by ``list`` a real round trip
    instead of an echo of what was asked for.
    """
    response, url, credential = _llm_profile_request(
        "POST",
        LLM_PROFILES_PATH,
        base_url=base_url,
        token=token,
        timeout=timeout,
        body=body,
        sender=sender,
    )
    return _api_object(
        response,
        url,
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )


def delete_llm_profile(
    profile_id: str,
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 15.0,
    sender: LLM_PROFILE_SENDER | None = None,
) -> dict[str, Any]:
    """``DELETE /v1/llm-profiles/<id>/`` — remove one stored connection.

    Irreversible, and the server enforces the one guard that matters before it
    does anything: a record something still names answers **409** with the list
    of dependents and deletes nothing. That refusal is surfaced with the
    server's own sentence — a client that hid it would tell a script the
    connection is gone while the default model still points at it.

    A record that is not there is **not** silently ignored: the 404 reaches the
    caller with its status, so "removed" and "was never there" stay distinct.
    """
    response, url, credential = _llm_profile_request(
        "DELETE",
        llm_profile_path(profile_id),
        base_url=base_url,
        token=token,
        timeout=timeout,
        sender=sender,
    )
    return _api_object(
        response,
        url,
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )


def fetch_agent_settings(
    agent_id: str,
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 15.0,
    getter: GETTER | None = None,
) -> dict[str, Any]:
    """Read ``GET /v1/agents/<id>/settings/`` — the Edit Agent surface's read.

    One GET over the same origin resolution, bearer and failure vocabulary as
    every other call in this module. The returned dict is the server's payload
    **unchanged**, including ``default_model_resolution``: that object is
    :meth:`AgentModelResolution.public_dict`, so "which rung answered" is the
    server's statement and not a second answer computed here.
    """
    base = resolve_base_url(base_url)
    auth = token if token is not None else resolve_token()
    headers = _headers(auth)

    def default_getter(url: str, hdrs: dict[str, str]) -> httpx.Response:
        with httpx.Client(timeout=timeout) as client:
            return client.get(url, headers=hdrs)

    url = _url(base, agent_settings_path(agent_id))
    return _api_object(
        _request(getter or default_getter, url, headers),
        _display_url(url),
        auth_sent=auth is not None,
    )


def patch_agent_settings(
    agent_id: str,
    body: dict[str, Any],
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 15.0,
    patcher: PATCHER | None = None,
) -> dict[str, Any]:
    """Write ``PATCH /v1/agents/<id>/settings/`` — the merge the WebUI also does.

    ``body`` is sent verbatim as JSON. The endpoint merges only the keys it
    carries into the stored row, so this never needs to read the row first and
    never needs to send one — and a read-then-write here would be a lost update
    waiting for a second writer.

    Nothing is validated before the send, on purpose. The pair is validated by
    ``swarm.core.agent_settings`` against the *merged* row, which is the only
    place that can know what the other half currently holds; a check in the CLI
    could only disagree with it, and disagreeing about validation is how a
    half-set default gets stored.

    The answered payload is the row as stored **after** the merge, which is what
    makes ``update`` followed by ``show`` a real round trip rather than an echo
    of what was asked for.
    """
    base = resolve_base_url(base_url)
    auth = token if token is not None else resolve_token()
    headers = _headers(auth)
    headers["Content-Type"] = "application/json"

    def default_patcher(
        url: str, payload: dict[str, Any], hdrs: dict[str, str]
    ) -> httpx.Response:
        with httpx.Client(timeout=timeout) as client:
            return client.patch(url, json=payload, headers=hdrs)

    send = patcher or default_patcher

    def do_patch(req_url: str, hdrs: dict[str, str]) -> httpx.Response:
        return send(req_url, body, hdrs)

    url = _url(base, agent_settings_path(agent_id))
    return _api_object(
        _request(do_patch, url, headers),
        _display_url(url),
        auth_sent=auth is not None,
    )


# --- REQ-80 agent-scoped routines -------------------------------------------------
#
# One client seam for the four verbs this resource uses. The *method* is passed
# to the sender rather than hidden behind one callable per verb, because the
# property a test needs to pin is "PATCH went to the row path and DELETE went to
# the same row path" — a per-verb ``patcher``/``deleter`` pair would let a client
# answer a write with GET and still satisfy the type.
ROUTINES_PATH = "/v1/agents/{agent_id}/routines/"
ROUTINE_PATH = "/v1/agents/{agent_id}/routines/{routine_id}/"

#: One authenticated routines request: ``(url, method, body, headers) ->
#: response``. ``body`` is ``{}`` for the bodyless verbs, never ``None``, so a
#: sender can always send JSON.
ROUTINE_SENDER = Callable[[str, str, dict[str, Any], dict[str, str]], httpx.Response]


def routines_path(agent_id: str) -> str:
    """``/v1/agents/<id>/routines/`` with the id encoded as one path segment.

    Same reason as :func:`agent_settings_path`: a seat id can be ``chat:<id>``,
    and an unencoded ``:`` is read as a port by some servers.
    """
    return ROUTINES_PATH.format(agent_id=quote(str(agent_id), safe=""))


def routine_path(agent_id: str, routine_id: str) -> str:
    """``/v1/agents/<id>/routines/<routine_id>/``, both segments encoded."""
    return ROUTINE_PATH.format(
        agent_id=quote(str(agent_id), safe=""),
        routine_id=quote(str(routine_id), safe=""),
    )


def routine_test_run_path(agent_id: str, routine_id: str) -> str:
    """``.../<id>/test-run/`` — the DRY run.

    ``core.routines.dry_run_preview`` is side-effect free by construction: it
    does not call ``run_instruction``, append history, or dispatch a live job.
    That is what makes this the operation an unattended caller may reach for when
    it wants to know whether a routine would fire.
    """
    return f"{routine_path(agent_id, routine_id)}test-run/"


def routine_run_now_path(agent_id: str, routine_id: str) -> str:
    """``.../<id>/run-now/`` — the LIVE fire, which spends a real turn.

    Named apart from :func:`routine_test_run_path` on purpose. The two are one
    path segment apart and differ in every way that matters to a script: one
    appends no history and costs nothing, the other runs the instruction as the
    seat and records the outcome.
    """
    return f"{routine_path(agent_id, routine_id)}run-now/"


def _routine_request(
    method: str,
    path: str,
    *,
    base_url: str | None,
    token: str | None,
    timeout: float,
    body: dict[str, Any] | None = None,
    sender: ROUTINE_SENDER | None = None,
) -> tuple[httpx.Response, str, Credential]:
    """Send one routines request.

    Returns the response, the URL as it is safe to print (inline credentials
    stripped by :func:`_display_url`), and the credential that was presented —
    the three things every caller below needs in order to report a refusal
    honestly.
    """
    base = resolve_base_url(base_url)
    credential = _resolve_credential(token)
    transport = _transport_for(credential, base, timeout)
    url = _url(base, path)
    headers = _request_headers(credential, transport, method, url)
    headers["Content-Type"] = "application/json"

    def default_send(
        url: str, verb: str, payload: dict[str, Any], hdrs: dict[str, str]
    ) -> httpx.Response:
        return _perform(credential, transport, verb, url, hdrs, timeout=timeout, body=payload)

    send = sender or default_send
    payload = body if body is not None else {}

    def do(req_url: str, hdrs: dict[str, str]) -> httpx.Response:
        return send(req_url, method, payload, hdrs)

    return _request(do, url, headers), _display_url(url), credential


def _accepted(response: httpx.Response, url: str, *, auth_sent: bool) -> None:
    """Accept a bodyless success, or raise the same refusals every other call does.

    ``DELETE /v1/agents/<id>/routines/<rid>/`` answers **204 with no body**, so
    there is nothing to parse — but a 404 ("Routine not found.") and a 403 must
    still reach the caller with the server's own sentence, or ``delete`` could
    not tell "gone" from "refused". The status vocabulary is therefore the one
    :func:`_json_object` already owns, reached without its body requirement.
    """
    if response.status_code in {401, 403}:
        raise SwarmApiStatusError(
            f"{_auth_failure_message(response.status_code, auth_sent)} at {url}",
            status=response.status_code,
        )
    if response.status_code >= 400:
        message = f"API error {response.status_code} at {url}"
        excerpt = _server_excerpt(response)
        if excerpt:
            message = f"{message} — server said: {excerpt}"
        raise SwarmApiStatusError(message, status=response.status_code)


def fetch_routines(
    agent_id: str,
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 15.0,
    sender: ROUTINE_SENDER | None = None,
) -> dict[str, Any]:
    """``GET /v1/agents/<id>/routines/`` — one seat's routines.

    The payload is returned **unchanged**, including the collection wrapper
    ``{"object", "agent_id", "routines"}`` and each row's ``when_to_run``
    sentence. A caller that reshaped it would own a second schema, and the WebUI
    and the CLI could then disagree about when a routine fires.
    """
    response, url, credential = _routine_request(
        "GET",
        routines_path(agent_id),
        base_url=base_url,
        token=token,
        timeout=timeout,
        sender=sender,
    )
    return _api_object(
        response,
        url,
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )


def fetch_routine(
    agent_id: str,
    routine_id: str,
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 15.0,
    sender: ROUTINE_SENDER | None = None,
) -> dict[str, Any]:
    """``GET /v1/agents/<id>/routines/<rid>/`` — one stored routine."""
    response, url, credential = _routine_request(
        "GET",
        routine_path(agent_id, routine_id),
        base_url=base_url,
        token=token,
        timeout=timeout,
        sender=sender,
    )
    return _api_object(
        response,
        url,
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )


def create_routine(
    agent_id: str,
    body: dict[str, Any],
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 15.0,
    sender: ROUTINE_SENDER | None = None,
) -> dict[str, Any]:
    """``POST /v1/agents/<id>/routines/`` — create, returning the stored row.

    ``body`` is sent verbatim. Nothing is validated here: ``core.routines``
    validates against the store, and it answers **409** carrying the existing
    routine's id when the same name/instruction/trigger is already there. A
    client that pre-checked for duplicates would race the store and could only
    be less accurate than it, so the 409 is surfaced rather than hidden.
    """
    response, url, credential = _routine_request(
        "POST",
        routines_path(agent_id),
        base_url=base_url,
        token=token,
        timeout=timeout,
        body=body,
        sender=sender,
    )
    return _api_object(
        response,
        url,
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )


def patch_routine(
    agent_id: str,
    routine_id: str,
    body: dict[str, Any],
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 15.0,
    sender: ROUTINE_SENDER | None = None,
) -> dict[str, Any]:
    """``PATCH /v1/agents/<id>/routines/<rid>/`` — the row as stored *after* the merge.

    A per-field merge, not a replace, so sending one field cannot clear another.
    ``core.routines._apply_routine_patch`` answers **400** for any field outside
    its whitelist — ``agent_id`` among them — which is what keeps a saved
    routine's seat server-owned rather than a field a client can quietly move.
    """
    response, url, credential = _routine_request(
        "PATCH",
        routine_path(agent_id, routine_id),
        base_url=base_url,
        token=token,
        timeout=timeout,
        body=body,
        sender=sender,
    )
    return _api_object(
        response,
        url,
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )


def delete_routine(
    agent_id: str,
    routine_id: str,
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 15.0,
    sender: ROUTINE_SENDER | None = None,
) -> None:
    """``DELETE /v1/agents/<id>/routines/<rid>/`` — remove the row.

    Returns ``None`` because the endpoint answers ``204 No Content``. A 404 is
    raised, not swallowed: "already gone" and "never existed" are different
    answers to an operator's question, and this call is where the CLI can tell
    them apart.
    """
    response, url, credential = _routine_request(
        "DELETE",
        routine_path(agent_id, routine_id),
        base_url=base_url,
        token=token,
        timeout=timeout,
        sender=sender,
    )
    _accepted(response, url, auth_sent=credential.auth_sent)


def test_run_routine(
    agent_id: str,
    routine_id: str,
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 15.0,
    sender: ROUTINE_SENDER | None = None,
) -> dict[str, Any]:
    """``POST .../<id>/test-run/`` — the dry run: trigger match + prompt, no effects.

    The answered payload is the stored routine plus ``preview`` and
    ``dry_run: true``, exactly as ``views.routines_api.AgentRoutineTestRunAPIView``
    composes it, so ``preview.side_effects`` stays the server's own statement
    about what did not happen.
    """
    response, url, credential = _routine_request(
        "POST",
        routine_test_run_path(agent_id, routine_id),
        base_url=base_url,
        token=token,
        timeout=timeout,
        sender=sender,
    )
    return _api_object(
        response,
        url,
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )


def run_now_routine(
    agent_id: str,
    routine_id: str,
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 60.0,
    sender: ROUTINE_SENDER | None = None,
) -> dict[str, Any]:
    """``POST .../<id>/run-now/`` — the LIVE fire. Spends a real model turn.

    Separate from :func:`test_run_routine` because a caller must never be able to
    reach one while believing it reached the other: this one runs the instruction
    as the seat and appends history. The default timeout is longer because it can
    wait on the seat, not only on the swarm-api.
    """
    response, url, credential = _routine_request(
        "POST",
        routine_run_now_path(agent_id, routine_id),
        base_url=base_url,
        token=token,
        timeout=timeout,
        sender=sender,
    )
    return _api_object(
        response,
        url,
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )


CHAT_JOBS_PATH = "/v1/chat/jobs/"


CHAT_COMPLETIONS_PATH = "/v1/chat/completions"


def create_chat_completion(
    body: dict[str, Any],
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 120.0,
) -> dict[str, Any]:
    """``POST /v1/chat/completions`` **non-streaming** — one completed answer.

    The streaming sibling is :func:`iter_assistant`, which the TUI pane uses and
    which cannot report ``finish_reason``/``system_fingerprint`` because an SSE
    body carries neither in a form the caller can rely on. One-shot automation
    needs both, so this posts ``stream: false`` and returns the server's
    ``chat.completion`` object verbatim.

    Two things it deliberately does **not** do:

    * it does not send ``background``. ``/v1/chat/completions`` answers a
      ``background: true`` request with ``202`` and ``choices: []`` plus a
      ``poll_url`` — an *acceptance*, not an answer. A client that treated that
      shape as a completion would print an empty message with a success exit,
      so acceptance handling belongs to the caller that asked for it
      (:mod:`swarm.cli.task`), not to a helper named "completion".
    * it does not translate a refusal into text. A ``>=400`` raises the shared
      :class:`SwarmApiStatusError` with the server's own sentence appended, the
      same as every other binding here, so the caller can map it to a published
      exit class instead of parsing a message.
    """
    payload = dict(body)
    payload["stream"] = False
    base = resolve_base_url(base_url)
    credential = _resolve_credential(token)
    transport = _transport_for(credential, base, timeout)
    url = _url(base, CHAT_COMPLETIONS_PATH)
    display = _display_url(url)
    headers = _request_headers(credential, transport, "POST", url)
    headers["Content-Type"] = "application/json"
    response = _perform(
        credential, transport, "POST", url, headers, timeout=timeout, body=payload
    )
    return _api_object(
        response,
        display,
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )


def chat_job_path(job_id: str) -> str:
    """``/v1/chat/jobs/<uuid>/`` — one stored receipt."""
    return f"{CHAT_JOBS_PATH}{job_id}/"


def chat_job_cancel_path(job_id: str) -> str:
    """``/v1/chat/jobs/<uuid>/cancel/`` — request a stop, never confirm one.

    Named apart from :func:`chat_job_path` on purpose: the two are one path
    segment apart and differ in every way that matters to a script. This one
    records that a stop was *asked for*; only the receipt's own ``status``
    says whether the worker stopped.
    """
    return f"{chat_job_path(job_id)}cancel/"


def _chat_job_request(
    method: str,
    path: str,
    *,
    base_url: str | None,
    token: str | None,
    timeout: float,
    query: dict[str, str] | None = None,
    body: dict[str, Any] | None = None,
) -> tuple[httpx.Response, str, bool]:
    """Send one chat-job request.

    Returns the response, the URL as it is safe to print (inline credentials
    stripped by :func:`_display_url`) and whether a credential was sent — the
    three things each caller below needs in order to report a refusal honestly.
    Identity and status vocabulary are the shared ones: this adds no second
    transport for the chat-job endpoints.
    """
    base = resolve_base_url(base_url)
    credential = _resolve_credential(token)
    transport = _transport_for(credential, base, timeout)
    url = _url(base, path)
    if query:
        # urlencode, never a dict repr: the printed origin is what a script and a
        # reviewer read, and ``?{'conversation_id': 'x'}`` is neither a valid URL
        # nor a truthful description of the request that was made.
        url = f"{url}?{urlencode(query)}"
    display = _display_url(url)
    headers = _request_headers(credential, transport, method, url)
    headers["Content-Type"] = "application/json"

    def send(req_url: str, hdrs: dict[str, str]) -> httpx.Response:
        return _perform(
            credential, transport, method, req_url, hdrs, timeout=timeout, body=body
        )

    return _request(send, url, headers), display, credential


def create_chat_job(
    body: dict[str, Any],
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 30.0,
) -> dict[str, Any]:
    """``POST /v1/chat/jobs/`` — submit durable work and read back its receipt.

    ``body`` is sent verbatim: ``request_id`` / ``conversation_id`` /
    ``agent_id`` / ``model`` / ``input`` / ``params`` are the server's contract
    (:mod:`swarm.core.chat_jobs`), and a client that renamed or defaulted any of
    them would be submitting a *different* request under the operator's name.

    The answered payload is a **receipt**, not a result. ``status`` is
    ``queued`` on acceptance; the answer appears in ``output_text`` only once
    the worker finished, so a caller that needs the answer must keep reading the
    receipt.
    """
    response, url, credential = _chat_job_request(
        "POST", CHAT_JOBS_PATH, base_url=base_url, token=token, timeout=timeout, body=body,
    )
    return _api_object(
        response,
        url,
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )


def list_live_omp_sessions(agent: str, *, base_url: str | None = None) -> list[dict[str, Any]]:
    return list_bound_sessions(agent, "omp", base_url=base_url)


def list_bound_sessions(agent: str, provider: str, *, base_url: str | None = None) -> list[dict[str, Any]]:
    """Require explicit server confirmation, never a generic list of recents."""
    if provider not in {"omp", "pi"}:
        raise SwarmApiError("Unsupported exact-session provider.")
    response, url, credential = _chat_job_request(
        "GET", "/v1/cli-sessions/", base_url=base_url, token=None, timeout=15,
        query={"agent": agent, "cli": provider, "live": "1"},
    )
    payload = _api_object(
        response, url, auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )
    rows = payload.get("sessions")
    if (
        payload.get("bound_pi" if provider == "pi" else "live_acp") is not True or payload.get("cli") != provider
        or payload.get("agent_id") != agent or not isinstance(rows, list)
        or any(not isinstance(row, dict) or not isinstance(row.get("id"), str) for row in rows)
    ):
        raise SwarmApiError(f"The server did not confirm a live {provider.upper()} listing for this seat.")
    if provider == "pi":
        import re

        if any(
            not isinstance(row.get("conversation_id"), str) or not row["conversation_id"].strip()
            or not re.fullmatch(r"[0-9a-f]{64}", str(row.get("binding_tag")))
            for row in rows
        ):
            raise SwarmApiError("The server returned an incomplete Pi binding.")
    return rows


def create_native_chat_job(
    body: dict[str, Any],
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 30.0,
) -> dict[str, Any]:
    """Submit an exact native continuation, with no legacy endpoint fallback."""
    response, url, credential = _chat_job_request(
        "POST", f"{CHAT_JOBS_PATH}native/", base_url=base_url, token=token,
        timeout=timeout, body=body,
    )
    return _api_object(
        response,
        url,
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )


def fetch_chat_jobs(
    conversation_id: str,
    *,
    request_id: str | None = None,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """``GET /v1/chat/jobs/?conversation_id=`` — the receipts of one conversation.

    Returned unchanged, wrapper included, so the CLI reports the server's own
    rows. ``request_id`` narrows to the one receipt an idempotent retry may have
    lost, which is how a client discovers an accepted submission instead of
    sending it twice.
    """
    query = {"conversation_id": conversation_id}
    if request_id:
        query["request_id"] = request_id
    response, url, credential = _chat_job_request(
        "GET", CHAT_JOBS_PATH, base_url=base_url, token=token, timeout=timeout, query=query,
    )
    return _api_object(
        response,
        url,
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )


def fetch_chat_job(
    job_id: str,
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """``GET /v1/chat/jobs/<uuid>/`` — one receipt as the server stores it now.

    This is also the reattachment a browser or script uses after a disconnect:
    server-owned work keeps running, and the receipt is where its state lives.
    """
    response, url, credential = _chat_job_request(
        "GET", chat_job_path(job_id), base_url=base_url, token=token, timeout=timeout,
    )
    return _api_object(
        response,
        url,
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )


def cancel_chat_job(
    job_id: str,
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """``POST /v1/chat/jobs/<uuid>/cancel/`` — **request** a stop.

    The answer says the request was recorded (``cancel_requested: true``), not
    that the work stopped. Only a later ``status`` of ``cancelled`` says the
    worker acknowledged it, which is why this returns the receipt rather than a
    boolean a script could mistake for a stopped process.
    """
    response, url, credential = _chat_job_request(
        "POST", chat_job_cancel_path(job_id), base_url=base_url, token=token, timeout=timeout,
    )
    return _api_object(
        response,
        url,
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )


PREFERENCES_PATH = "/v1/preferences/"


def request_preferences(
    body: dict[str, Any] | None = None,
    *,
    base_url: str | None = None,
    token: str | None = None,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """GET or PATCH the caller's canonical UI preferences, without reshaping them.

    The same ``Credential`` the rest of the client uses: a session selects the
    user whose row is read and written, a token selects a token principal. A
    ``PATCH`` is an unsafe method, so a session client sends the CSRF token and
    the Referer Django's middleware requires.
    """
    base = resolve_base_url(base_url)
    credential = _resolve_credential(token)
    transport = _transport_for(credential, base, timeout)
    method = "GET" if body is None else "PATCH"
    url = _url(base, PREFERENCES_PATH)
    headers = _request_headers(credential, transport, method, url)

    def send(req_url: str, hdrs: dict[str, str]) -> httpx.Response:
        return _perform(
            credential, transport, method, req_url, hdrs, timeout=timeout, body=body
        )

    return _api_object(
        _request(send, url, headers),
        _display_url(url),
        auth_sent=credential.auth_sent,
        credential=credential if credential.session is not None else None,
    )
