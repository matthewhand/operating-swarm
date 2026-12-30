"""Private browser entry and sign-in retries, with no dependency on a local build."""

from html import unescape
from re import findall
from urllib.parse import parse_qs, urlsplit

import pytest

from swarm.views import web_views

pytestmark = pytest.mark.django_db


@pytest.fixture(autouse=True)
def private_ui(monkeypatch, tmp_path):
    monkeypatch.setenv("SWARM_WEB_REQUIRE_LOGIN", "1")
    monkeypatch.setenv("SWARM_ALLOW_ANONYMOUS", "0")
    monkeypatch.delenv("ALLOW_TESTUSER_AUTOLOGIN", raising=False)
    (tmp_path / "index.html").write_text("<html>app</html>", encoding="utf-8")
    monkeypatch.setattr(web_views, "_get_frontend_path", lambda: tmp_path)


@pytest.mark.parametrize(
    "path",
    [
        "/",
        "/?blueprint=support",
        "/chat",
        "/chat/",
        "/agents",
        "/agents/",
        "/chat?remote=demo&session=test%2F1",
    ],
)
def test_signed_out_entry_preserves_destination(client, django_user_model, path):
    response = client.get(path)
    assert response.status_code == 302
    login = urlsplit(response.url)
    assert login.path == "/login/"
    assert parse_qs(login.query)["next"] == [path]
    assert "no-store" in response["Cache-Control"]
    assert "Cookie" in response["Vary"]
    assert client.get(response.url).status_code == 200

    client.force_login(django_user_model.objects.create_user("sample"))
    assert client.get(path).content == b"<html>app</html>"
    client.logout()
    assert client.head(path).url == response.url


def test_fallback_redirects_before_mounting_spa(rf):
    # The catch-all URL is registered only if a build exists at server start.
    from django.contrib.auth.models import AnonymousUser

    request = rf.get("/fleet")
    request.user = AnonymousUser()
    response = web_views.spa_fallback_view(request)
    assert response.status_code == 302
    assert parse_qs(urlsplit(response.url).query)["next"] == ["/fleet"]


@pytest.mark.parametrize("throttled", [False, True])
def test_retry_restores_support_chat(client, django_user_model, monkeypatch, throttled):
    destination = "/?blueprint=support&session=test%2F1"
    credentials = {"username": "sample", "password": "test-only"}
    django_user_model.objects.create_user(**credentials)
    with monkeypatch.context() as patch:
        patch.setattr(web_views, "_login_is_throttled", lambda *_: throttled)
        response = client.post(
            "/login/", {"username": "sample", "password": "wrong", "next": destination}
        )
    assert response.status_code == (429 if throttled else 200)
    values = findall(r'name="next" value="([^"]*)"', response.content.decode())
    assert values and all(unescape(value) == destination for value in values)
    retry = client.post("/login/", {**credentials, "next": unescape(values[-1])})
    assert retry.url == destination
    assert client.get(retry.url).content == b"<html>app</html>"


def test_non_spa_routes_keep_their_own_responses(client):
    for url in ("/health", "/login/", "/accounts/login/", "/favicon.ico"):
        assert client.get(url).status_code == 200
    for url in ("/chat/thread/", "/chat/raw-context/"):
        response = client.get(url)
        assert response.status_code in (401, 403)
        assert response["Content-Type"].startswith("application/json")
    assert client.get("/v1/remotes/").status_code != 302


@pytest.mark.parametrize("flag", [None, "0"])
def test_public_default_and_opt_out(client, monkeypatch, flag):
    if flag is None:
        monkeypatch.delenv("SWARM_WEB_REQUIRE_LOGIN")
    else:
        monkeypatch.setenv("SWARM_WEB_REQUIRE_LOGIN", flag)
    assert client.get("/?blueprint=support").content == b"<html>app</html>"
