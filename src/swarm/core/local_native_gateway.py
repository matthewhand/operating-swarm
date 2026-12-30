"""Operator-scoped, uncached proof for one native Pi local gateway route.

A provider/model label is not proof of an upstream. The operator may opt in
with a private metadata-only policy file in server environment; chat params
and agent env overrides cannot grant this authority. Read the effective
gateway model and router metadata before each inherited native dispatch.
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import stat
from typing import Any
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, build_opener

from swarm.core.grok_route_policy import known_grok_route

POLICY_ENV = "SWARM_LOCAL_NATIVE_GATEWAY_POLICY"
ERROR = "The native Pi default has no current verified local gateway route. Choose an explicit model or configure the operator's local route policy."


def policy_enabled() -> bool:
    return bool(os.environ.get(POLICY_ENV))



def inherited_transport_refused(adapter, config: dict, params: dict) -> bool:
    """The opt-in proof covers only an inherited raw Pi invocation."""
    from swarm.core.pi_native_default import _model_option

    if not policy_enabled() or not adapter.config.provider_default_model or _model_option(adapter.config.cmd):
        return False
    pi_cfg = (config.get("cli_agents") or {}).get("pi") or {}
    mode = params.get("acp_mode") or pi_cfg.get("acp_mode") or pi_cfg.get("cli_mode")
    return mode != "raw"

def _file_key(path: Path) -> tuple:
    data = path.stat()
    return (data.st_dev, data.st_ino, data.st_size, data.st_mtime_ns)


def _read_file(path: Path, *, limit: int, json_only=False) -> dict[str, Any]:
    if not path.is_absolute() or not path.is_file() or path.stat().st_size > limit:
        raise ValueError(ERROR)
    if json_only:
        contents = json.loads(path.read_text(encoding="utf-8"))
    else:
        import yaml
        try:
            contents = yaml.safe_load(path.read_text(encoding="utf-8"))
        except yaml.YAMLError as exc:
            raise ValueError(ERROR) from exc
    if not isinstance(contents, dict):
        raise ValueError(ERROR)
    return contents


def _loopback_url(value: Any) -> str:
    if not isinstance(value, str):
        raise ValueError(ERROR)
    u = urlsplit(value)
    if (u.scheme != "http" or u.hostname not in {"127.0.0.1", "::1"}
            or not u.port or u.username or u.password or u.query or u.fragment
            or u.path.rstrip("/") != "/v1"):
        raise ValueError(ERROR)
    host = f"[{u.hostname}]" if ":" in u.hostname else u.hostname
    return f"http://{host}:{u.port}/v1"


def _routes(rows: Any, model: str) -> tuple[tuple[str, str], ...]:
    if not isinstance(rows, list):
        raise ValueError(ERROR)
    out = []
    for entry in rows:
        if not isinstance(entry, dict):
            raise ValueError(ERROR)
        name = entry.get("model_name")
        if name == "*":
            # A wildcard can route a missing model to a different upstream.
            raise ValueError(ERROR)
        if name != model:
            continue
        params = entry.get("litellm_params")
        if not isinstance(params, dict):
            raise ValueError(ERROR)
        backend = params.get("model")
        if (not isinstance(backend, str) or not backend.startswith("custom_openai/")
                or known_grok_route(backend)):
            raise ValueError(ERROR)
        if (params.get("custom_llm_provider") not in (None, "custom_openai")
                or any(params.get(k) for k in ("use_xai_oauth", "use_litellm_proxy",
                    "use_in_pass_through", "fallbacks", "default_fallbacks",
                    "context_window_fallbacks", "content_policy_fallbacks"))):
            raise ValueError(ERROR)
        extra = params.get("extra_body") or {}
        if not isinstance(extra, dict) or set(extra) - {"top_k", "top_p", "temperature", "min_p", "seed", "max_tokens"}:
            raise ValueError(ERROR)
        out.append((backend, _loopback_url(params.get("api_base"))))
    if not out:
        raise ValueError(ERROR)
    return tuple(sorted(out))


def _router_safe(settings: Any, model: str) -> None:
    if not isinstance(settings, dict):
        raise ValueError(ERROR)
    for key in ("fallbacks", "context_window_fallbacks", "content_policy_fallbacks"):
        items = settings.get(key)
        if items is None:
            continue
        if not isinstance(items, list):
            raise ValueError(ERROR)
        for item in items:
            if not isinstance(item, dict) or any(k in (model, "*") for k in item):
                raise ValueError(ERROR)
    if settings.get("default_fallbacks") or settings.get("routing_groups"):
        raise ValueError(ERROR)
    aliases = settings.get("model_group_alias") or {}
    if not isinstance(aliases, dict) or model in aliases or "*" in aliases:
        raise ValueError(ERROR)
    default_params = settings.get("default_litellm_params") or {}
    if not isinstance(default_params, dict) or set(default_params) - {"timeout", "max_retries", "metadata"}:
        raise ValueError(ERROR)


def _policy() -> tuple[Path, Path, str, str, str, tuple[tuple[str, str], ...]]:
    path = Path(os.environ.get(POLICY_ENV, ""))
    if path.is_symlink() or not path.is_absolute() or not path.is_file():
        raise ValueError(ERROR)
    info = path.stat()
    if info.st_uid != os.geteuid() or info.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
        raise ValueError(ERROR)
    d = _read_file(path, limit=65536, json_only=True)
    if set(d) != {"gateway", "provider", "model", "mounted_config", "backends"}:
        raise ValueError(ERROR)
    provider, model = d["provider"], d["model"]
    if (not isinstance(provider, str) or not isinstance(model, str)
            or not provider or not model or "/" in model
            or known_grok_route(provider, model)):
        raise ValueError(ERROR)
    gateway = _loopback_url(d["gateway"])
    config = Path(d["mounted_config"])
    expected = _routes([{"model_name": model, "litellm_params": r} for r in d["backends"]], model)
    return path, config, gateway, provider, model, expected


def candidate_configured() -> bool:
    """A configured candidate still requires actual native and gateway proof."""
    try:
        _, config, _, _, model, expected = _policy()
        d = _read_file(config, limit=2*1024*1024)
        _router_safe(d.get("router_settings") or {}, model)
        _router_safe(d.get("litellm_settings") or {}, model)
        return _routes(d.get("model_list"), model) == expected
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return False


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _get_metadata(url: str) -> dict:
    # No env proxy, credentials, redirects, or inference endpoint.
    opener = build_opener(ProxyHandler({}), _NoRedirect())
    with opener.open(url, timeout=3) as response:
        payload = response.read(8*1024*1024 + 1)
    if len(payload) > 8*1024*1024:
        raise ValueError(ERROR)
    obj = json.loads(payload)
    if not isinstance(obj, dict):
        raise ValueError(ERROR)
    return obj


def _verify_gateway(pin: str, env: dict[str, str], workdir: str, *, read_metadata=_get_metadata) -> None:
    from swarm.core.pi_native_default import _native_default
    from swarm.blueprints.common.cli_fusion_support import routing_env_values

    if any(routing_env_values(env)) or any(env.get(name) for name in (
        "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
    )):
        raise ValueError(ERROR)
    path, config, gateway, provider, model, expected = _policy()
    actual, settings_path, project_path = _native_default(env, workdir)
    models_path = settings_path.parent / "models.json"
    # If the effective native project has a different model, its own helper
    # refuses. The exact provider endpoint must be the policy's loopback URL.
    if actual != pin or pin != f"{provider}/{model}":
        raise ValueError(ERROR)
    files = (path, config, settings_path, models_path)
    before = tuple(_file_key(p) for p in files)
    native = _read_file(models_path, limit=1024*1024, json_only=True)
    p = (native.get("providers") or {}).get(provider) or {}
    models = [x for x in p.get("models", []) if isinstance(x, dict) and x.get("id") == model]
    if (len(models) != 1 or _loopback_url(p.get("baseUrl")) != gateway
            or p.get("api") != "openai-completions"
            or models[0].get("baseUrl") or models[0].get("api")):
        raise ValueError(ERROR)
    mounted = _read_file(config, limit=2*1024*1024)
    _router_safe(mounted.get("router_settings") or {}, model)
    _router_safe(mounted.get("litellm_settings") or {}, model)
    if _routes(mounted.get("model_list"), model) != expected:
        raise ValueError(ERROR)
    origin = gateway[:-3]
    # Re-read live metadata each execution, both sides of router readback.
    if _routes(read_metadata(origin + "/model/info").get("data"), model) != expected:
        raise ValueError(ERROR)
    current = read_metadata(origin + "/router/settings").get("current_values")
    if not isinstance(current, dict) or not {"fallbacks", "context_window_fallbacks", "content_policy_fallbacks", "routing_groups", "model_group_alias", "default_litellm_params"} <= set(current):
        raise ValueError(ERROR)
    _router_safe(current, model)
    if _routes(read_metadata(origin + "/model/info").get("data"), model) != expected:
        raise ValueError(ERROR)
    if before != tuple(_file_key(p) for p in files):
        raise ValueError(ERROR)
    again, settings2, project2 = _native_default(env, workdir)
    if (again, settings2, project2) != (actual, settings_path, project_path):
        raise ValueError(ERROR)


async def require_gateway(pin: str, env: dict[str, str], workdir: str) -> None:
    try:
        await asyncio.to_thread(_verify_gateway, pin, env, workdir)
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
        raise ValueError(ERROR) from exc
