"""Inherit Pi's native user profile instead of a stale generated mixed pin.

Only a known generated configuration is migrated. A user model choice is
not overwritten. At dispatch we resolve and verify the current exact native
default with the same executable, effective environment and workspace.
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import re
from typing import Any

GENERATED_PI_CMD = ("pi", "-p", "--mode", "text", "--model", "litellm-fly/orchestration")
_GENERATED_NOTE = "argv resolved by the repo's host_cli_path(), which scans nvm newest-first."
_MODEL_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:/@+#-]{0,200}$")
_PROVIDER_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$")


def _option_end(argv):
    return argv.index("--") if "--" in argv else len(argv)


def _model_option(argv):
    return any(
        isinstance(value, str) and value.split("=", 1)[0] in {"--model", "-m", "--provider"}
        for value in argv[1:_option_end(argv)]
    )


def normalize_pi_default_profile(raw: dict[str, Any]) -> dict[str, Any]:
    cmd = raw.get("cmd") or []
    if not isinstance(cmd,list) or not cmd or Path(str(cmd[0])).name != "pi" or raw.get("remote"):
        return raw
    source = raw.get("model_source")
    known_generated = tuple(cmd) == GENERATED_PI_CMD and (
        source == "generated" or (source is None and str(raw.get("note","")).startswith(_GENERATED_NOTE)
                                  and raw.get("parse") == "text" and raw.get("prompt_mode") == "stdin" and raw.get("mode") == "write")
    )
    if known_generated:
        return {**raw,"cmd":list(cmd[:4]),"model_source":"provider_default"}
    if not _model_option(cmd) and source not in {"explicit","user"} and raw.get("prompt_mode","stdin") == "stdin":
        return {**raw,"model_source":"provider_default"}
    return raw


def _read_settings(path: Path, *, optional=False) -> dict:
    try:
        if optional and not path.exists():
            return {}
        if not path.is_file() or path.stat().st_size > 1024*1024:
            raise ValueError
        value=json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(value,dict):
            raise ValueError
        return value
    except (OSError,ValueError,TypeError,UnicodeError) as exc:
        raise ValueError("Pi's native profile settings could not be verified. Choose an explicit model.") from exc


def _profile_dir(env: dict[str, str]) -> Path:
    profile=env.get("PI_CODING_AGENT_DIR")
    home=env.get("HOME") or env.get("USERPROFILE")
    if not profile and not home:
        raise ValueError("Pi's native profile directory is not available.")
    root=Path(profile) if profile else Path(home)/".pi"/"agent"
    if not root.is_absolute():
        raise ValueError("Pi's native profile path must be absolute.")
    return root


def _native_default(env: dict[str,str], workdir: str) -> tuple[str, Path, Path]:
    # PI_CODING_AGENT_DIR is documented by the installed Pi CLI. Do not read
    # another user's HOME or silently substitute Swarm's own provider config.
    root = _profile_dir(env)
    if not workdir or not Path(workdir).is_absolute():
        raise ValueError("Pi's native working folder could not be verified.")
    global_settings=root/"settings.json"
    project_settings=Path(workdir)/".pi"/"settings.json"
    settings=_read_settings(global_settings)
    provider=settings.get("defaultProvider")
    model=settings.get("defaultModel")
    if not isinstance(provider,str) or not _PROVIDER_NAME.fullmatch(provider) or not isinstance(model,str) or not _MODEL_NAME.fullmatch(model):
        raise ValueError("Pi has no exact native provider/model default. Choose a model in Pi Settings.")
    local=_read_settings(project_settings,optional=True)
    # Project settings only win if Pi trusts that exact project. Swarm cannot
    # reproduce extension/parent trust decisions; never guess a different
    # potentially hosted provider. The user can make that choice explicitly.
    if any(key in local and local[key]!=settings.get(key) for key in ("defaultProvider","defaultModel")):
        raise ValueError("Pi project settings override the native default. Select its exact model explicitly.")
    return f"{provider}/{model}",global_settings,project_settings


def _file_key(path: Path):
    try:
        s=path.stat()
        return (str(path),s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns)
    except OSError:
        return (str(path),None)


async def _native_probe(argv, env, workdir):
    from swarm.core.proc import create_subprocess_exec,spawn_kwargs,terminate_subprocess
    proc=await create_subprocess_exec(*argv,stdin=asyncio.subprocess.DEVNULL,stdout=asyncio.subprocess.PIPE,
                                      stderr=asyncio.subprocess.DEVNULL,env=env,cwd=workdir,**spawn_kwargs())
    try:
        stdout,_=await asyncio.wait_for(proc.communicate(),timeout=6.0)
    except asyncio.TimeoutError:
        await terminate_subprocess(proc,grace=.25)
        return None,""
    if len(stdout)>1024*1024:
        return None,""
    return proc.returncode,stdout.decode("utf-8",errors="replace")


def verify_model_endpoint(argv: list[str], env: dict[str, str]) -> None:
    """Check known vendor metadata without selecting a default or probing Pi."""
    from swarm.blueprints.common.cli_fusion_support import _declared_model, _native_options
    from swarm.core.grok_route_policy import refuse_grok_api_route

    model = _declared_model(argv, {})
    options = _native_options(argv)
    providers = [
        arg.partition("=")[2] if "=" in arg else options[i + 1]
        for i, arg in enumerate(options)
        if arg.split("=", 1)[0] in {"--provider", "--model-provider"}
        and ("=" in arg or i + 1 < len(options))
    ]
    model_flags = {"--model", "-m"}
    declared_model = any(
        arg.split("=", 1)[0] in model_flags
        or (arg in {"-c", "--config"} and i + 1 < len(options) and options[i + 1].startswith("model="))
        for i, arg in enumerate(options)
    )
    if (declared_model and not model) or len(set(providers)) > 1:
        raise ValueError("Pi's effective provider or model selection conflicts. No substitute was used.")
    refuse_grok_api_route(model, *providers)
    if model and "/" in model:
        _refuse_model_endpoint(model, _profile_dir(env))
    for provider in providers:
        _refuse_model_endpoint(f"{provider}/{model or ''}", _profile_dir(env))


def _refuse_model_endpoint(model: str, profile: Path) -> None:
    # A model alias is not permission to use a retired provider, including
    # custom Pi providers whose URL is not visible in the model catalogue.
    from swarm.core.grok_route_policy import known_grok_route, MESSAGE
    provider, model_name = model.split("/", 1)
    paths = profile / "models.json"
    metadata = _read_settings(paths, optional=True)
    providers = metadata.get("providers", {})
    custom = providers.get(provider, {}) if isinstance(providers, dict) else None
    if not isinstance(custom, dict) or not isinstance(custom.get("models", []), list):
        raise ValueError("Pi's native provider metadata could not be verified.")
    model_rows = [entry for entry in custom.get("models", []) if isinstance(entry, dict) and entry.get("id") == model_name]
    if known_grok_route(provider, model_name, custom.get("baseUrl"), *(row.get("baseUrl") for row in model_rows)):
        raise ValueError(MESSAGE)


async def pin_native_pi_default(argv: list[str], env: dict[str,str], workdir: str, *, probe=None) -> list[str]:
    """Return an execution pin equal to the user's native choice, not a static default."""
    from swarm.core.cli_models import parse_models_stdout
    if _model_option(argv):
        return list(argv)
    if not argv or not Path(argv[0]).is_absolute() or not Path(argv[0]).is_file():
        raise ValueError("Pi's exact executable could not be verified.")
    model,settings,project=_native_default(env,workdir)
    _refuse_model_endpoint(model, settings.parent)
    key=(_file_key(Path(argv[0])),_file_key(settings),_file_key(settings.parent/"models.json"),
         _file_key(project),workdir,model)
    runner=probe or _native_probe
    try:
        code,out=await runner([argv[0],"--list-models",model.split("/",1)[1]],env,workdir)
    except (OSError,ValueError,asyncio.TimeoutError) as exc:
        raise ValueError("Pi's native default is not available in its model catalogue.") from exc
    if code!=0 or model not in parse_models_stdout(out):
        raise ValueError("Pi's native default is not available in its model catalogue.")
    again,settings2,project2=_native_default(env,workdir)
    key2=(_file_key(Path(argv[0])),_file_key(settings2),_file_key(settings2.parent/"models.json"),
          _file_key(project2),workdir,again)
    if key2!=key:
        raise ValueError("Pi's native profile changed during model discovery. Retry explicitly.")
    end = _option_end(argv)
    return [*argv[:end], "--model", model, *argv[end:]]
