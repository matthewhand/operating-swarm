"""Browser requests must receive the correct API error before doing any work."""

import pytest
from django.contrib.auth import get_user_model
from django.test import Client

CHAT_READS = ("/chat/thread/", "/chat/raw-context/", "/chat/context-usage/")
CHAT_WRITES = (
    "/chat/thread/",
    "/chat/compact/",
    "/v1/chat/compact",
    "/v1/chat/compact/",
    "/chat/context-start/",
    "/chat/summary/toggle-context/",
)


@pytest.fixture(autouse=True)
def disable_preview(monkeypatch):
    monkeypatch.setenv("SWARM_ALLOW_ANONYMOUS", "0")


@pytest.mark.django_db
@pytest.mark.parametrize("expired", [False, True], ids=["signed-out", "expired-cookie"])
def test_session_json_routes_never_send_the_login_document(expired):
    browser = Client(enforce_csrf_checks=True)
    if expired:
        browser.force_login(get_user_model().objects.create_user("expired"))
        session = browser.session
        session.set_expiry(-60)
        session.save()
    login = browser.get("/login/")
    csrf = browser.cookies["csrftoken"].value
    assert login.status_code == 200
    assert login["Content-Type"].startswith("text/html")

    for path in (*CHAT_READS, "/api/sessions/", "/settings/api/"):
        response = browser.get(path, follow=True)
        assert response.redirect_chain == []
        assert response.status_code == 401, path
        assert response.json()["error"] == "Please sign in and try again."
    for path in (*CHAT_WRITES, "/agent-creator/validate/"):
        response = browser.post(path, {}, content_type="application/json", HTTP_X_CSRFTOKEN=csrf)
        assert response.status_code == 401, path
        assert response.json()["error"] == "Please sign in and try again."
        assert "Location" not in response

    document = browser.get("/settings/")
    assert document.status_code == 302
    assert document["Location"].startswith("/login/")


@pytest.mark.django_db
def test_csrf_and_framework_errors_keep_status_and_api_contract():
    browser = Client(enforce_csrf_checks=True)
    browser.force_login(get_user_model().objects.create_user("owner"))
    response = browser.post("/chat/thread/", {}, content_type="application/json")
    assert response.status_code == 403
    assert "Access denied" in response.json()["error"]

    wrong_method = browser.get("/chat/compact/")
    assert wrong_method.status_code == 405
    assert wrong_method["Allow"] == "POST"
    assert wrong_method.json()["error"] == "Method not allowed."
    for prefix in ("/v1", "/api"):
        missing = browser.get(f"{prefix}/missing-api-contract-test/")
        assert missing.status_code == 404
        assert "not found" in missing.json()["error"]
    docs = browser.get("/api/schema/swagger-ui/")
    assert docs.status_code == 200
    assert docs["Content-Type"].startswith("text/html")


@pytest.mark.django_db
@pytest.mark.parametrize(
    "payload, content_type",
    [(b"", "application/json"), (b'{"incomplete"', "application/json"),
     (b'\xff', "application/json"), (b"null", "application/json"),
     (b"[]", "application/json"), (b"unexpected", "text/plain")],
)
def test_malformed_chat_writes_are_rejected_before_using_a_conversation(
    client, monkeypatch, payload, content_type
):
    def unexpected(*args, **kwargs):
        pytest.fail("Malformed payload reached conversation resolution")

    monkeypatch.setattr("swarm.core.chat_store.normalize_agent_id", unexpected)
    client.force_login(get_user_model().objects.create_user("owner"))
    for path in CHAT_WRITES:
        response = client.post(path, payload, content_type=content_type, CONTENT_TYPE=content_type)
        assert response.status_code == 400, path
        assert response.json()["error"] == "Expected a JSON object."

    for method in (client.post, client.patch):
        invalid_scope = method(
            "/chat/thread/", {"conversation_id": [], "action": "clear"},
            content_type="application/json",
        )
        assert invalid_scope.status_code == 400
        assert invalid_scope.json()["error"] == "conversation_id must be a string."


@pytest.mark.django_db
def test_creator_rejects_non_object_json_and_accepts_an_authenticated_object(client):
    client.force_login(get_user_model().objects.create_user("owner"))
    route = "/agent-creator/validate/"
    invalid = client.post(route, b"[]", content_type="application/json")
    assert invalid.status_code == 400
    assert invalid.json()["error"] == "Expected a JSON object."
    valid = client.post(route, {"code": "x = 1"}, content_type="application/json")
    assert valid.status_code == 200
    assert valid.json()["success"] is True

