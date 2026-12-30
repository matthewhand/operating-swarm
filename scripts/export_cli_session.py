#!/usr/bin/env python3
"""Export the session cookie a real sign-in produced, for the OS CLI.

Why this exists
---------------
``/v1/*`` resources are owned by a signed-in Django user. The CLI's static API
token authenticates as ``AnonymousUser``, so the conversation-owned resources
(``/v1/chat/jobs/``, ``/v1/preferences/`` as a user, ``/chat/thread/``) refuse
it — the product's existing convention, documented in ``docs/AUTH.md`` §1 and in
assumption A-081. ``SWARM_SESSION_FILE`` (``swarm.tui.session_auth``) is how the
CLI carries that user's session instead.

This script **mints nothing**. It calls ``django.contrib.auth.authenticate``
and then ``django.contrib.auth.login`` — the same two calls
``swarm.views.web_views.custom_login`` makes for the browser form — for a user
that **already exists**. There is no ``get_or_create``, no generated password and
no dev auto-login path, so the session it writes is indistinguishable from the
one a browser got, and the person who runs it must already know a real
credential.

Safety properties, each of which is asserted by
``tests/cli/test_export_cli_session.py``:

* The password is read with :func:`getpass.getpass`, so it never appears in
  ``argv``, in the shell history, or in this process's output.
* The session key is written **only** into a new file created with mode ``0600``
  and no group/other bits. An existing target is refused rather than widened.
* Nothing is printed that is a credential. The one line of output names the
  file, the origin and the username — all three of which the operator supplied.
* The username is read from stdin, not ``argv``, so it does not land in the
  shell history either.

Usage
-----
::

    uv run python scripts/export_cli_session.py \\
        --origin http://127.0.0.1:8000 \\
        --out ~/.config/os/session.json

    export SWARM_SESSION_FILE=~/.config/os/session.json

Run it against the deployment you will point the CLI at: the ``origin`` is
recorded in the file and the client refuses to send the cookie anywhere else.
Browser alternative: sign in to the WebUI, copy the ``sessionid`` cookie, and
write the same JSON by hand.
"""

from __future__ import annotations

import argparse
import getpass
import json
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit

REPO_ROOT = Path(__file__).resolve().parents[1]

EXIT_OK = 0
EXIT_USAGE = 2
EXIT_REFUSED = 4
EXIT_NO_SUCH_USER = 4


def _fail(message: str, code: int) -> int:
    print(message, file=sys.stderr)
    return code


def normalise_origin(raw: str) -> str:
    """``scheme://host[:port]`` for an absolute http(s) origin, or ``""``."""
    parts = urlsplit(raw.strip())
    if parts.scheme.lower() not in ("http", "https"):
        return ""
    host = (parts.hostname or "").lower()
    if not host:
        return ""
    default = 80 if parts.scheme.lower() == "http" else 443
    netloc = host if parts.port in (None, default) else f"{host}:{parts.port}"
    return f"{parts.scheme.lower()}://{netloc}"


def export(origin: str, out: Path, *, username: str, password: str) -> str:
    """Log in as an existing user and write their session key to ``out``.

    Returns the session key. Raises ``LookupError`` when the username does not
    exist and ``PermissionError`` when the password is wrong — both of which the
    caller turns into a distinct exit code, so "no such account" is never
    reported as "bad password".
    """
    sys.path.insert(0, str(REPO_ROOT / "src"))
    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "swarm.settings")

    import django

    django.setup()

    from django.contrib.auth import authenticate, get_user_model, login

    if not get_user_model().objects.filter(username=username).exists():
        raise LookupError(username)

    user = authenticate(username=username, password=password)
    if user is None or not user.is_active:
        raise PermissionError(username)

    # ``django.contrib.auth.login`` is the browser's own login call. It only
    # needs ``request.session``, so the session is handed to it directly rather
    # than a fabricated HttpRequest: nothing else in it runs. The session comes
    # from Django's configured engine rather than a hard-coded one.
    from django.contrib.sessions.backends.base import SessionBase
    from django.contrib.sessions.backends.db import SessionStore

    class _LoginShim:
        """What ``django.contrib.auth.login`` touches, and nothing more.

        It reads ``request.session`` and, since Django 4.1, rotates the CSRF
        token through ``request.META``. Both are provided as real objects; no
        middleware runs, so nothing here can log a request or set a cookie on a
        response that does not exist.
        """

        session: SessionBase
        META: dict[str, str] = {}

    request = _LoginShim()
    request.META = {}
    request.session = SessionStore()
    login(request, user)
    request.session.save()
    session_key = request.session.session_key
    if not session_key:
        raise RuntimeError("Django did not issue a session key")

    document = {"origin": origin, "cookies": {"sessionid": session_key}}
    payload = json.dumps(document, indent=2) + "\n"
    from swarm.tui.session_auth import write_private_file

    # Exclusive + owner-only (0600 on POSIX, protected owner-only DACL on
    # Windows): an existing file is never widened, and a newly created file is
    # private from the instant it exists.
    write_private_file(out, payload.encode("utf-8"), exclusive=True)
    return session_key


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="export_cli_session.py",
        description=(
            "Sign in as an existing OS user and export the session cookie the CLI "
            "uses for conversation-owned endpoints. Creates no user and no password."
        ),
    )
    parser.add_argument(
        "--origin",
        required=True,
        help="The origin the CLI will talk to, e.g. http://127.0.0.1:8000",
    )
    parser.add_argument(
        "--out",
        required=True,
        help="Where to write the session file. Created 0600; an existing file is refused.",
    )
    arguments = parser.parse_args(argv)

    origin = normalise_origin(arguments.origin)
    if not origin:
        return _fail(
            "--origin must be an absolute http(s) origin such as http://127.0.0.1:8000",
            EXIT_USAGE,
        )
    out = Path(arguments.out).expanduser()
    if out.exists():
        return _fail(
            f"{out} already exists. Remove it deliberately, or choose another --out; "
            "an existing session file is never overwritten or widened.",
            EXIT_USAGE,
        )

    print(f"Signing in to {origin} as an existing OS user.")
    username = input("username: ").strip()
    if not username:
        return _fail("no username given; nothing was written.", EXIT_USAGE)
    if not sys.stdin.isatty():
        password = sys.stdin.readline().rstrip("\r\n")
    else:
        password = getpass.getpass("password: ")

    try:
        session_key = export(origin, out, username=username, password=password)
    except LookupError:
        return _fail(
            f"No user named {username!r} exists. This script signs in as an "
            "existing user and never creates one — create the account through the "
            "product's own sign-up/admin route first.",
            EXIT_NO_SUCH_USER,
        )
    except PermissionError:
        return _fail(
            "Those credentials were not accepted — wrong password, or the account is "
            "inactive. No password was written anywhere.",
            EXIT_REFUSED,
        )
    except RuntimeError as exc:
        return _fail(f"Could not issue a session: {exc}", EXIT_REFUSED)

    del session_key  # never bound to a name that could be printed by a traceback
    print(f"Wrote a session for {username} to {out} (mode 0600).")
    print(f"Use it with:  export SWARM_SESSION_FILE={out}")
    print("Unset it to return to the static API token.")
    return EXIT_OK


if __name__ == "__main__":
    raise SystemExit(main())