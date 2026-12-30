"""Mailbox and PR-merge deliveries need an identity to be retry-safe.

Signed GitHub webhooks are deduplicated by ``X-GitHub-Delivery`` in the durable
delivery ledger. The two unsigned inbound delivery paths were not:
``POST /v1/routines/mailbox-message/`` and ``POST /v1/routines/github-merge/``.
A retried request re-fired every matching routine, appended a second turn, and
charged the seat's token budget again — the same damage the webhook path is
protected from, on the two paths a queue runner or an impatient operator
actually retries.

The key is chosen per path, because "one delivery" means different things:

- **mailbox — client-supplied, required for the guarantee.** An agent may
  legitimately send the same text twice, so a content hash here would suppress
  a real second message. No id means no dedupe, which is the behaviour from
  before any deduplication and never a surprise.
- **PR merge — client-supplied *and* an occurrence key** ``owner/repo#number``.
  A pull request is merged at most once, so that key is a real event identity,
  not a heuristic. It is not a content hash, so a redelivery whose ``merged_at``
  or ``merged_by`` differs is still recognised.

Contracts:
- the same client key fires nothing the second time and reports it as
  ``deduplicated`` rather than a bare ``count: 0``;
- two *concurrent* identical deliveries produce ONE effect;
- the ledger namespaces do not collide with the GitHub-webhook keys in the same
  file, and a hostile id is not a key;
- the dedupe check is not an auth bypass: an unauthenticated request is still
  refused whether or not its key was already delivered;
- a delivery that fails releases its claim, so the retry can have another go.
"""

from __future__ import annotations

import json
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from django.test import override_settings
from rest_framework.test import APIClient

from swarm.core import routines as store

pytestmark = pytest.mark.django_db

MESSAGE_ID = "3f9a2c40-1d5e-4a7b-9c11-00000000c0de"
MERGE_ID = "3f9a2c40-1d5e-4a7b-9c11-0000000f0000"


@pytest.fixture(autouse=True)
def _isolate(tmp_path, monkeypatch):
    monkeypatch.setenv("SWARM_AGENT_ROUTINES_PATH", str(tmp_path / "agent_routines.json"))
    store.reset_routines_cache()
    store.set_instruction_runner(None)
    store.set_live_instruction_runner(None)
    yield
    store.reset_routines_cache()
    store.set_instruction_runner(None)
    store.set_live_instruction_runner(None)


@pytest.fixture
def api_client():
    client = APIClient()
    from django.conf import settings

    if getattr(settings, "SWARM_API_KEY", None):
        client.credentials(HTTP_AUTHORIZATION=f"Bearer {settings.SWARM_API_KEY}")
    return client


def _mailbox_routine(agent="codey", sender="support", pattern="prove"):
    return store.create_routine(
        agent,
        {
            "name": "Prove",
            "instruction": "Handle the mailbox note.",
            "trigger": {"kind": "mailbox_message", "sender": sender, "pattern": pattern},
        },
    )


def _merge_routine(agent="codey", owner_repo="owner/repo"):
    return store.create_routine(
        agent,
        {
            "name": "Ship",
            "instruction": "Note the merge.",
            "trigger": {"kind": "github_pr_merged", "owner_repo": owner_repo},
        },
    )


def _merge_payload(number=17, **extra):
    return {
        "action": "closed",
        "pull_request": {"merged": True, "number": number, **extra.pop("pr", {})},
        "repository": {"full_name": "owner/repo"},
        "sender": {"login": "mona"},
        **extra,
    }


def _history(agent, routine_id):
    return store.get_routine(agent, routine_id)["history"]


# --- mailbox: a client-supplied key makes a retry one effect ---------------------


def test_a_repeated_mailbox_delivery_id_fires_nothing_the_second_time():
    created = _mailbox_routine()
    payload = {"sender": "support", "content": "please prove the remote health"}

    first = store.deliver_mailbox_message(payload, delivery_id=MESSAGE_ID)
    second = store.deliver_mailbox_message(payload, delivery_id=MESSAGE_ID)

    assert len(first) == 1
    assert first.deduplicated is False
    assert second == []
    assert second.deduplicated is True
    # One turn, one budget charge, one history row — not two.
    assert len(_history("codey", created["id"])) == 1
    assert len(store.fired_prompts()) == 1


def test_a_mailbox_delivery_without_a_key_still_fires_every_time():
    """Deliberate: mailbox text is not an identity, so no key means no dedupe."""
    created = _mailbox_routine()
    payload = {"sender": "support", "content": "please prove the remote health"}

    assert len(store.deliver_mailbox_message(payload)) == 1
    assert len(store.deliver_mailbox_message(payload)) == 1

    # An agent may legitimately send the same text twice.
    assert len(_history("codey", created["id"])) == 2
    assert len(store.fired_prompts()) == 2


def test_two_concurrent_identical_mailbox_deliveries_produce_one_effect():
    created = _mailbox_routine()
    payload = {"sender": "support", "content": "please prove the remote health"}
    outcomes: list[store.DeliveryOutcome] = []
    lock = threading.Lock()
    start = threading.Barrier(6)

    def deliver() -> None:
        start.wait(timeout=10)
        got = store.deliver_mailbox_message(payload, delivery_id=MESSAGE_ID)
        with lock:
            outcomes.append(got)

    with ThreadPoolExecutor(max_workers=6) as pool:
        futures = [pool.submit(deliver) for _ in range(6)]
        for future in futures:
            future.result()

    assert sum(len(o) for o in outcomes) == 1, "the claim must serialise the racers"
    assert sum(1 for o in outcomes if o.deduplicated) == 5
    assert len(_history("codey", created["id"])) == 1
    assert len(store.fired_prompts()) == 1


def test_different_mailbox_keys_are_different_messages():
    _mailbox_routine()
    payload = {"sender": "support", "content": "please prove the remote health"}

    assert len(store.deliver_mailbox_message(payload, delivery_id="msg-1")) == 1
    assert len(store.deliver_mailbox_message(payload, delivery_id="msg-2")) == 1
    assert len(store.fired_prompts()) == 2


def test_a_mailbox_delivery_that_failed_releases_its_claim(monkeypatch):
    """A delivery that never completed is not "done" — the retry can re-run."""
    _mailbox_routine()
    payload = {"sender": "support", "content": "please prove the remote health"}

    def _boom(_event):
        raise OSError("Could not lock agent routines.")

    with monkeypatch.context() as patch:
        patch.setattr(store, "_deliver_mailbox_message", _boom)
        with pytest.raises(OSError):
            store.deliver_mailbox_message(payload, delivery_id="retry-me")

    assert len(store.deliver_mailbox_message(payload, delivery_id="retry-me")) == 1
    assert len(store.fired_prompts()) == 1


# --- PR merge: an occurrence key, so even a keyless connector is safe -----------


def test_a_retried_merge_of_the_same_pull_request_fires_nothing_the_second_time():
    created = _merge_routine()

    first = store.deliver_github_pr_merged(_merge_payload())
    second = store.deliver_github_pr_merged(_merge_payload())

    assert len(first) == 1
    assert second == []
    assert second.deduplicated is True
    assert len(_history("codey", created["id"])) == 1
    assert len(store.fired_prompts()) == 1


def test_a_merge_redelivery_with_different_fields_is_still_the_same_merge():
    """The occurrence key is not a content hash, so this is recognised."""
    created = _merge_routine()

    assert len(store.deliver_github_pr_merged(_merge_payload())) == 1
    # Same merge, redelivered by a connector that filled in more fields.
    assert store.deliver_github_pr_merged(
        _merge_payload(pr={"merged_at": "2026-02-01T10:00:00Z", "merged_by": {"login": "mona"}})
    ) == []
    assert len(_history("codey", created["id"])) == 1


def test_a_different_pull_request_still_fires():
    created = _merge_routine()

    assert len(store.deliver_github_pr_merged(_merge_payload(number=17))) == 1
    assert len(store.deliver_github_pr_merged(_merge_payload(number=18))) == 1
    assert len(_history("codey", created["id"])) == 2


def test_a_merge_payload_with_no_pull_request_number_is_not_claimed():
    """No occurrence to name, so no key — the behaviour without deduplication."""
    created = _merge_routine()
    payload = {"owner_repo": "owner/repo", "actor": "octocat"}

    assert len(store.deliver_github_pr_merged(payload)) == 1
    assert len(store.deliver_github_pr_merged(payload)) == 1
    assert len(_history("codey", created["id"])) == 2


def test_a_merge_client_id_dedupes_a_payload_that_names_no_pull_request():
    created = _merge_routine()
    payload = {"owner_repo": "owner/repo", "actor": "octocat"}

    assert len(store.deliver_github_pr_merged(payload, delivery_id=MERGE_ID)) == 1
    assert store.deliver_github_pr_merged(payload, delivery_id=MERGE_ID) == []
    assert len(_history("codey", created["id"])) == 1


def test_two_concurrent_identical_merge_deliveries_produce_one_effect():
    created = _merge_routine()
    payload = _merge_payload()
    outcomes: list[store.DeliveryOutcome] = []
    lock = threading.Lock()
    start = threading.Barrier(6)

    def deliver() -> None:
        start.wait(timeout=10)
        got = store.deliver_github_pr_merged(payload)
        with lock:
            outcomes.append(got)

    with ThreadPoolExecutor(max_workers=6) as pool:
        futures = [pool.submit(deliver) for _ in range(6)]
        for future in futures:
            future.result()

    assert sum(len(o) for o in outcomes) == 1
    assert len(_history("codey", created["id"])) == 1
    assert len(store.fired_prompts()) == 1


# --- the keys themselves --------------------------------------------------------


def test_the_channels_do_not_collide_in_the_one_ledger(tmp_path):
    """A mailbox id must not be able to suppress a webhook (or a merge)."""
    _mailbox_routine()
    _merge_routine()

    store.deliver_mailbox_message(
        {"sender": "support", "content": "please prove x"}, delivery_id="shared-id"
    )
    store.deliver_github_pr_merged(_merge_payload(number=17), delivery_id="shared-id")
    store.deliver_github_event(
        {"action": "opened", "issue": {"number": 1}, "repository": {"full_name": "owner/repo"}},
        event_header="issues",
        delivery_id="shared-id",
    )

    keys = json.loads(store.delivery_log_path().read_text(encoding="utf-8"))["keys"]
    assert "mailbox:id:shared-id" in keys
    assert "merge:id:shared-id" in keys
    assert "id:shared-id" in keys
    # And the three are three separate claims: nothing above suppressed anything.
    assert "shared-id" not in json.dumps(
        json.loads((tmp_path / "agent_routines.json").read_text(encoding="utf-8"))
    )


def test_a_hostile_delivery_id_is_not_a_key():
    assert store.request_delivery_id({"delivery_id": "a" * 5000}, "") == ""
    assert store.request_delivery_id({"delivery_id": "drop\ntable"}, "") == ""
    assert store.request_delivery_id({"delivery_id": ""}, "has spaces") == ""
    assert store.mailbox_delivery_keys(delivery_id="a" * 5000) == []
    # A usable id at the next position is still found.
    assert store.request_delivery_id({"delivery_id": ""}, "abc-123") == "abc-123"
    assert store.request_delivery_id({"message_id": "m-1"}) == "m-1"
    assert store.request_delivery_id({"id": "i-1"}) == "i-1"
    assert store.request_delivery_id(None) == ""


def test_the_pull_request_number_must_be_a_real_number():
    for bogus in (0, -1, "seventeen", True, None, 10**12, "1.5"):
        assert store._pull_request_number({"pull_request": {"number": bogus}}) == ""
        assert store.pr_merge_delivery_keys(
            {"owner_repo": "owner/repo", "pull_request": {"number": bogus}}
        ) == []
    assert store._pull_request_number({"pull_request": {"number": 17}}) == "17"
    assert store._pull_request_number({"pr_number": 18}) == "18"
    assert store._pull_request_number({}) == ""


def test_the_occurrence_key_names_the_paired_repository():
    keys = store.pr_merge_delivery_keys(
        {"repository": {"full_name": "acme/widgets"}, "pull_request": {"merged": True, "number": 4}}
    )
    assert keys == ["merge:pr:acme/widgets#4"]


# --- the API surface ------------------------------------------------------------


def test_the_mailbox_endpoint_reports_a_duplicate_rather_than_a_bare_zero(api_client):
    created = api_client.post(
        "/v1/agents/codey/routines/",
        {
            "name": "Mailbox prove",
            "instruction": "Handle it.",
            "trigger": {"kind": "mailbox_message", "sender": "support", "pattern": "prove"},
        },
        format="json",
    ).json()

    first = api_client.post(
        "/v1/routines/mailbox-message/",
        {"sender": "support", "content": "please prove remote"},
        format="json",
        HTTP_IDEMPOTENCY_KEY="http-msg-1",
    )
    assert first.status_code == 200
    assert first.json()["count"] == 1
    assert first.json()["deduplicated"] is False

    second = api_client.post(
        "/v1/routines/mailbox-message/",
        {"sender": "support", "content": "please prove remote"},
        format="json",
        HTTP_IDEMPOTENCY_KEY="http-msg-1",
    )
    assert second.status_code == 200
    assert second.json()["deduplicated"] is True
    assert second.json()["count"] == 0
    assert len(store.get_routine("codey", created["id"])["history"]) == 1


def test_the_mailbox_endpoint_accepts_a_body_delivery_id(api_client):
    _mailbox_routine()
    for field in ("delivery_id", "message_id", "id"):
        store.reset_routines_cache()
        body = {"sender": "support", "content": "please prove x", field: f"body-{field}"}
        assert api_client.post("/v1/routines/mailbox-message/", body, format="json").json()["count"] == 1
        assert api_client.post("/v1/routines/mailbox-message/", body, format="json").json()["deduplicated"] is True


def test_the_merge_endpoint_reports_a_duplicate(api_client):
    api_client.post(
        "/v1/agents/codey/routines/",
        {
            "name": "Ship",
            "instruction": "Note the merge.",
            "trigger": {"kind": "github_pr_merged", "owner_repo": "owner/repo"},
        },
        format="json",
    )
    payload = _merge_payload()

    first = api_client.post("/v1/routines/github-merge/", payload, format="json")
    assert first.status_code == 200
    assert first.json()["count"] == 1
    assert first.json()["deduplicated"] is False

    second = api_client.post("/v1/routines/github-merge/", payload, format="json")
    assert second.status_code == 200
    assert second.json()["deduplicated"] is True
    assert second.json()["count"] == 0


def test_a_merge_whose_ledger_cannot_be_locked_answers_500(api_client):
    """Fails closed: the client must retry rather than get a silent success."""
    _merge_routine()

    def _busy(_keys):
        raise OSError("Could not lock the GitHub delivery record.")

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(store, "_claim_delivery", _busy)
        resp = api_client.post("/v1/routines/github-merge/", _merge_payload(), format="json")
    assert resp.status_code == 500
    assert store.fired_prompts() == []


# --- the dedupe check is not an auth bypass --------------------------------------


def test_an_unauthenticated_duplicate_is_still_refused(api_client):
    """Auth runs before any key is read, so dedupe cannot become a way in.

    With ``ENABLE_API_AUTH`` on, a *delivered* key must not turn a forbidden
    request into a 200. A 200 here would let anyone probe which deliveries this
    install has already processed.
    """
    from swarm.permissions import HasValidTokenOrSession
    from swarm.views.routines_api import (
        GithubRoutineMergeAPIView,
        MailboxRoutineMessageAPIView,
    )

    mailbox = _mailbox_routine()
    merge = _merge_routine()
    # Deliver both once, so both keys are already in the ledger.
    api_client.post(
        "/v1/routines/mailbox-message/",
        {"sender": "support", "content": "please prove x", "delivery_id": "secret-1"},
        format="json",
    )
    api_client.post(
        "/v1/routines/github-merge/",
        _merge_payload(delivery_id="secret-2"),
        format="json",
    )

    auth_on = override_settings(
        ENABLE_API_AUTH=True, SWARM_API_KEY="tok", SWARM_API_KEYS=["tok"]
    )
    with auth_on, pytest.MonkeyPatch.context() as patch:
        patch.setattr(MailboxRoutineMessageAPIView, "permission_classes", [HasValidTokenOrSession])
        patch.setattr(GithubRoutineMergeAPIView, "permission_classes", [HasValidTokenOrSession])
        anonymous = APIClient()
        for url, body in (
            ("/v1/routines/mailbox-message/", {"sender": "support", "content": "please prove x", "delivery_id": "secret-1"}),
            ("/v1/routines/github-merge/", _merge_payload(delivery_id="secret-2")),
        ):
            resp = anonymous.post(url, body, format="json")
            assert resp.status_code in (401, 403), f"{url} let an anonymous duplicate through"

    # A refused duplicate had no side effect: the one delivered turn is still
    # the only one, on both the mailbox and the merge routine.
    assert len(_history("codey", mailbox["id"])) == 1
    assert len(_history("codey", merge["id"])) == 1
    assert len(store.fired_prompts()) == 2
