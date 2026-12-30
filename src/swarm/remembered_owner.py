"""Opt-in trusted browser login after normal password authentication.

A LAN peer is not an identity. Browser possession of a random credential,
enrolled on an HTTPS password sign-in, is the only input to this route.
"""
import hashlib
import re
import secrets
from datetime import timedelta

from django.conf import settings
from django.contrib.auth import login
from django.http import HttpResponseForbidden
from django.shortcuts import redirect
from django.utils import timezone
from django.utils.crypto import constant_time_compare

from swarm.middleware import is_shared_preview_user
from swarm.models import RememberedOwnerBrowser
from swarm.utils.env_utils import env_flag

COOKIE = "__Host-oswarm-owner-browser"
MAX_AGE = 30 * 24 * 60 * 60


def available(request):
    return (
        env_flag("SWARM_REMEMBER_OWNER_BROWSER", default=False)
        and request.is_secure()
        and settings.SESSION_COOKIE_SECURE
        and settings.CSRF_COOKIE_SECURE
    )


def _digest(token):
    return hashlib.sha256(token.encode("ascii")).hexdigest()


def _raw(request):
    token = request.COOKIES.get(COOKIE, "")
    return token if isinstance(token, str) and re.fullmatch(r"[A-Za-z0-9_-]{43}", token) else ""


def _eligible(user):
    return user.is_authenticated and user.is_active and not is_shared_preview_user(user) and user.has_usable_password()


def _valid(request):
    if not available(request) or request.user.is_authenticated:
        return None
    token = _raw(request)
    if not token:
        return None
    row = RememberedOwnerBrowser.objects.select_related("user").filter(
        token_hash=_digest(token), expires_at__gt=timezone.now()
    ).first()
    if (not row or not _eligible(row.user)
        or row.staff != row.user.is_staff or row.superuser != row.user.is_superuser
        or not constant_time_compare(row.auth_hash, row.user.get_session_auth_hash())):
        return None
    return row


def can_sign_in(request):
    return _valid(request) is not None


def _cookie(response, token, expiry):
    remaining = max(0, int((expiry - timezone.now()).total_seconds()))
    response.set_cookie(COOKIE, token, max_age=remaining, path="/",
                        secure=True, httponly=True, samesite="Strict")


def enroll(request, response, user):
    """Call exclusively after successful normal password authentication."""
    if not available(request) or not _eligible(user):
        return
    previous = _raw(request)
    if previous:
        RememberedOwnerBrowser.objects.filter(token_hash=_digest(previous)).delete()
    token = secrets.token_urlsafe(32)
    expiry = timezone.now() + timedelta(seconds=MAX_AGE)
    RememberedOwnerBrowser.objects.create(
        user=user, token_hash=_digest(token), expires_at=expiry,
        auth_hash=user.get_session_auth_hash(), staff=user.is_staff, superuser=user.is_superuser,
    )
    _cookie(response, token, expiry)


def sign_in(request, destination):
    row = _valid(request)
    if not row:
        return HttpResponseForbidden("Trusted login unavailable. Sign in with your password.")
    token = secrets.token_urlsafe(32)
    # Claim the exact current credential once. Concurrent/replayed requests
    # cannot both authenticate; expiry is absolute, not extended by rotation.
    if RememberedOwnerBrowser.objects.filter(
        pk=row.pk, token_hash=row.token_hash, expires_at__gt=timezone.now()
    ).update(token_hash=_digest(token)) != 1:
        return HttpResponseForbidden("Trusted login unavailable. Sign in with your password.")
    login(request, row.user, backend="django.contrib.auth.backends.ModelBackend")
    request.session.cycle_key()
    response = redirect(destination)
    _cookie(response, token, row.expires_at)
    return response


def forget(request, response):
    """Revoke only the credential presented by this browser."""
    token = _raw(request)
    if available(request) and token:
        RememberedOwnerBrowser.objects.filter(token_hash=_digest(token)).delete()
        response.delete_cookie(COOKIE, path="/", samesite="Strict")
