"""A model edit remains attached to the selected bot and its current provider."""

from copy import deepcopy

import pytest

from swarm.core import remotes


@pytest.mark.parametrize("scenario", ["confirmed", "busy", "stale", "unknown", "unconfirmed", "shared", "concurrent"])
def test_bot_model_is_scoped_and_read_back(monkeypatch, scenario, tmp_path):
    monkeypatch.setenv("SWARM_CHAT_DIR", str(tmp_path))
    cfg = {"remotes": {"desk": {"kind": "omb", "base_url": "https://example.invalid"}}}
    if scenario != "shared":
        cfg["remotes"]["desk"]["exclusive_bot_models"] = True
    selected = {"instanceId": "one", "model": "small", "effort": "low"}
    bots = [{"id": "target", "modelSelection": selected}, {"id": "sibling", "modelSelection": dict(selected)}]
    patches = []

    def request(method, url, *, body=None, **kwargs):
        if method == "PATCH":
            patches.append((url, body))
            if scenario != "unconfirmed":
                bots[0]["modelSelection"] = body["modelSelection"]
            return remotes.HttpResult(200, {})
        if url.endswith("/api/instances"):
            return remotes.HttpResult(200, {"instances": [{
                "instanceId": "one", "snapshot": {"state": "available"},
                "models": {"default": "small", "options": [{"id": "large"}]},
            }]})
        return remotes.HttpResult(200, {"bots": deepcopy(bots)})

    monkeypatch.setattr(remotes, "http_json", request)
    params = {"target": "target", "config": cfg}
    catalog = remotes.operate("desk", "bot-models", **params)
    assert catalog.ok and catalog.data["models"] == ["small", "large"]
    if scenario == "busy":
        bots[0]["busy"] = True
    elif scenario == "stale":
        selected["effort"] = "high"
    if scenario == "concurrent":
        from filelock import FileLock

        def busy(*args, **kwargs):
            import filelock
            raise filelock.Timeout("busy")

        monkeypatch.setattr(FileLock, "acquire", busy)
    result = remotes.operate(
        "desk", "set-bot-model", model_view=catalog.data["view"],
        remote_model="foreign" if scenario == "unknown" else "large", **params,
    )
    assert result.ok == (scenario == "confirmed")
    if scenario in {"confirmed", "unconfirmed"}:
        assert patches == [("https://example.invalid/api/bots/target", {
            "requireAvailableModel": True,
            "modelSelection": {"instanceId": "one", "model": "large", "effort": "low"},
        })]
    else:
        assert not patches
    assert bots[1]["modelSelection"]["model"] == "small"
