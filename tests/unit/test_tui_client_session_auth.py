"""The client-side half of the CLI's session credential, in process.

What is pinned here
-------------------
The properties that are about *this module's* decisions and can be observed
without a server: which credential is chosen, what is and is not put in a
header, which file shapes are refused, whether a cookie can reach another
origin, whether a redirect is followed, and whether Django's CSRF cycle is
performed on writes and only on writes.

What is deliberately **not** pinned here: that any of it works against a real
Django. That is ``tests/cli/test_session_auth_cli_subprocess.py``, which starts
a real server and runs the real ``os-cli`` as a child process. A fake transport
can prove which headers were built; only the real server can prove that the
service accepts them.
"""
from __future__ import annotations

import json
import os
import stat
import sys
from pathlib import Path

import httpx
import pytest

from swarm.tui import client as client_module
from swarm.tui import session_auth as session_auth_module
from swarm.tui.client import (
    CSRF_COOKIE_PATH,
    Credential,
    SessionTransport,
    SwarmApiError,
    SwarmApiStatusError,
    _credential_failure_message,
    _resolve_credential,
    cancel_chat_job,
    create_chat_job,
    create_routine,
    delete_llm_profile,
    fetch_chat_job,
    fetch_chat_jobs,
    fetch_llm_profiles,
    fetch_routines,
    fetch_thread,
    probe_llm_profile,
    request_preferences,
    upsert_llm_profile,
)
from swarm.tui.session_auth import (
    SESSION_FILE_ENV,
    SessionFileError,
    is_private_to_owner,
    load_session_credential,
    normalise_origin,
    read_session_file,
    restrict_file_to_owner,
    same_origin,
    write_private_file,
)

ORIGIN = "http://127.0.0.1:8931"
OTHER_ORIGIN = "http://127.0.0.1:8932"
COOKIE_VALUE = "sessionid-fixture-value-not-a-real-secret"
CSRF_VALUE = "csrf-fixture-value"


def _grant_windows_sid(path: Path, sddl_sid: str) -> None:
    """Replace *path*'s DACL with a protected DACL granting the current user + *sddl_sid*."""
    import ctypes
    from ctypes import wintypes

    from swarm.tui.session_auth import _win32_apis, _windows_current_user_sid, _windows_sid_to_string

    kernel32, advapi32, _ = _win32_apis()
    user_sid = _windows_current_user_sid()
    user_str = _windows_sid_to_string(user_sid)
    sddl = f"O:{user_str}D:P(A;;FA;;;{user_str})(A;;FR;;;{sddl_sid})"
    sd = ctypes.c_void_p()
    if not advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(
        sddl, 1, ctypes.byref(sd), None
    ):
        raise OSError(ctypes.get_last_error(), "SDDL conversion failed")
    try:
        present, defaulted = wintypes.BOOL(0), wintypes.BOOL(0)
        dacl = ctypes.c_void_p()
        assert advapi32.GetSecurityDescriptorDacl(
            sd, ctypes.byref(present), ctypes.byref(dacl), ctypes.byref(defaulted)
        )
        handle = kernel32.CreateFileW(str(path), 0x00020000 | 0x00040000 | 0x00080000, 7, None, 3, 0x00200000, None)
        assert handle and handle != ctypes.c_void_p(-1).value
        try:
            user_buf = ctypes.create_string_buffer(user_sid)
            status = advapi32.SetSecurityInfo(
                handle, 1, 0x00000001 | 0x00000004 | 0x80000000, user_buf, None, dacl, None
            )
            assert status == 0, f"SetSecurityInfo failed: {status}"
        finally:
            kernel32.CloseHandle(handle)
    finally:
        kernel32.LocalFree(sd)


def _set_windows_null_dacl(path: Path) -> None:
    """Attach a NULL DACL (unrestricted access) to *path* for fail-closed testing."""
    import ctypes

    from swarm.tui.session_auth import _win32_apis

    kernel32, advapi32, _ = _win32_apis()
    handle = kernel32.CreateFileW(str(path), 0x00020000 | 0x00040000, 7, None, 3, 0x00200000, None)
    assert handle and handle != ctypes.c_void_p(-1).value
    try:
        status = advapi32.SetSecurityInfo(
            handle, 1, 0x00000004 | 0x80000000, None, None, None, None
        )
        assert status == 0, f"SetSecurityInfo(NULL DACL) failed: {status}"
    finally:
        kernel32.CloseHandle(handle)


def _make_world_readable(path: Path) -> None:
    if sys.platform == "win32":
        _grant_windows_sid(path, "WD")
    else:
        path.chmod(0o644)


def _make_group_readable(path: Path) -> None:
    if sys.platform == "win32":
        _grant_windows_sid(path, "BU")
    else:
        path.chmod(0o640)


def _make_public_rw(path: Path) -> None:
    if sys.platform == "win32":
        _grant_windows_sid(path, "AU")
    else:
        path.chmod(0o666)


def write_session(
    directory: Path,
    *,
    origin: str = ORIGIN,
    cookies: dict[str, str] | None = None,
    mode: int = 0o600,
    name: str = "session.json",
) -> Path:
    """A private session file, written the way the documented export writes one."""
    path = directory / name
    payload = json.dumps(
        {"origin": origin, "cookies": cookies or {"sessionid": COOKIE_VALUE}}
    ).encode("utf-8")
    if sys.platform == "win32":
        write_private_file(path, payload, exclusive=False)
        if mode & 0o077:
            _make_world_readable(path)
    else:
        path.write_bytes(payload)
        path.chmod(mode)
    return path


@pytest.fixture()
def session_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = write_session(tmp_path)
    monkeypatch.setenv(SESSION_FILE_ENV, str(path))
    monkeypatch.setenv("API_AUTH_TOKEN", "fixture-token-value")
    return path


# ---------------------------------------------------------------------------
# A recording transport. It records what the client actually put on the wire,
# because "which headers were built" is the property under test and a mock
# response alone cannot show it.
# ---------------------------------------------------------------------------


class _RecordingClient:
    """Stands in for ``httpx.Client`` for the duration of one test."""

    calls: list[dict] = []
    responses: dict[str, httpx.Response] = {}
    default: httpx.Response | None = None

    def __init__(self, **kwargs: object) -> None:
        self.kwargs = kwargs

    def __enter__(self) -> "_RecordingClient":
        return self

    def __exit__(self, *_exc: object) -> bool:
        return False

    def request(self, method: str, url: str, **kwargs: object) -> httpx.Response:
        type(self).calls.append(
            {"method": method, "url": url, "headers": dict(kwargs.get("headers") or {}),
             "json": kwargs.get("json"), "client": self.kwargs}
        )
        for fragment, response in type(self).responses.items():
            if fragment in url:
                return response
        if type(self).default is not None:
            return type(self).default
        return httpx.Response(200, json={"ok": True})

    def get(self, url: str, **kwargs: object) -> httpx.Response:
        return self.request("GET", url, **kwargs)


@pytest.fixture()
def recorder(monkeypatch: pytest.MonkeyPatch) -> type[_RecordingClient]:
    _RecordingClient.calls = []
    _RecordingClient.responses = {}
    _RecordingClient.default = httpx.Response(200, json={"ok": True})
    monkeypatch.setattr(client_module.httpx, "Client", _RecordingClient)
    return _RecordingClient


def _csrf_cookie_response(token: str = CSRF_VALUE) -> httpx.Response:
    """What Django's ``GET /login/`` answers: HTML plus a ``csrftoken`` cookie."""
    return httpx.Response(
        200,
        headers=[
            ("content-type", "text/html; charset=utf-8"),
            ("set-cookie", f"csrftoken={token}; Path=/; SameSite=Lax"),
        ],
    )


# ---------------------------------------------------------------------------
# Which credential is selected.
# ---------------------------------------------------------------------------


def test_no_session_file_keeps_the_token_only_credential_untouched(monkeypatch):
    """The existing resolution, byte-identical: env token, no session."""
    monkeypatch.delenv(SESSION_FILE_ENV, raising=False)
    monkeypatch.setenv("API_AUTH_TOKEN", "fixture-token-value")
    credential = _resolve_credential(None)
    assert credential.session is None
    assert credential.token == "fixture-token-value"
    assert credential.auth_sent is True
    assert credential.kind == "token"


def test_an_explicit_token_argument_still_wins_over_the_environment(
    monkeypatch, session_file
):
    """A caller that passed a token is answering for itself, not the env."""
    monkeypatch.setenv(SESSION_FILE_ENV, str(session_file))
    credential = _resolve_credential("explicit-token")
    assert credential.token == "explicit-token"
    assert credential.session is None


def test_a_configured_session_replaces_the_bearer_and_names_itself(session_file):
    """One identity per request. See ``Credential`` for why both is a bug."""
    credential = _resolve_credential(None)
    assert credential.session is not None
    assert credential.token is None
    assert credential.kind == "session"


def test_a_bearer_header_is_never_sent_alongside_a_session(session_file, recorder):
    """DRF would take the token's ``AnonymousUser`` and ignore the cookie."""
    recorder.responses = {CSRF_COOKIE_PATH: _csrf_cookie_response()}
    create_chat_job({"input": "x"}, base_url=ORIGIN)
    assert recorder.calls, "no request was made"
    for call in recorder.calls:
        assert "Authorization" not in call["headers"]
        assert call["headers"]["Cookie"].startswith(f"sessionid={COOKIE_VALUE}")


def test_a_token_request_still_sends_only_its_bearer(monkeypatch, recorder):
    monkeypatch.delenv(SESSION_FILE_ENV, raising=False)
    monkeypatch.setenv("API_AUTH_TOKEN", "fixture-token-value")
    create_chat_job({"input": "x"}, base_url=ORIGIN)
    for call in recorder.calls:
        assert call["headers"]["Authorization"] == "Bearer fixture-token-value"
        assert "Cookie" not in call["headers"]


def test_an_empty_explicit_token_is_still_reported_as_a_credential_sent(recorder):
    """``token=""`` meant "auth_sent but no header" before; it still does."""
    credential = _resolve_credential("")
    assert credential.auth_sent is True
    assert credential.kind == "none"


# ---------------------------------------------------------------------------
# The file. Every refusal is a separate reason an operator must be told.
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "case, mutate, fragment",
    [
        ("world readable", _make_world_readable, "readable by other users"),
        ("group readable", _make_group_readable, "readable by other users"),
        ("not private at all", _make_public_rw, "readable by other users"),
    ],
)
def test_an_unsafe_file_is_refused_with_its_own_reason(tmp_path, case, mutate, fragment):
    path = write_session(tmp_path)
    mutate(path)
    with pytest.raises(SessionFileError) as caught:
        read_session_file(path)
    assert fragment in str(caught.value)
    assert COOKIE_VALUE not in str(caught.value)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows NTFS ACL enforcement")
@pytest.mark.parametrize(
    "case, sddl_sid",
    [
        ("Administrators", "BA"),
        ("SYSTEM", "SY"),
    ],
)
def test_windows_strict_owner_only_rejects_privileged_non_owner_aces(tmp_path, case, sddl_sid):
    path = write_session(tmp_path)
    _grant_windows_sid(path, sddl_sid)
    with pytest.raises(SessionFileError) as caught:
        read_session_file(path)
    assert "readable by other users" in str(caught.value)
    assert COOKIE_VALUE not in str(caught.value)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows NTFS ACL enforcement")
def test_windows_default_inherited_acl_and_null_dacl_are_refused(tmp_path):
    inherited = tmp_path / "inherited.json"
    inherited.write_text(
        json.dumps({"origin": ORIGIN, "cookies": {"sessionid": COOKIE_VALUE}}),
        encoding="utf-8",
    )
    with pytest.raises(SessionFileError) as caught:
        read_session_file(inherited)
    assert "readable by other users" in str(caught.value)

    null_dacl = write_session(tmp_path, name="null_dacl.json")
    _set_windows_null_dacl(null_dacl)
    with pytest.raises(SessionFileError) as caught_null:
        read_session_file(null_dacl)
    assert "readable by other users" in str(caught_null.value)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows owner SID enforcement")
def test_windows_owner_mismatch_is_refused(tmp_path, monkeypatch):
    path = write_session(tmp_path)
    # Minimal valid SID bytes (S-1-0-0 Null Authority) that cannot equal the real user SID.
    fake_sid = b"\x01\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"
    monkeypatch.setattr(session_auth_module, "_windows_current_user_sid", lambda: fake_sid)
    with pytest.raises(SessionFileError) as caught:
        read_session_file(path)
    assert "owned by another user" in str(caught.value)


def test_a_directory_is_refused_as_a_non_regular_file(tmp_path):
    """The path came from the environment; a directory is not a credential."""
    path = tmp_path / "session.json"
    path.mkdir()
    with pytest.raises(SessionFileError) as caught:
        read_session_file(path)
    assert "not a regular file" in str(caught.value)


def test_a_symlinked_file_is_refused(tmp_path):
    """The path comes from the environment, so a link is somebody else's file."""
    real = write_session(tmp_path, name="real.json")
    link = tmp_path / "session.json"
    link.symlink_to(real)
    with pytest.raises(SessionFileError) as caught:
        read_session_file(link)
    assert "symbolic link" in str(caught.value)
    assert COOKIE_VALUE not in str(caught.value)


def test_a_missing_file_says_how_to_make_one(tmp_path):
    with pytest.raises(SessionFileError) as caught:
        read_session_file(tmp_path / "absent.json")
    message = str(caught.value)
    assert "does not exist" in message
    assert SESSION_FILE_ENV in message
    assert "real sign-in" in message


@pytest.mark.parametrize(
    "document, fragment",
    [
        ("[]", "not a JSON object"),
        ("not json", "not one JSON object"),
        ('{"cookies": {"sessionid": "x"}}', 'no "origin"'),
        ('{"origin": "http://127.0.0.1:1"}', 'no "cookies" object'),
        (
            '{"origin": "http://127.0.0.1:1", "cookies": {"csrftoken": "x"}}',
            'carries no "sessionid" cookie',
        ),
        (
            '{"origin": "not-an-origin", "cookies": {"sessionid": "x"}}',
            "not an absolute http(s) origin",
        ),
        (
            '{"origin": "http://127.0.0.1:1/x?y", "cookies": {"sessionid": "x"}}',
            'malformed "origin"',
        ),
        (
            # A path and nothing else: the other clauses would not catch this one,
            # so each clause needs its own case or a single one could go missing.
            '{"origin": "http://127.0.0.1:1/chat", "cookies": {"sessionid": "x"}}',
            'malformed "origin"',
        ),
        (
            '{"origin": "http://127.0.0.1:1?a=b", "cookies": {"sessionid": "x"}}',
            'malformed "origin"',
        ),
        (
            # Userinfo with both halves, and with only a name: the other clause
            # must not be what catches each one, or either could go missing.
            '{"origin": "http://user:pw@127.0.0.1:1", "cookies": {"sessionid": "x"}}',
            'malformed "origin"',
        ),
        (
            '{"origin": "http://user@127.0.0.1:1", "cookies": {"sessionid": "x"}}',
            'malformed "origin"',
        ),
        (
            '{"origin": "http://127.0.0.1:1#f", "cookies": {"sessionid": "x"}}',
            'malformed "origin"',
        ),
        (
            '{"origin": "http://127.0.0.1:1", "cookies": {"sessionid": "a;b"}}',
            "cannot appear in a cookie header",
        ),
        (
            '{"origin": "http://127.0.0.1:1", "cookies": {"bad name": "x"}}',
            "not a valid cookie name",
        ),
        (
            '{"origin": "http://127.0.0.1:1", "cookies": {"sessionid": "a\\u0000b"}}',
            "cannot appear in a cookie header",
        ),
    ],
)
def test_a_malformed_export_is_refused(tmp_path, document, fragment):
    path = tmp_path / "session.json"
    write_private_file(path, document.encode("utf-8"), exclusive=False)
    with pytest.raises(SessionFileError) as caught:
        read_session_file(path)
    assert fragment in str(caught.value), str(caught.value)


def test_a_configured_but_unusable_file_never_degrades_to_the_token(tmp_path, monkeypatch):
    """Falling back would authenticate as somebody else. Refuse instead."""
    path = write_session(tmp_path, mode=0o644)
    monkeypatch.setenv(SESSION_FILE_ENV, str(path))
    monkeypatch.setenv("API_AUTH_TOKEN", "fixture-token-value")
    with pytest.raises(SessionFileError):
        load_session_credential()
    # And the client's own resolution reports it in the vocabulary the CLI's
    # documented exit classes are built on, rather than as a bare ValueError.
    with pytest.raises(SwarmApiError) as caught:
        _resolve_credential(None)
    assert "readable by other users" in str(caught.value)
    assert COOKIE_VALUE not in str(caught.value)


def test_an_unset_variable_is_not_a_refusal(monkeypatch):
    monkeypatch.delenv(SESSION_FILE_ENV, raising=False)
    assert load_session_credential() is None
    monkeypatch.setenv(SESSION_FILE_ENV, "   ")
    assert load_session_credential() is None


def test_no_refusal_message_ever_carries_a_cookie_value(tmp_path):
    """One sweep over every refusal this module can produce."""
    secrets = ("sessionid-a-value", "sessionid-b-value")
    documents = [
        "[]",
        "not json",
        '{"cookies": {"sessionid": "sessionid-a-value"}}',
        '{"origin": "http://127.0.0.1:1", "cookies": {"csrftoken": "x"}}',
        '{"origin": "nope", "cookies": {"sessionid": "sessionid-a-value"}}',
        '{"origin": "http://127.0.0.1:1", "cookies": {"sessionid": "a;b; sessionid-b-value"}}',
        '{"origin": "http://127.0.0.1:1", "cookies": {"sessionid": ""}}',
    ]
    messages = []
    for index, document in enumerate(documents):
        path = tmp_path / f"s{index}.json"
        path.write_text(document, encoding="utf-8")
        _make_world_readable(path)
        with pytest.raises(SessionFileError) as caught:
            read_session_file(path)
        messages.append(str(caught.value))
    assert messages
    joined = "\n".join(messages)
    for secret in secrets:
        assert secret not in joined


# ---------------------------------------------------------------------------
# Origin scoping and redirects.
# ---------------------------------------------------------------------------


def test_a_cookie_is_never_presented_at_another_origin(session_file, recorder):
    """The file was exported from ``ORIGIN``; pointing the CLI elsewhere is a refusal."""
    with pytest.raises(SwarmApiError) as caught:
        create_chat_job({"input": "x"}, base_url=OTHER_ORIGIN)
    message = str(caught.value)
    assert "refusing to use the session exported for" in message
    assert ORIGIN in message and OTHER_ORIGIN in message
    assert COOKIE_VALUE not in message
    assert recorder.calls == [], "a request was made despite the refusal"


def test_a_request_url_off_the_selected_origin_is_refused(session_file):
    transport = SessionTransport(_resolve_credential(None), ORIGIN, 5.0)
    with pytest.raises(SwarmApiError):
        transport.headers("GET", f"{OTHER_ORIGIN}/v1/preferences/")
    with pytest.raises(SwarmApiError):
        transport.headers("GET", "http://127.0.0.1:8931@evil.example/v1/preferences/")


def test_the_same_host_on_another_port_or_scheme_is_a_different_origin():
    assert not same_origin("https://os.example/x", "http://os.example/x")
    assert not same_origin("https://os.example:8002/", "https://os.example:8003/")
    assert same_origin("http://OS.Example:8931/a", "http://os.example:8931")
    assert not same_origin("", "http://os.example:8931")
    assert normalise_origin("HTTP://OS.Example:80/x") == "http://os.example"


def test_a_redirect_is_a_refusal_and_nothing_is_re_presented(session_file, recorder):
    """httpx does not follow redirects; a cookie client must say so, not hop."""
    recorder.responses = {
        CSRF_COOKIE_PATH: _csrf_cookie_response(),
        "/v1/chat/jobs/": httpx.Response(
            302, headers={"location": f"{OTHER_ORIGIN}/login/"}
        ),
    }
    with pytest.raises(SwarmApiStatusError) as caught:
        create_chat_job({"input": "x"}, base_url=ORIGIN)
    assert caught.value.status == 302
    assert "never follows a redirect" in str(caught.value)
    assert len(recorder.calls) == 2, "a redirect was followed"
    assert recorder.calls[-1]["url"].startswith(ORIGIN)
    # The refusal is the second half; the flag is the first. Asserted on the
    # client that was actually built, because a redirect refusal alone cannot
    # distinguish "did not follow" from "followed and reported the last hop".
    for call in recorder.calls:
        assert call["client"]["follow_redirects"] is False, call["client"]


def test_a_token_request_keeps_its_previous_redirect_behaviour(monkeypatch, recorder):
    """No new refusal is invented for the credential that existed before."""
    monkeypatch.delenv(SESSION_FILE_ENV, raising=False)
    monkeypatch.setenv("API_AUTH_TOKEN", "fixture-token-value")
    recorder.responses = {"/v1/chat/jobs/": httpx.Response(302, json={"redirected": True})}
    assert create_chat_job({"input": "x"}, base_url=ORIGIN) == {"redirected": True}


# ---------------------------------------------------------------------------
# Django's CSRF cycle, on writes and only on writes.
# ---------------------------------------------------------------------------


def test_a_session_thread_hydrate_that_answers_a_login_page_says_so(session_file, recorder):
    """401/403 with HTML reaches the login-gate branch even in session mode.

    ``_perform`` refuses a 3xx first, so this is the *other* way a hydrate can
    be login-gated, and the sentence must name the file that was actually sent
    rather than telling the reader to set the variable they already set.
    """
    recorder.responses = {
        "/chat/thread/": httpx.Response(
            403, headers={"content-type": "text/html; charset=utf-8"},
            content=b"<html>sign in</html>",
        )
    }
    with pytest.raises(SwarmApiError) as caught:
        fetch_thread(agent="fixture-seat", base_url=ORIGIN)
    message = str(caught.value)
    assert "login-gated" in message
    assert str(session_file) in message
    assert "not accepted" in message
    assert COOKIE_VALUE not in message


def test_a_token_hydrate_still_points_at_the_session_as_the_way_in(session_file, recorder):
    """The token-mode sentence is unchanged: a bearer cannot hydrate a thread.

    This is the pre-existing behaviour, and the new session sentence must not
    have displaced it — the two callers are told different, correct things.
    """
    recorder.responses = {
        "/chat/thread/": httpx.Response(
            403, headers={"content-type": "text/html; charset=utf-8"},
            content=b"<html>sign in</html>",
        )
    }
    with pytest.raises(SwarmApiError) as caught:
        fetch_thread(agent="fixture-seat", base_url=ORIGIN, token="fixture-token-value")
    message = str(caught.value)
    assert "login-gated" in message
    assert "no session cookie was configured" in message
    assert "SWARM_SESSION_FILE" in message, "the token caller's way in is a session"


def test_a_read_only_request_carries_no_csrf_token_and_no_referer(session_file, recorder):
    fetch_chat_jobs("fixture-thread", base_url=ORIGIN)
    assert len(recorder.calls) == 1
    headers = recorder.calls[0]["headers"]
    assert "X-CSRFToken" not in headers
    assert "Referer" not in headers
    assert CSRF_COOKIE_PATH not in recorder.calls[0]["url"]


def test_a_write_fetches_a_csrf_token_from_the_canonical_endpoint(session_file, recorder):
    """Same route the WebUI's ``ensureCsrfCookie`` uses, so there is one route."""
    recorder.responses = {CSRF_COOKIE_PATH: _csrf_cookie_response()}
    create_chat_job({"input": "x"}, base_url=ORIGIN)
    assert [call["url"] for call in recorder.calls][0] == f"{ORIGIN}{CSRF_COOKIE_PATH}"
    assert "Authorization" not in recorder.calls[0]["headers"]
    assert recorder.calls[0]["headers"]["Cookie"] == f"sessionid={COOKIE_VALUE}"
    write = recorder.calls[1]
    assert write["headers"]["X-CSRFToken"] == CSRF_VALUE
    assert write["headers"]["Referer"] == f"{ORIGIN}/"
    assert f"csrftoken={CSRF_VALUE}" in write["headers"]["Cookie"]


def test_one_write_asks_for_the_csrf_token_once(session_file, recorder):
    """Read-only calls never ask, and a write never asks twice for the same token."""
    recorder.responses = {CSRF_COOKIE_PATH: _csrf_cookie_response()}
    create_chat_job({"input": "x"}, base_url=ORIGIN)
    fetches = [call for call in recorder.calls if call["url"].endswith(CSRF_COOKIE_PATH)]
    assert len(fetches) == 1
    assert all(call["headers"]["X-CSRFToken"] == CSRF_VALUE for call in recorder.calls[1:])

    fetch_chat_jobs("fixture-thread", base_url=ORIGIN)
    fetch_thread(agent="fixture-seat", base_url=ORIGIN)
    fetches = [call for call in recorder.calls if call["url"].endswith(CSRF_COOKIE_PATH)]
    assert len(fetches) == 1, "a read-only call went to the CSRF endpoint"
    assert not any(
        "X-CSRFToken" in call["headers"] for call in recorder.calls[2:]
    ), "a read-only call carried a CSRF token"


def test_a_write_with_no_csrf_cookie_issued_is_a_refusal_not_a_blind_post(
    session_file, recorder
):
    recorder.responses = {CSRF_COOKIE_PATH: httpx.Response(200, headers={"content-type": "text/html"})}
    with pytest.raises(SwarmApiError) as caught:
        create_chat_job({"input": "x"}, base_url=ORIGIN)
    assert "could not obtain a CSRF token" in str(caught.value)
    assert [call for call in recorder.calls if "/v1/chat/jobs/" in call["url"]] == []


def test_an_exported_csrf_cookie_is_used_without_asking_the_server(
    tmp_path, monkeypatch, recorder
):
    monkeypatch.setenv(
        SESSION_FILE_ENV,
        str(
            write_session(
                tmp_path,
                cookies={"sessionid": COOKIE_VALUE, "csrftoken": CSRF_VALUE},
            )
        ),
    )
    monkeypatch.setenv("API_AUTH_TOKEN", "fixture-token-value")
    create_chat_job({"input": "x"}, base_url=ORIGIN)
    assert len(recorder.calls) == 1
    assert recorder.calls[0]["headers"]["X-CSRFToken"] == CSRF_VALUE


def test_a_session_write_is_refused_when_the_server_refuses_the_token(
    session_file, recorder
):
    """The 403 reaches the caller with the session's own wording."""
    recorder.responses = {
        CSRF_COOKIE_PATH: _csrf_cookie_response(),
        "/v1/preferences/": httpx.Response(403, json={"detail": "CSRF Failed: no token"}),
    }
    with pytest.raises(SwarmApiStatusError) as caught:
        request_preferences({"favourites": ["x"]}, base_url=ORIGIN)
    assert caught.value.status == 403
    assert SESSION_FILE_ENV in str(caught.value)
    assert "CSRF Failed" in str(caught.value)
    assert COOKIE_VALUE not in str(caught.value)


# ---------------------------------------------------------------------------
# The shared transport really is shared: one behaviour, four resources.
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "call",
    [
        pytest.param(lambda: create_chat_job({"input": "x"}, base_url=ORIGIN), id="chat-jobs-create"),
        pytest.param(lambda: cancel_chat_job("j" * 8 + "-1111-4111-8111-111111111111", base_url=ORIGIN), id="chat-jobs-cancel"),
        pytest.param(lambda: request_preferences({"favourites": ["x"]}, base_url=ORIGIN), id="preferences-patch"),
        pytest.param(lambda: request_preferences(base_url=ORIGIN), id="preferences-get"),
        pytest.param(lambda: fetch_chat_job("11111111-1111-4111-8111-111111111111", base_url=ORIGIN), id="chat-jobs-show"),
        pytest.param(lambda: fetch_chat_jobs("fixture-thread", base_url=ORIGIN), id="chat-jobs-list"),
        pytest.param(lambda: fetch_routines("fixture-seat", base_url=ORIGIN), id="routines-list"),
        pytest.param(
            lambda: create_routine(
                "fixture-seat",
                {"name": "fixture-routine", "instruction": "do nothing", "trigger": "manual"},
                base_url=ORIGIN,
            ),
            id="routines-create",
        ),
        pytest.param(lambda: fetch_thread(agent="fixture-seat", base_url=ORIGIN), id="thread-read"),
        pytest.param(lambda: fetch_llm_profiles(base_url=ORIGIN), id="llm-profiles-list"),
        pytest.param(
            lambda: upsert_llm_profile({"id": "fixture-connection"}, base_url=ORIGIN),
            id="llm-profiles-create",
        ),
        pytest.param(
            lambda: delete_llm_profile("fixture-connection", base_url=ORIGIN),
            id="llm-profiles-delete",
        ),
        pytest.param(
            lambda: probe_llm_profile("fixture-connection", base_url=ORIGIN),
            id="llm-profiles-test",
        ),
    ],
)
def test_every_resource_presents_the_session_and_never_a_bearer(
    session_file, recorder, call
):
    recorder.responses = {CSRF_COOKIE_PATH: _csrf_cookie_response()}
    call()
    assert recorder.calls
    for recorded in recorder.calls:
        assert "Authorization" not in recorded["headers"], recorded
        assert "sessionid=" in recorded["headers"].get("Cookie", ""), recorded


@pytest.mark.parametrize(
    "call",
    [
        pytest.param(lambda: create_chat_job({"input": "x"}, base_url=ORIGIN), id="chat-jobs-create"),
        pytest.param(lambda: cancel_chat_job("11111111-1111-4111-8111-111111111111", base_url=ORIGIN), id="chat-jobs-cancel"),
        pytest.param(lambda: request_preferences({"favourites": ["x"]}, base_url=ORIGIN), id="preferences-patch"),
        pytest.param(
            lambda: create_routine(
                "fixture-seat",
                {"name": "fixture-routine", "instruction": "do nothing", "trigger": "manual"},
                base_url=ORIGIN,
            ),
            id="routines-create",
        ),
        pytest.param(
            lambda: upsert_llm_profile({"id": "fixture-connection"}, base_url=ORIGIN),
            id="llm-profiles-create",
        ),
        pytest.param(
            lambda: delete_llm_profile("fixture-connection", base_url=ORIGIN),
            id="llm-profiles-delete",
        ),
        pytest.param(
            lambda: probe_llm_profile("fixture-connection", base_url=ORIGIN),
            id="llm-profiles-test",
        ),
    ],
)
def test_a_write_over_this_transport_is_never_sent_without_csrf(session_file, recorder, call):
    """Only the three unsafe verbs need the token; every one of them must have it."""
    recorder.responses = {CSRF_COOKIE_PATH: _csrf_cookie_response()}
    call()
    writes = [
        recorded
        for recorded in recorder.calls
        if recorded["url"].startswith(ORIGIN) and not recorded["url"].endswith(CSRF_COOKIE_PATH)
    ]
    assert writes
    for recorded in writes:
        assert recorded["headers"]["X-CSRFToken"] == CSRF_VALUE
        assert recorded["headers"]["Referer"] == f"{ORIGIN}/"


# ---------------------------------------------------------------------------
# The refusal vocabulary.
# ---------------------------------------------------------------------------


def test_the_token_refusal_is_byte_identical_to_the_one_before_sessions():
    """Existing token-only messages and exit classes do not move."""
    from swarm.tui.client import _auth_failure_message

    session = SessionTransport  # keep the import honest for readers
    del session
    assert _credential_failure_message(403, Credential(token="t")) == _auth_failure_message(403, True)
    assert _credential_failure_message(401, Credential()) == _auth_failure_message(401, False)


def test_the_session_refusal_names_the_file_and_never_its_contents(session_file):
    message = _credential_failure_message(403, _resolve_credential(None))
    assert SESSION_FILE_ENV in message
    assert str(session_file) in message
    assert COOKIE_VALUE not in message
    assert "API_AUTH_TOKEN" not in message, "a session caller must not be sent to fix a token"


def test_credential_kinds_are_distinct_even_when_both_are_configured(session_file):
    credential = _resolve_credential(None)
    assert credential.auth_sent is True
    assert credential.token is None
    assert credential.session is not None
    assert isinstance(credential, Credential)
    assert os.environ[SESSION_FILE_ENV] == str(session_file)
    assert is_private_to_owner(session_file)


def test_a_symlinked_file_is_not_read_even_when_it_points_at_a_private_file(tmp_path):
    """``O_NOFOLLOW`` closes the gap between the permission check and the open."""
    real = write_session(tmp_path, name="real.json")
    restrict_file_to_owner(real)
    link = tmp_path / "link.json"
    link.symlink_to(real)
    with pytest.raises(SessionFileError):
        read_session_file(Path(link))


def test_a_file_swapped_for_a_symlink_after_the_check_is_still_refused(tmp_path, monkeypatch):
    """The race the ``lstat`` check alone cannot close, and ``O_NOFOLLOW`` can.

    ``lstat`` is stubbed to answer for a private regular file while the path is
    in fact a symlink — exactly the state an attacker leaves behind between the
    check and the open. Without ``O_NOFOLLOW`` the open succeeds and the
    credential is read; with it the kernel refuses and the read is a
    :class:`SessionFileError`. Asserted on the flag, not on a comment.
    """
    real = write_session(tmp_path, name="real.json")
    restrict_file_to_owner(real)
    link = tmp_path / "link.json"
    link.symlink_to(real)
    lying_stat = os.lstat(real)

    monkeypatch.setattr(session_auth_module.os, "lstat", lambda _path: lying_stat)
    with pytest.raises(SessionFileError):
        read_session_file(Path(link))


def test_a_world_readable_file_is_refused_when_lstat_claimed_it_was_private(tmp_path, monkeypatch):
    """The open descriptor is checked again. A lying lstat must not authorize it.

    The stand-in stat is captured before the patch. Calling ``os.lstat`` from
    the replacement recurses, because the replacement is ``os.lstat``.
    """
    loose = write_session(tmp_path, name="loose.json", mode=0o644)
    private = write_session(tmp_path, name="private.json")
    claimed = os.lstat(private)
    monkeypatch.setattr(session_auth_module.os, "lstat", lambda _path: claimed)
    with pytest.raises(SessionFileError):
        read_session_file(loose)


def test_a_percent_encoded_csrf_break_is_refused(tmp_path):
    path = write_session(
        tmp_path,
        cookies={"sessionid": COOKIE_VALUE, "csrftoken": "%0d%0a"},
    )
    with pytest.raises(SessionFileError):
        read_session_file(path)


def test_a_percent_encoded_space_in_csrf_is_refused(tmp_path):
    path = write_session(
        tmp_path,
        cookies={"sessionid": COOKIE_VALUE, "csrftoken": "abc%20def"},
    )
    with pytest.raises(SessionFileError):
        read_session_file(path)


def test_decoded_csrf_token_stays_consistent_with_cookies(tmp_path):
    path = write_session(
        tmp_path,
        cookies={"sessionid": COOKIE_VALUE, "csrftoken": "abc%2D123"},
    )
    cred = read_session_file(path)
    assert cred.csrf_token == "abc-123"
    assert cred.cookies["csrftoken"] == "abc-123"
    assert "csrftoken=abc-123" in cred.cookie_header()