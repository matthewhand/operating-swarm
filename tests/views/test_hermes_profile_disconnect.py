"""Connection disconnect is a guarded config edit, not upstream or history removal."""
from pathlib import Path
from unittest.mock import patch
import json

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient
from swarm.core import remotes

pytestmark = pytest.mark.django_db

def config(tmp_path):
    p=tmp_path/"swarm_config.json"
    data={"llm":{},"remotes":{
        "hermes-os":{"kind":"hermes","base_url":"http://localhost:18642/p/operatingswarm","api_key":"${HERMES_OS_KEY}"},
        "hermes-worker":{"kind":"hermes","base_url":"http://localhost:18642/p/worker","api_key":"${HERMES_WORKER_KEY}"},
        "nemo":{"kind":"hermes","base_url":"http://localhost:8642","api_key":"${NEMO_KEY}"},
    }}
    p.write_text(json.dumps(data))
    return p,data

def test_group_disconnect_exact_snapshot_and_preserves_other_configuration(tmp_path,monkeypatch):
    p,data=config(tmp_path)
    monkeypatch.setattr("swarm.views.blueprint_library_views.get_user_blueprint_library",lambda:{"custom":[]})
    # No unrelated history file is touched.
    history=tmp_path/"existing-chat.json";history.write_text('{"id":"hermes-worker"}')
    with pytest.raises(remotes.RemoteError,match="changed"):
        remotes.delete_hermes_profile_connection("hermes-os",("hermes-os",),config_path=p)
    assert json.loads(p.read_text())==data
    members,_=remotes.delete_hermes_profile_connection("hermes-os",("hermes-worker","hermes-os"),config_path=p)
    assert members==("hermes-os","hermes-worker")
    remaining=json.loads(p.read_text())
    assert remaining["remotes"]=={"nemo":data["remotes"]["nemo"]}
    assert history.read_text()=='{"id":"hermes-worker"}'

def test_dependent_role_agent_refuses_before_write(tmp_path,monkeypatch):
    p,data=config(tmp_path)
    monkeypatch.setattr("swarm.views.blueprint_library_views.get_user_blueprint_library",lambda:{"custom":[{"remote":{"id":"hermes-worker"}}]})
    with pytest.raises(remotes.RemoteError,match="Agents still use"):
        remotes.delete_hermes_profile_connection("hermes-os",("hermes-os","hermes-worker"),config_path=p)
    assert json.loads(p.read_text())==data

def test_group_disconnect_requires_operator_and_exact_member_request(settings):
    settings.ENABLE_API_AUTH=False
    url="/v1/remotes/hermes-os/?connection=hermes&profile=hermes-os&profile=hermes-worker"
    with patch("swarm.core.remotes.delete_hermes_profile_connection",return_value=(("hermes-os","hermes-worker"),Path("/tmp/config"))) as delete:
        for user in [None,get_user_model().objects.create_user("regular"),get_user_model().objects.create_user("swarm-anon-preview",is_staff=True)]:
            c=APIClient()
            if user:c.force_login(user)
            assert c.get("/v1/remotes/").json()["hermes_server_disconnect_allowed"] is False
            assert c.delete(url).status_code==403
        assert not delete.called
        c=APIClient();c.force_login(get_user_model().objects.create_user("operator",is_staff=True))
        assert c.get("/v1/remotes/").json()["hermes_server_disconnect_allowed"] is True
        result=c.delete(url)
        assert result.status_code==200
        assert result.json()["ids"]==["hermes-os","hermes-worker"]
        delete.assert_called_once_with("hermes-os",("hermes-os","hermes-worker"))


@pytest.mark.parametrize("candidate", [
    "http://gateway.test:18642/p/%77orker",
    "http://gateway.test:18642/p/alpha/../worker",
    "http://gateway.test:18642/p/..",
    "http://@gateway.test:18642/p/worker",
])
def test_profile_group_does_not_normalize_ambiguous_path_or_auth(candidate):
    from types import SimpleNamespace
    from swarm.core.hermes_profile_connections import profile_members

    rows = [
        SimpleNamespace(id="primary", kind="hermes", base_url="http://gateway.test:18642/p/primary"),
        SimpleNamespace(id="other", kind="hermes", base_url=candidate),
    ]
    assert profile_members(rows, "primary") == ()
