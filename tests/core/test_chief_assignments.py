"""Chief assignment readback must never create, recover or infer a delegation."""

import threading
from unittest.mock import Mock

import pytest

from swarm.core import delegation_registry as dr
from swarm.core import team_rosters


@pytest.fixture(autouse=True)
def roster(monkeypatch):
    roster = {"id": "demo", "chief_of_staff_id": "lead", "members": [
        {"id": who, "name": who.title(), "kind": "api", "source": "blueprint:" + who}
        for who in ("lead", "reader", "leftout")
    ]}
    monkeypatch.setattr(team_rosters, "resolve_roster", lambda team: roster if team == "demo" else None)
    return roster


@pytest.mark.django_db
def test_read_without_ownership_is_empty(client, django_user_model, tmp_path, monkeypatch):
    from swarm.models import ChatConversation

    registry = dr.DelegationRegistry(store=dr.DelegationStore(tmp_path))
    monkeypatch.setattr(dr, "_registry", registry)
    monkeypatch.setattr(registry, "_maybe_recover", Mock(side_effect=AssertionError("recovery on read")))
    url = "/chat/coordination/?team=demo&chief=lead&conversation_id=team-demo"
    user = django_user_model.objects.create_user("reader")
    client.force_login(user)
    assert client.get(url).status_code == 404
    chat = ChatConversation.objects.create(student=user, conversation_id="team-demo", agent_id="team-demo")
    assert client.get(url).json() == {"assignments": []}
    assert client.get(url.replace("=lead", "=reader")).status_code == 404
    assert client.get(url.replace("team-demo", "team-other")).status_code == 404
    client.force_login(django_user_model.objects.create_user("elsewhere"))
    assert client.get(url).status_code == 404
    client.force_login(user)
    chat.agent_id = "other"
    chat.save()
    assert client.get(url).status_code == 404
    registry._maybe_recover.assert_not_called()


@pytest.mark.django_db
def test_assignment_snapshot_uses_one_roster_read(client, django_user_model, monkeypatch, roster):
    from swarm.models import ChatConversation

    user = django_user_model.objects.create_user("reader")
    client.force_login(user)
    ChatConversation.objects.create(student=user, conversation_id="team-demo", agent_id="team-demo")
    resolve = Mock(side_effect=[roster, None])
    monkeypatch.setattr(team_rosters, "resolve_roster", resolve)
    response = client.get("/chat/coordination/", {"team": "demo", "chief": "lead", "conversation_id": "team-demo"})
    assert response.status_code == 200
    assert response.json() == {"assignments": []}
    resolve.assert_called_once_with("demo")


@pytest.mark.django_db
def test_assignment_snapshot_reports_index_unavailable(client, django_user_model, tmp_path, monkeypatch):
    import errno
    from pathlib import Path

    from swarm.models import ChatConversation

    registry = dr.DelegationRegistry(store=dr.DelegationStore(tmp_path))
    monkeypatch.setattr(dr, "_registry", registry)
    original_iterdir = Path.iterdir

    def faulty_iterdir(path):
        if path.is_relative_to(tmp_path / "assigned"):
            raise OSError(errno.EIO, "synthetic read failure")
        return original_iterdir(path)

    monkeypatch.setattr(Path, "iterdir", faulty_iterdir)
    user = django_user_model.objects.create_user("reader")
    client.force_login(user)
    ChatConversation.objects.create(student=user, conversation_id="team-demo", agent_id="team-demo")
    response = client.get("/chat/coordination/", {"team": "demo", "chief": "lead", "conversation_id": "team-demo"})
    assert response.status_code == 503
    assert response.json() == {"error": "Assignments are temporarily unavailable."}


def test_live_assignment_is_durable_scoped_and_read_only(tmp_path, roster, monkeypatch):
    from swarm.core.coordination import chief_turn, report_activity, snapshot

    clock = [300.]
    store = dr.DelegationStore(tmp_path)
    reg = dr.DelegationRegistry(store=store, clock=lambda: clock[0])
    owner = {"user_key": "u1", "agent_id": "team-demo", "conversation_id": "team-demo"}
    args = (owner, "demo", "lead")
    entered, release, blocked, handoff, gone, stop = [threading.Event() for _ in range(6)]
    ran = []

    def worker():
        ran.append(True)
        entered.set()
        assert release.wait(10)
        report_activity("blocked", title="Review", reason="Waiting for notes")
        blocked.set()
        assert handoff.wait(10)
        report_activity("handed_off")
        gone.set()
        stop.wait(10)
        return "hidden text"

    def read(r=reg):
        return snapshot(*args, registry=r, now=clock[0])

    try:
        with chief_turn(*args, "lead"):
            handle = reg.submit(parent="turn", agent_id="reader", label="alias", query="hidden prompt", work=worker)
        assert entered.wait(4)
        assert [row["worker"] for row in read()] == ["reader"]
        assert read()[0]["state"] == "working"
        assert "hidden" not in str(read()) and "alias" not in str(read())
        assert not snapshot({**owner, "user_key": "u2"}, "demo", "lead", registry=reg)
        assert not snapshot({**owner, "conversation_id": "team-other"}, "demo", "lead", registry=reg)
        assert not snapshot(owner, "demo", "leftout", registry=reg)
        roster["members"][1]["source"] = "blueprint:replacement"
        assert not read()
        roster["members"][1]["source"] = "blueprint:reader"
        clock[0] += 120
        assert read()[0]["state"] == "unknown"
        release.set()
        assert blocked.wait(4)
        assert read()[0]["reason"] == "Waiting for notes"
        restored = dr.DelegationRegistry(store=store)
        monkeypatch.setattr(restored, "_maybe_recover", Mock(side_effect=AssertionError("restarted")))
        assert read(restored)[0]["state"] == "blocked"
        handoff.set()
        assert gone.wait(4)
        assert not read()
        assert not read(restored)
        assert ran == [True]
    finally:
        release.set()
        handoff.set()
        stop.set()
    assert reg.resolve(handle, wait=3).status == "done"
    assert not read()


@pytest.mark.parametrize("state", ["working", "idle", "blocked", "stalled", "failed", "unknown"])
def test_end_of_assignment_removes_each_owned_state(tmp_path, state):
    from swarm.core.coordination import chief_turn, report_activity, snapshot

    reg = dr.DelegationRegistry(store=dr.DelegationStore(tmp_path))
    owner = {"user_key": "u1", "agent_id": "team-demo", "conversation_id": "team-demo"}
    args = (owner, "demo", "lead")
    ready, end = threading.Event(), threading.Event()

    def work():
        report_activity(state, title="Review")
        ready.set()
        end.wait(5)
        if state == "failed":
            raise ValueError("fixture failure")
        return "ok"

    with chief_turn(*args, "lead"):
        handle = reg.submit(parent="turn", agent_id="reader", label="Reader", query="Q", work=work)
    try:
        assert ready.wait(3)
        assert snapshot(*args, registry=reg)[0]["state"] == state
        if state == "blocked":
            reg.cancel(handle)
    finally:
        end.set()
    leg = reg.resolve(handle, wait=3)
    assert leg.terminal
    assert not snapshot(*args, registry=reg)


@pytest.mark.parametrize(("target", "worker"), [("all", "reader"), ("leftout", "reader"), ("lead", "lead"), ("lead", "missing")])
def test_unassigned_seats_are_not_inferred(tmp_path, target, worker):
    from swarm.core.coordination import chief_turn

    reg = dr.DelegationRegistry(store=dr.DelegationStore(tmp_path))
    owner = {"user_key": "u1", "agent_id": "team-demo", "conversation_id": "team-demo"}
    with chief_turn(owner, "demo", target, "lead"):
        handle = reg.submit(parent="test", agent_id=worker, label="Reader", query="Q", work=lambda: "ok")
    assert not reg.resolve(handle, wait=3).coordination


def test_handed_off_leg_cannot_be_reissued_after_restart(tmp_path):
    from swarm.core.coordination import chief_turn, report_activity

    store = dr.DelegationStore(tmp_path)
    reg = dr.DelegationRegistry(store=store)
    owner = {"user_key": "u1", "agent_id": "team-demo", "conversation_id": "team-demo"}
    signal, stop = threading.Event(), threading.Event()

    def work():
        report_activity("handed_off")
        signal.set()
        stop.wait(5)
        return "handed off"

    with chief_turn(owner, "demo", "lead", "lead"):
        handle = reg.submit(parent="turn", agent_id="reader", label="Reader", query="Q", work=work)
    try:
        assert signal.wait(3)
        recovered = dr.DelegationRegistry(store=store)
        run = Mock(return_value="unwanted retry")
        recovered.register_resolver(lambda _: run)
        assert recovered.recover() == 0
        run.assert_not_called()
        assert store.load(handle).status == "cancelled"
    finally:
        stop.set()
    reg.resolve(handle, wait=3)
