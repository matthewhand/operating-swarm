"""#2426: Track C — Bounded nonblocking CLI model cache and remote targets.

Verifies:
1. Nonblocking cached defaults: no subprocess on request path with synthetic slow probes (<50ms).
2. Bounded worker pool & concurrency: MAX_PROBE_WORKERS <= 4.
3. Stale-while-revalidate and cache invalidation: invalidate_probe_cache honestly surfaces stale data
   and schedules background refresh.
4. Remote target schema preservation: id, kind, auth, and routing are preserved across normalization
   and resolution.
5. CliAgentModelsView request path is nonblocking.
"""

from __future__ import annotations

import sys
import time
from unittest.mock import MagicMock
import pytest

from swarm.core import cli_catalog
from swarm.core.cli_models import (
    MAX_PROBE_WORKERS,
    _PROBE_EXECUTOR,
    _RESULT_CACHE,
    ListModelsResult,
    _remember,
    clear_probe_cache,
    invalidate_probe_cache,
    list_models_all,
    list_models_for_picker,
    list_models_many,
)
from swarm.core.cli_remote import (
    list_remote_boxes,
    normalize_remote_endpoint,
    public_remote_endpoint,
    resolve_cli_remote,
)
from swarm.views.api_views import CliAgentModelsView

PY = sys.executable


def test_bounded_worker_pool_concurrency():
    """Executor must be strictly bounded (max_workers=4) to prevent subprocess saturation."""
    assert MAX_PROBE_WORKERS == 4
    assert _PROBE_EXECUTOR._max_workers == 4


def test_no_subprocess_on_request_path_synthetic_slow_probe(monkeypatch, tmp_path):
    """A 3-second synthetic slow CLI must return in <50ms when nonblocking=True."""
    slow_script = tmp_path / "slow_probe.py"
    slow_script.write_text("import time\ntime.sleep(3.0)\nprint('slow-model-id')\n")

    monkeypatch.setitem(cli_catalog.LIST_MODELS, "synthetic_slow", [PY, str(slow_script)])
    monkeypatch.setitem(cli_catalog.CLI_MODELS, "synthetic_slow", ["preset-1", "preset-2"])

    clear_probe_cache()

    start = time.monotonic()
    # nonblocking=True represents the HTTP request path
    result = list_models_for_picker("synthetic_slow", nonblocking=True)
    duration = time.monotonic() - start

    # Must return immediately without waiting 3 seconds
    assert duration < 0.05, f"Probe took {duration:.3f}s; request path must be nonblocking"
    assert result.models == ["preset-1", "preset-2"]
    assert "background probe in flight" in (result.warning or "")


def test_cache_invalidation_and_stale_serving(monkeypatch, tmp_path):
    """Invalidating cache marks entry stale; nonblocking read serves stale and triggers refresh."""
    clear_probe_cache()
    _remember(ListModelsResult(cli="grok", models=["initial-cached-model"]))

    # Initially fresh
    assert list_models_for_picker("grok", nonblocking=True).models == ["initial-cached-model"]

    # Invalidate grok
    invalidate_probe_cache("grok")
    assert _RESULT_CACHE["grok"].ts == 0.0

    # Script for refreshed probe
    refreshed_script = tmp_path / "fresh_probe.py"
    refreshed_script.write_text("print('refreshed-model-id')\n")
    monkeypatch.setitem(cli_catalog.LIST_MODELS, "grok", [PY, str(refreshed_script)])

    # Stale read returns existing models immediately without waiting
    t0 = time.monotonic()
    res = list_models_for_picker("grok", nonblocking=True)
    assert time.monotonic() - t0 < 0.05
    assert res.models == ["initial-cached-model"]

    # Allow background refresh to complete
    time.sleep(0.4)
    res_after = list_models_for_picker("grok", nonblocking=True)
    assert "refreshed-model-id" in res_after.models


def test_remote_targets_preserve_id_kind_auth_and_routing():
    """Normalization and resolution must preserve remote target ID, kind, auth, and routing (#2426)."""
    raw_spec = {
        "id": "remote-target-alpha",
        "box": "remote-target-alpha",
        "host": "remote.lan",
        "port": 4096,
        "kind": "serve",
        "auth": "basic",
        "username": "admin",
        "password_env": "REMOTE_SECRET_ENV",
        "routing": {"region": "us-east", "priority": 10},
    }

    normalized = normalize_remote_endpoint(raw_spec)
    assert normalized is not None
    assert normalized["id"] == "remote-target-alpha"
    assert normalized["kind"] == "serve"
    assert normalized["auth"] == "basic"
    assert normalized["routing"] == {"region": "us-east", "priority": 10}
    assert normalized["host"] == "remote.lan"
    assert normalized["port"] == 4096
    assert normalized["username"] == "admin"
    assert normalized["password_env"] == "REMOTE_SECRET_ENV"

    public = public_remote_endpoint(normalized)
    assert public is not None
    assert public["id"] == "remote-target-alpha"
    assert public["kind"] == "serve"
    assert public["auth"] == "basic"
    assert public["routing"] == {"region": "us-east", "priority": 10}

    # Verify list_remote_boxes preserves target schema
    config = {
        "cli_remote_boxes": {
            "remote-target-alpha": raw_spec,
        }
    }
    boxes = list_remote_boxes(config)
    assert "remote-target-alpha" in boxes
    box_entry = boxes["remote-target-alpha"]
    assert box_entry["id"] == "remote-target-alpha"
    assert box_entry["kind"] == "serve"
    assert box_entry["auth"] == "basic"
    assert box_entry["routing"] == {"region": "us-east", "priority": 10}

    # Verify resolve_cli_remote preserves normalized attributes
    resolved = resolve_cli_remote("opencode", config=config, params={"remote": "remote-target-alpha"})
    assert resolved is not None
    assert resolved["id"] == "remote-target-alpha"
    assert resolved["kind"] == "serve"
    assert resolved["auth"] == "basic"
    assert resolved["routing"] == {"region": "us-east", "priority": 10}


def test_cli_agent_models_view_is_nonblocking_with_slow_probe(monkeypatch, tmp_path):
    """GET /v1/cli-agents/<cli>/models must never block on request thread."""
    slow_script = tmp_path / "slow_view_probe.py"
    slow_script.write_text("import time\ntime.sleep(2.5)\nprint('slow-view-model')\n")
    monkeypatch.setitem(cli_catalog.LIST_MODELS, "view_test_cli", [PY, str(slow_script)])

    clear_probe_cache()

    view = CliAgentModelsView()
    request = MagicMock()
    request.query_params = {}
    request.user = MagicMock(is_authenticated=True)

    t0 = time.monotonic()
    response = view.get(request, cli="view_test_cli")
    dt = time.monotonic() - t0

    assert dt < 0.05, f"View response took {dt:.3f}s; must be nonblocking on request thread"
    assert response.status_code == 200
    assert response.data["cli"] == "view_test_cli"
    assert "background probe in flight" in response.data.get("warning", "")


def test_completed_empty_pi_probe_is_not_perpetually_pending(monkeypatch):
    clear_probe_cache()
    _remember(ListModelsResult(cli="pi", models=[], warning="No model IDs"))
    monkeypatch.setattr("swarm.core.cli_models._schedule_refresh", lambda *_: pytest.fail("restarted"))
    assert list_models_for_picker("pi", nonblocking=True).warning == "No model IDs"
    clear_probe_cache()
