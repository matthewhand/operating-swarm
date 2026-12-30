"""Native OpenRig contract behavior; no provider inference or live endpoint."""

import json
from contextlib import asynccontextmanager
from types import SimpleNamespace
from uuid import uuid4

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient, APIRequestFactory, force_authenticate

from swarm.core import remotes
from swarm.core.remote_harness import capabilities_for
from swarm.models import ChatMessage
from swarm.remotes import openrig as bridge

RIG = "demo-rig"
SENDER = "core-bridge@" + RIG
TARGET = "core-worker@" + RIG
REMOTE = "openrig-demo"
PROMPT = "Return the harmless fixture result."


def result(body, error=False):
    return SimpleNamespace(
        isError=error,
        structuredContent=body if error else {},
        content=[SimpleNamespace(type="text", text=json.dumps(body))],
    )


class NativeContract:
    def __init__(self):
        self.items = {}
        self.calls = []
        self.tools = {"rig_team", "rig_queue_show", "rig_queue_create"}
        self.fail_after_create = False
        self.refuse_show = False
        self.takes_requests = True

    async def list_tools(self, *, cursor=None):
        assert cursor is None
        return SimpleNamespace(
            tools=[SimpleNamespace(name=n) for n in self.tools], nextCursor=None
        )

    async def call_tool(self, name, args):
        self.calls.append((name, args.copy()))
        if name == "rig_team":
            assert args == {"rigId": RIG}
            return result(
                {
                    "rig": {"name": RIG, "id": "native-rig-id"},
                    "seats": [
                        {"session": SENDER},
                        {
                            "session": TARGET,
                            "activity": "working",
                            "takesRequests": self.takes_requests,
                            "logicalId": "core.worker",
                            "pod": "core",
                            "role": "verification",
                            "runtime": "codex",
                            "kind": "agent",
                            "reportsTo": ["core.lead"],
                            "delegatesTo": [],
                        },
                    ],
                }
            )
        ref = args["qitemId"]
        if name == "rig_queue_show":
            if self.refuse_show:
                return result({"code": "out_of_scope", "status": 403}, True)
            if ref not in self.items:
                return result({"code": "qitem_not_found", "status": 404}, True)
            return result(
                {
                    "item": {
                        **self.items[ref],
                        "createdBy": {"seat": SENDER, "you": True},
                    },
                    "viewer": {"seat": SENDER, "you": True},
                    "transitions": [],
                }
            )
        assert name == "rig_queue_create"
        if ref in self.items:
            raise AssertionError("duplicate create attempted")
        assert args["destination"] == TARGET
        self.items[ref] = {
            "qitemId": ref,
            "sourceSession": SENDER,
            "destinationSession": TARGET,
            "state": "pending",
            "body": args["body"],
            "resolution": None,
        }
        if self.fail_after_create:
            self.fail_after_create = False
            raise ConnectionError("fixture lost the receipt")
        return result(self.items[ref])


@pytest.fixture
def setup_bridge(monkeypatch, tmp_path, transactional_db):  # noqa: ARG001
    user = get_user_model().objects.create_user(username="openrig-owner", is_staff=True)
    config = {
        "remotes": {
            REMOTE: {
                "kind": "openrig",
                "openrig_bridge": {
                    "owner_key": f"u{user.pk}",
                    "rig": RIG,
                    "sender": SENDER,
                    "endpoint": "http://127.0.0.1:1/mcp",
                    "token_env": "OSWARM_OPENRIG_TEST_TOKEN",
                },
            }
        }
    }
    monkeypatch.setenv("OSWARM_OPENRIG_TEST_TOKEN", "disposable-test-token")
    monkeypatch.setattr(
        remotes,
        "load_raw_config",
        lambda *_a, **_kw: (config, tmp_path / "config.json"),
    )
    native = NativeContract()

    @asynccontextmanager
    async def session(connection, timeout):
        assert 0 < timeout <= 60
        assert connection.owner == f"u{user.pk}"
        assert connection.sender == SENDER
        yield native

    monkeypatch.setattr(bridge, "native_session", session)

    def invoke(op, account=user, **kwargs):
        client = APIClient()
        client.force_login(account)
        return client.post(
            "/v1/remotes/" + REMOTE + "/operate/", {"op": op, **kwargs}, format="json"
        )

    return user, native, invoke, config


def test_exact_roster_capability_and_owner_scope(setup_bridge):
    user, native, invoke, config = setup_bridge
    other = get_user_model().objects.create_user(username="other", is_staff=True)
    regular = get_user_model().objects.create_user(username="regular")
    assert invoke("openrig-team", account=other).status_code == 403
    assert invoke("openrig-team", account=regular).status_code == 403
    assert not native.calls
    response = invoke("openrig-team")
    assert response.status_code == 200
    assert response.data["data"]["seats"] == [
        {
            "id": TARGET,
            "name": TARGET,
            "activity": "working",
            "sessionStatus": "unknown",
            "runtime": "codex",
            "automatic_pickup": None,
            "takesRequests": True,
            "logicalId": "core.worker",
            "pod": "core",
            "role": "verification",
            "kind": "agent",
            "reportsTo": ["core.lead"],
            "delegatesTo": [],
        }
    ]
    assert response.data["data"]["native_rig_id"] == "native-rig-id"
    assert response.data["data"]["can_submit"]
    assert response["Cache-Control"] == "private, no-store"
    assert not capabilities_for("openrig").send
    assert not capabilities_for("openrig").sessions
    assert not capabilities_for("openrig").tasks
    assert capabilities_for("openrig").native_queue is True
    assert "native_queue" not in capabilities_for("hermes").as_dict()
    assert not remotes.operate(REMOTE, "send", prompt=PROMPT, config=config).ok
    assert all(name != "rig_queue_create" for name, _ in native.calls)


def test_native_receipt_replay_completion_and_nonanswer(setup_bridge):
    user, native, invoke, config = setup_bridge
    request_id = str(uuid4())
    args = {"request_id": request_id, "target": TARGET, "prompt": PROMPT}
    first = invoke("openrig-submit", **args).data
    assert first["ok"] and first["data"]["accepted"] and not first["data"]["answered"]
    assert first["data"]["result"] is None
    ref = first["data"]["qitem_id"]
    assert ChatMessage.objects.filter(sender="status", extra__qitem_id=ref).count() == 1
    assert invoke("openrig-submit", **args).data["data"]["qitem_id"] == ref
    assert sum(name == "rig_queue_create" for name, _ in native.calls) == 1
    native.items[ref].update(
        state="done", closureReason="canceled", resolution="not an answer"
    )
    assert not invoke("openrig-result", request_id=request_id, target=TARGET).data[
        "data"
    ]["answered"]
    native.items[ref].update(
        closureReason="no-follow-on",
        resolution="native worker result",
        closingTransition={"actorSession": TARGET},
    )
    done = invoke("openrig-result", request_id=request_id, target=TARGET).data["data"]
    assert (
        done["answered"]
        and done["result"] == "native worker result"
        and done["source"] == SENDER
    )
    row = ChatMessage.objects.get(extra__qitem_id=ref)
    assert (
        row.sender == "status"
        and row.extra["openrig_receipt"]["result"] == "native worker result"
    )
    assert not ChatMessage.objects.filter(sender="assistant").exists()
    assert (
        invoke("openrig-submit", **{**args, "prompt": "different intent"}).data["gap"]
        == "openrig_conflict"
    )


def test_lost_native_receipt_and_erased_remote_never_duplicate(setup_bridge):
    user, native, invoke, config = setup_bridge
    request_id = str(uuid4())
    args = {"request_id": request_id, "target": TARGET, "prompt": PROMPT}
    native.fail_after_create = True
    first = invoke("openrig-submit", **args).data
    assert first["ok"]
    ref = first["data"]["qitem_id"]
    del native.items[ref]
    retry = invoke("openrig-submit", **args).data
    assert not retry["ok"] and retry["gap"] == "openrig_unknown"
    assert sum(name == "rig_queue_create" for name, _ in native.calls) == 1


def test_denied_or_invalid_target_and_read_scope_never_create(setup_bridge):
    user, native, invoke, config = setup_bridge
    args = {"request_id": str(uuid4()), "target": TARGET, "prompt": PROMPT}
    native.refuse_show = True
    assert not invoke("openrig-submit", **args).data["ok"]
    native.refuse_show = False
    native.takes_requests = False
    assert not invoke("openrig-submit", **args).data["ok"]
    assert not invoke(
        "openrig-submit", **{**args, "request_id": str(uuid4()), "target": SENDER}
    ).data["ok"]
    assert not invoke("openrig-result", **{**args, "request_id": str(uuid4())}).data[
        "ok"
    ]
    assert not any(name == "rig_queue_create" for name, _ in native.calls)


def test_revoked_owner_or_route_at_create_boundary(setup_bridge, monkeypatch):
    user, native, invoke, config = setup_bridge
    old = native.call_tool

    async def revoke_after_team(name, args):
        response = await old(name, args)
        if name == "rig_team":
            config["remotes"][REMOTE]["openrig_bridge"]["endpoint"] = (
                "http://127.0.0.1:2/mcp"
            )
        return response

    monkeypatch.setattr(native, "call_tool", revoke_after_team)
    assert not invoke(
        "openrig-submit", request_id=str(uuid4()), target=TARGET, prompt=PROMPT
    ).data["ok"]
    assert not any(name == "rig_queue_create" for name, _ in native.calls)


@pytest.mark.parametrize(
    "url",
    [
        "http://192.0.2.1/mcp",
        "https://example.test/mcp?key=x",
        "https://user:pass@example.test/mcp",
        "https://example.test/not-mcp",
    ],
)
def test_unsafe_remote_endpoint_refused_without_request(setup_bridge, url):
    user, native, invoke, config = setup_bridge
    config["remotes"][REMOTE]["openrig_bridge"]["endpoint"] = url
    assert invoke("openrig-team").data["gap"] == "openrig_configuration"
    assert native.calls == []


def test_done_receipt_from_foreign_closer_is_not_target_answer(setup_bridge):
    _, native, invoke, _ = setup_bridge
    rid = str(uuid4())
    ref = invoke("openrig-submit", request_id=rid, target=TARGET, prompt=PROMPT).data[
        "data"
    ]["qitem_id"]
    native.items[ref].update(
        state="done",
        closureReason="no-follow-on",
        resolution="foreign actor result",
        closingTransition={"actorSession": "unrelated@" + RIG},
    )
    receipt = invoke("openrig-result", request_id=rid, target=TARGET).data["data"]
    assert not receipt["answered"] and receipt["result"] is None


def test_source_grant_identity_must_be_verified_by_native_read(
    setup_bridge, monkeypatch
):
    _, native, invoke, _ = setup_bridge
    old = native.call_tool

    async def foreign_identity(name, args):
        response = await old(name, args)
        if name == "rig_queue_show" and not response.isError:
            body = json.loads(response.content[0].text)
            body["item"]["createdBy"] = {"you": False}
            body["viewer"] = {"seat": SENDER, "you": True}
            return result(body)
        return response

    monkeypatch.setattr(native, "call_tool", foreign_identity)
    out = invoke(
        "openrig-submit", request_id=str(uuid4()), target=TARGET, prompt=PROMPT
    ).data
    assert not out["ok"]
    assert sum(name == "rig_queue_create" for name, _ in native.calls) == 1


def test_reopened_native_request_preserves_previous_answer_without_stale_receipt(
    setup_bridge,
):
    _, native, invoke, _ = setup_bridge
    rid = str(uuid4())
    first = invoke("openrig-submit", request_id=rid, target=TARGET, prompt=PROMPT).data[
        "data"
    ]
    ref = first["qitem_id"]
    native.items[ref].update(
        state="done",
        closureReason="no-follow-on",
        resolution="answer one",
        tsUpdated="2026-12-29T10:00:00Z",
        closingTransition={"actorSession": TARGET},
    )
    assert invoke("openrig-result", request_id=rid, target=TARGET).data["data"][
        "answered"
    ]
    native.items[ref].update(
        state="pending", closureReason=None, tsUpdated="2026-12-29T11:00:00Z"
    )
    assert not invoke("openrig-result", request_id=rid, target=TARGET).data["data"][
        "answered"
    ]
    row = ChatMessage.objects.get(extra__qitem_id=ref)
    assert row.extra["openrig_receipt"]["state"] == "pending"
    assert row.extra["openrig_previous_answer"]["result"] == "answer one"
    native.items[ref].update(
        state="done",
        closureReason="no-follow-on",
        resolution="stale",
        tsUpdated="2026-12-29T10:01:00Z",
    )
    invoke("openrig-result", request_id=rid, target=TARGET)
    row.refresh_from_db()
    assert row.extra["openrig_receipt"]["state"] == "pending"


def test_saved_receipts_are_owner_only_and_readable_when_native_token_missing(
    setup_bridge, monkeypatch
):
    _, native, invoke, _ = setup_bridge
    rid = str(uuid4())
    first = invoke("openrig-submit", request_id=rid, target=TARGET, prompt=PROMPT).data[
        "data"
    ]
    calls = len(native.calls)
    monkeypatch.delenv("OSWARM_OPENRIG_TEST_TOKEN")
    saved = invoke("openrig-requests").data["data"]
    assert len(saved["requests"]) == 1
    row = saved["requests"][0]
    assert (
        row["request_id"] == rid and row["target"] == TARGET and row["receipt"] == first
    )
    assert len(native.calls) == calls
    other = get_user_model().objects.create_user(
        username="openrig-other", is_staff=True
    )
    assert invoke("openrig-requests", account=other).status_code == 403


@pytest.mark.django_db(transaction=True)
def test_setup_is_new_identity_with_exact_server_grant(monkeypatch, tmp_path):
    from swarm.remotes import openrig_setup
    from swarm.views.remotes_api import RemotesListView

    admin = get_user_model().objects.create_user(
        username="openrig-admin", is_staff=True, is_superuser=True
    )
    regular = get_user_model().objects.create_user(
        username="openrig-staff", is_staff=True
    )
    config_path = tmp_path / "swarm_config.json"
    config_path.write_text(json.dumps({"remotes": {}, "llm": {}}))
    monkeypatch.setenv("OSWARM_OPENRIG_DEMO_TOKEN", "orm_" + "a" * 43)
    monkeypatch.setattr(
        remotes,
        "load_raw_config",
        lambda *_a, **_kw: (json.loads(config_path.read_text()), config_path),
    )
    monkeypatch.setattr(
        "swarm.core.config_ownership.refresh_app_config", lambda *_a: None
    )
    probes = []

    async def probe(connection):
        probes.append(connection)
        return True

    monkeypatch.setattr(openrig_setup, "probe_setup", probe)

    def create(user, **kwargs):
        client = APIClient()
        client.force_login(user)
        return client.post(
            "/v1/remotes/",
            {
                "kind": "openrig",
                "id": REMOTE,
                "base_url": "http://127.0.0.1:9999/mcp",
                "openrig_rig": RIG,
                "openrig_sender": SENDER,
                **kwargs,
            },
            format="json",
        )

    assert create(regular).status_code == 403
    assert create(admin, api_key_env="DJANGO_SECRET_KEY").status_code == 400
    assert not probes
    response = create(admin)
    assert response.status_code == 201, response.data
    assert response.data["id"] == REMOTE and response.data["kind"] == "openrig"
    assert len(probes) == 1
    saved = json.loads(config_path.read_text())["remotes"][REMOTE]
    assert saved["openrig_bridge"]["token_env"] == "OSWARM_OPENRIG_DEMO_TOKEN"
    assert saved["openrig_bridge"]["owner_key"] == f"u{admin.pk}"
    assert probes[0].token not in config_path.read_text()
    assert create(admin).status_code == 409
    assert len(probes) == 1
    for user, expected in ((admin, True), (regular, False)):
        request = APIRequestFactory().get("/v1/remotes/")
        force_authenticate(request, user=user)
        response = RemotesListView.as_view()(request)
        assert (
            REMOTE in {row["id"] for row in response.data["configured"]}
        ) is expected
        assert response.data["openrig_setup_allowed"] is expected


def test_extended_native_roster_inbox_and_exact_person_answer(setup_bridge):
    user, native, invoke, config = setup_bridge
    native.tools.update({"rig_queue_list", "rig_question_list", "rig_question_answer"})
    bridge_cfg = config["remotes"][REMOTE]["openrig_bridge"]
    bridge_cfg.update({"native_inbox": True, "person": "disposable-owner"})
    old_call = native.call_tool
    answer_calls = []
    valid_question = {
        "qitemId": "qitem-choice1",
        "kind": "ask",
        "from": TARGET,
        "revision": "exact-rev",
        "summary": "A genuine choice",
        "body": "Which result?",
        "answerWith": "choices or words",
        "questions": [
            {
                "id": "color",
                "question": "Color?",
                "options": [
                    {"id": "blue", "label": "Blue"},
                    {"id": "red", "label": "Red"},
                ],
            }
        ],
        "answered": {},
    }

    async def calls(name, args):
        if name == "rig_queue_list":
            assert args == {"mine": True, "all": True, "limit": 50}
            return result(
                [
                    {
                        "qitemId": "qitem-inbound",
                        "sourceSession": TARGET,
                        "destinationSession": SENDER,
                        "state": "pending",
                        "summary": "Incoming",
                    },
                    {
                        "qitemId": "qitem-foreign",
                        "sourceSession": TARGET,
                        "destinationSession": "foreign@other-rig",
                        "state": "pending",
                        "summary": "Do not expose this",
                    },
                ]
            )
        if name == "rig_question_list":
            assert args == {}
            return result(
                {
                    "person": "disposable-owner@external",
                    "items": [
                        valid_question,
                        {
                            **valid_question,
                            "qitemId": "qitem-foreign",
                            "from": "other@foreign-rig",
                        },
                        {
                            "qitemId": "qitem-approval",
                            "kind": "ask",
                            "from": TARGET,
                            "revision": "approval-rev",
                            "body": "Approval only",
                            "answerWith": "words",
                        },
                        {**valid_question, "qitemId": "qitem-runner-permission-actual"},
                        {
                            **valid_question,
                            "qitemId": "qitem-native-permission-tagged",
                            "tags": ["runner-permission"],
                        },
                        {
                            **valid_question,
                            "qitemId": "qitem-unknown-privilege",
                            "kind": "approval",
                        },
                    ],
                }
            )
        if name == "rig_question_answer":
            answer_calls.append(args)
            return result(
                {
                    "ok": True,
                    "outcome": "answered",
                    "qitemId": args["qitemId"],
                    "submitted": args["choices"],
                }
            )
        return await old_call(name, args)

    native.call_tool = calls
    team = invoke("openrig-team").data["data"]
    assert team["can_native_inbox"] and team["can_answer_questions"]
    inbox = invoke("openrig-inbox").data["data"]
    assert [row["qitem_id"] for row in inbox["items"]] == ["qitem-inbound"]
    questions = invoke("openrig-questions").data["data"]
    assert [q["qitem_id"] for q in questions["items"]] == [
        "qitem-choice1",
        "qitem-approval",
        "qitem-runner-permission-actual",
        "qitem-native-permission-tagged",
        "qitem-unknown-privilege",
    ]
    assert questions["items"][0]["can_answer"] is True
    assert all(not q["can_answer"] for q in questions["items"][1:])
    for ref in (
        "qitem-runner-permission-actual",
        "qitem-native-permission-tagged",
        "qitem-unknown-privilege",
    ):
        assert (
            invoke(
                "openrig-answer",
                qitem_id=ref,
                revision="exact-rev",
                question_id="color",
                option_id="blue",
            ).data["ok"]
            is False
        )
    assert (
        invoke(
            "openrig-answer",
            qitem_id="qitem-choice1",
            revision="stale",
            question_id="color",
            option_id="blue",
        ).data["ok"]
        is False
    )
    assert (
        invoke(
            "openrig-answer",
            qitem_id="qitem-foreign",
            revision="exact-rev",
            question_id="color",
            option_id="blue",
        ).data["ok"]
        is False
    )
    assert (
        invoke(
            "openrig-answer",
            qitem_id="qitem-approval",
            revision="approval-rev",
            words="Approve",
        ).data["ok"]
        is False
    )
    assert not answer_calls
    assert (
        invoke(
            "openrig-answer",
            qitem_id="qitem-choice1",
            revision="exact-rev",
            question_id="color",
            option_id="blue",
        ).data["ok"]
        is True
    )
    assert answer_calls == [
        {
            "qitemId": "qitem-choice1",
            "revision": "exact-rev",
            "choices": [{"questionId": "color", "optionId": "blue"}],
        }
    ]
    another = get_user_model().objects.create_user(
        username="openrig-other-person", is_staff=True
    )
    assert invoke("openrig-questions", account=another).status_code == 403


def test_scoped_extended_grant_never_broadens_or_answers_for_wrong_person(setup_bridge):
    user, native, invoke, config = setup_bridge
    cfg = config["remotes"][REMOTE]["openrig_bridge"]
    cfg.update({"native_inbox": True, "person": "expected-person"})
    native.tools.update(
        {"rig_queue_list", "rig_question_list", "rig_question_answer", "rig_up"}
    )
    assert invoke("openrig-team").data["data"]["can_answer_questions"] is False
    assert invoke("openrig-questions").data["ok"] is False
    native.tools.remove("rig_up")
    old_call = native.call_tool

    async def calls(name, args):
        if name == "rig_question_list":
            return result({"person": "different-person@external", "items": []})
        return await old_call(name, args)

    native.call_tool = calls
    response = invoke("openrig-questions")
    assert response.data["ok"] is False
    assert response.data["gap"] == "openrig_person"
