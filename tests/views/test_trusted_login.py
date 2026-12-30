"""Trusted login is a deliberate choice on the configured network."""

import pytest
from django.test import Client

from swarm.middleware import PREVIEW_USERNAME

pytestmark = pytest.mark.django_db
LAN = "192.0.2.0/24"
PEER = "192.0.2.12"
DESTINATION = "/?blueprint=support&session=sample%2F1"
CHOICE = {"trusted_user": PREVIEW_USERNAME, "next": DESTINATION}


@pytest.fixture(autouse=True)
def deployment(monkeypatch, django_user_model):
    monkeypatch.delenv("SWARM_TRUSTED_LOGIN", raising=False)
    monkeypatch.delenv("SWARM_TRUSTED_LOGIN_USERS", raising=False)
    monkeypatch.setenv(
        "SWARM_TRUSTED_LOGIN_NETWORKS", LAN + ",198.51.100.5/32,2001:db8::/64"
    )
    monkeypatch.setenv("SWARM_WEB_REQUIRE_LOGIN", "1")
    monkeypatch.setenv("SWARM_ALLOW_ANONYMOUS", "0")
    django_user_model.objects.get_or_create(
        username=PREVIEW_USERNAME, defaults={"password": "!"}
    )


@pytest.mark.parametrize(
    "address", [PEER, "198.51.100.5", "2001:db8::5", "::ffff:" + PEER]
)
def test_trusted_option_requires_a_click_and_restores_route(address):
    client = Client(REMOTE_ADDR=address)
    assert client.get("/").status_code == 302
    page = client.get("/accounts/login/")
    assert b"Shared preview" in page.content
    assert b"Sign in to continue" not in page.content
    assert "no-store" in page["Cache-Control"]
    assert "_auth_user_id" not in client.session
    response = client.post("/login/", CHOICE)
    assert response.url == DESTINATION
    assert client.get("/login/").wsgi_request.user.username == PREVIEW_USERNAME
    assert client.post("/accounts/logout/").status_code == 302
    assert client.get("/").status_code == 302


@pytest.mark.parametrize("setting", ["", "0", "false", "maybe"])
def test_explicit_disable(client, monkeypatch, setting):
    monkeypatch.setenv("SWARM_TRUSTED_LOGIN", setting)
    assert b"Shared preview" not in client.get("/login/", REMOTE_ADDR=PEER).content
    assert client.post("/login/", CHOICE, REMOTE_ADDR=PEER).status_code == 403


@pytest.mark.parametrize(
    "networks, address",
    [
        ("", PEER),
        (LAN, "198.51.100.6"),
        (LAN, "unknown"),
        (LAN + ",broken", PEER),
        ("0.0.0.0/0", PEER),
        ("::/0", "2001:db8::5"),
    ],
)
def test_outside_or_malformed_configuration_keeps_password_only(
    monkeypatch, networks, address
):
    monkeypatch.setenv("SWARM_TRUSTED_LOGIN_NETWORKS", networks)
    client = Client(REMOTE_ADDR=address)
    body = client.get("/login/").content
    assert b"Shared preview" not in body and b"Sign in to continue" not in body
    assert b'name="password"' in body
    assert client.post("/login/", CHOICE).status_code == 403
    assert "_auth_user_id" not in client.session


def test_choice_is_csrf_protected_and_direct_only():
    assert (
        Client(enforce_csrf_checks=True, REMOTE_ADDR=PEER)
        .post("/login/", CHOICE)
        .status_code
        == 403
    )
    proxy = Client(REMOTE_ADDR=PEER, HTTP_X_FORWARDED_FOR=PEER)
    assert b"Shared preview" not in proxy.get("/login/").content
    assert proxy.post("/login/", CHOICE).status_code == 403


def test_configured_accounts_are_server_checked(monkeypatch, django_user_model):
    client = Client(REMOTE_ADDR=PEER)
    monkeypatch.setenv(
        "SWARM_TRUSTED_LOGIN_USERS", "desk,inactive,staff,root,personal,unknown"
    )
    for name, flags in [
        ("desk", {}),
        ("inactive", {"is_active": False}),
        ("staff", {"is_staff": True}),
        ("root", {"is_superuser": True}),
        ("personal", {"password": "test-only"}),
    ]:
        django_user_model.objects.create_user(name, **flags)
    body = client.get("/login/").content
    assert b'value="desk"' in body
    for name in ["inactive", "staff", "root", "personal", "unknown", PREVIEW_USERNAME]:
        assert f'value="{name}"'.encode() not in body
        assert client.post("/login/", {"trusted_user": name}).status_code == 403
    assert client.post("/login/", {"trusted_user": "desk"}).url == "/"
    assert client.get("/login/").wsgi_request.user.username == "desk"
    assert client.get("/v1/rooms/").status_code == 403
    django_user_model.objects.filter(username="desk").update(is_staff=True)
    assert client.get("/").status_code == 302


def test_network_change_ends_only_trusted_session(django_user_model):
    client = Client(REMOTE_ADDR=PEER)
    assert client.post("/login/", CHOICE).status_code == 302
    assert client.get("/", REMOTE_ADDR="203.0.113.2").status_code == 302
    assert "_auth_user_id" not in client.session
    user = django_user_model.objects.create_user("personal", password="test-only")
    client.force_login(user)
    assert client.get("/login/", REMOTE_ADDR="203.0.113.2").wsgi_request.user == user
    assert client.post("/login/", CHOICE).status_code == 403
    assert client.get("/login/").wsgi_request.user == user


def test_retry_keeps_choice_and_destination(client):
    page = client.post(
        "/login/",
        {"username": "nobody", "password": "wrong", "next": DESTINATION},
        REMOTE_ADDR=PEER,
    )
    assert b"Shared preview" in page.content
    assert (
        page.content.count(b'next" value="/?blueprint=support&amp;session=sample%2F1"')
        == 2
    )


def test_explicit_network_policy_replaces_debug_preview(
    monkeypatch, client, django_user_model
):
    from swarm.middleware import swarm_allow_anonymous

    monkeypatch.delenv("SWARM_ALLOW_ANONYMOUS")
    assert not swarm_allow_anonymous(PEER, debug=True, testing=False)
    client.force_login(django_user_model.objects.get(username=PREVIEW_USERNAME))
    assert client.get("/", REMOTE_ADDR="203.0.113.2").status_code == 302
    assert "_auth_user_id" not in client.session


@pytest.mark.django_db(transaction=True)
@pytest.mark.asyncio
async def test_reconnecting_outside_network_ends_before_chat(settings):
    from asgiref.sync import sync_to_async
    from channels.testing import WebsocketCommunicator

    from swarm.asgi import application

    browser = Client(REMOTE_ADDR=PEER)
    response = await sync_to_async(browser.post)("/login/", CHOICE)
    assert response.status_code == 302
    key = settings.SESSION_COOKIE_NAME
    headers = [
        (b"host", b"localhost"),
        (b"origin", b"http://localhost"),
        (b"cookie", f"{key}={browser.cookies[key].value}".encode()),
    ]
    socket = WebsocketCommunicator(
        application, "/ws/ai-demo/network-check/", headers=headers
    )
    socket.scope["client"] = ("203.0.113.2", 0)
    assert (await socket.connect())[0]
    assert (await socket.receive_output())["code"] == 4401
    await socket.disconnect()


@pytest.fixture
def remembered_settings(settings, monkeypatch):
    settings.SESSION_COOKIE_SECURE = True
    settings.CSRF_COOKIE_SECURE = True
    monkeypatch.setenv("SWARM_REMEMBER_OWNER_BROWSER", "1")


@pytest.mark.parametrize("expire_session_before_forget", [False, True])
def test_remembered_browser_authenticates_exact_account_with_normal_permissions(
    remembered_settings, django_user_model, expire_session_before_forget, settings
):
    from swarm.models import RememberedOwnerBrowser
    from swarm.remembered_owner import COOKIE
    from swarm.middleware import is_shared_preview_user
    owner = django_user_model.objects.create_user("owner", password="fixture-password", is_staff=True)
    other = django_user_model.objects.create_user("other", password="fixture-password")
    c = Client(REMOTE_ADDR=PEER)
    # LAN-only visitor cannot choose a privileged account, even with the new action.
    assert c.post("/login/", {"remembered_owner": "1", "username": "owner"}, secure=True).status_code == 403
    assert c.post("/login/", {"username":"owner","password":"fixture-password","remember_owner":"1"}, secure=True).status_code == 302
    token = c.cookies[COOKIE].value
    cookie = c.cookies[COOKIE]
    assert cookie["secure"] and cookie["httponly"] and cookie["samesite"] == "Strict"
    row = RememberedOwnerBrowser.objects.get()
    assert row.user_id == owner.pk and token not in row.token_hash
    expected = c.get("/v1/rooms/", secure=True).status_code
    assert expected != 403
    assert c.post("/accounts/logout/", secure=True).status_code == 302
    assert b"Remembered account" in c.get("/login/", secure=True).content
    # Submitted username is irrelevant: credential identifies only owner.
    assert c.post("/login/", {"remembered_owner":"1", "username":other.username}, secure=True).status_code == 302
    request = c.get("/login/", secure=True).wsgi_request
    assert request.user == owner and not is_shared_preview_user(request.user)
    assert c.get("/v1/rooms/", secure=True).status_code == expected
    assert c.cookies[COOKIE].value != token
    replay = Client(REMOTE_ADDR=PEER)
    replay.cookies[COOKIE] = token
    assert replay.post("/login/", {"remembered_owner":"1"}, secure=True).status_code == 403
    if expire_session_before_forget:
        # Expiring the Django session leaves the remembered browser cookie valid.
        del c.cookies[settings.SESSION_COOKIE_NAME]
        assert b"Remembered account" in c.get("/login/", secure=True).content
    assert c.post("/accounts/logout/", {"forget_owner":"1"}, secure=True).status_code == 302
    assert not RememberedOwnerBrowser.objects.exists()
    assert c.post("/login/", {"remembered_owner":"1"}, secure=True).status_code == 403


@pytest.mark.parametrize("changed", ["password","inactive","role","expired","revoked"])
def test_remembered_browser_denies_revoked_or_changed_account(remembered_settings,django_user_model,changed):
    from swarm.models import RememberedOwnerBrowser
    from django.utils import timezone
    user = django_user_model.objects.create_user("account",password="fixture-password")
    c = Client(REMOTE_ADDR=PEER)
    assert c.post("/login/",{"username":"account","password":"fixture-password","remember_owner":"1"},secure=True).status_code == 302
    assert c.post("/accounts/logout/",secure=True).status_code == 302
    if changed == "password": user.set_password("different"); user.save()
    elif changed == "inactive": user.is_active=False; user.save()
    elif changed == "role": user.is_staff=True; user.save()
    elif changed == "expired": RememberedOwnerBrowser.objects.update(expires_at=timezone.now())
    else: RememberedOwnerBrowser.objects.all().delete()
    assert c.post("/login/",{"remembered_owner":"1"},secure=True).status_code == 403
    assert "_auth_user_id" not in c.session


def test_remembered_browser_requires_https_csrf_and_normal_password(remembered_settings,django_user_model):
    from swarm.models import RememberedOwnerBrowser
    from swarm.remembered_owner import COOKIE
    django_user_model.objects.create_user("account",password="fixture-password")
    c = Client(REMOTE_ADDR=PEER)
    assert c.post("/login/",{"username":"account","password":"fixture-password","remember_owner":"1"}).status_code == 302
    assert COOKIE not in c.cookies and not RememberedOwnerBrowser.objects.exists()
    assert c.post("/accounts/logout/").status_code == 302
    assert c.post("/login/", {**CHOICE,"remember_owner":"1"}, secure=True).status_code == 302
    assert c.get("/v1/rooms/",secure=True).status_code == 403
    assert COOKIE not in c.cookies
    assert Client(enforce_csrf_checks=True,REMOTE_ADDR=PEER).post("/login/",{"remembered_owner":"1"},secure=True).status_code == 403


def test_normal_password_account_switch_without_opt_in_clears_previous_browser(
    remembered_settings, django_user_model
):
    from swarm.models import RememberedOwnerBrowser
    django_user_model.objects.create_user("first", password="fixture-password")
    django_user_model.objects.create_user("second", password="fixture-password")
    c = Client(REMOTE_ADDR=PEER)
    assert c.post("/login/",{"username":"first","password":"fixture-password","remember_owner":"1"},secure=True).status_code == 302
    assert c.post("/accounts/logout/",secure=True).status_code == 302
    assert c.post("/login/",{"username":"second","password":"fixture-password"},secure=True).status_code == 302
    assert not RememberedOwnerBrowser.objects.exists()
    assert c.post("/accounts/logout/",secure=True).status_code == 302
    assert c.post("/login/",{"remembered_owner":"1"},secure=True).status_code == 403


def test_reserved_account_collision_does_not_break_normal_sign_in(django_user_model):
    preview = django_user_model.objects.get(username=PREVIEW_USERNAME)
    preview.set_password("synthetic-fixture-password")
    preview.save(update_fields=["password"])
    original = preview.password
    client = Client(REMOTE_ADDR=PEER)
    page = client.get("/login/")
    assert page.status_code == 200
    assert b"Shared preview" not in page.content
    assert client.post("/login/", CHOICE).status_code == 403
    preview.refresh_from_db()
    assert preview.password == original
