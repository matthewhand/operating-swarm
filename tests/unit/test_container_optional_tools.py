"""Execute Docker's optional RUN branches with local fixture installers.

These are build-recipe regressions, not a Docker build or live installer smoke.
No network, real npm install, or inference is performed.
"""

from __future__ import annotations

import importlib.util
import os
import shlex
import subprocess
import tomllib
from pathlib import Path

import sys

import pytest

pytestmark = pytest.mark.skipif(
    sys.platform == "win32",
    reason="Linux container bash/sh installer scripts",
)

ROOT = Path(__file__).resolve().parents[2]


def instructions():
    pending = ""
    for raw in (ROOT / "Dockerfile").read_text().splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.endswith("\\"):
            pending += line[:-1] + " "
            continue
        instruction, _, body = (pending + line).partition(" ")
        yield instruction.upper(), body
        pending = ""
    assert not pending


def tool_run(arg):
    runs = [
        body for op, body in instructions() if op == "RUN" and f'case "${arg}"' in body
    ]
    assert len(runs) == 1
    return runs[0]


def executable(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("#!/bin/sh\nset -eu\n" + text)
    path.chmod(0o755)


@pytest.fixture
def recipe_env(tmp_path):
    root = tmp_path / "root"
    bin_dir = root / "usr/local/bin"
    log = tmp_path / "calls"
    log.touch()
    executable(bin_dir / "node", 'echo "node $*" >> "$CALL_LOG"\n')
    executable(
        bin_dir / "npm",
        'echo "npm $*" >> "$CALL_LOG"\n'
        'mkdir -p "$FIXTURE_ROOT/usr/local/lib/node_modules/acpx/dist"\n'
        'printf \'#!/bin/sh\\necho "acpx $*" >> "$CALL_LOG"\\n\' > "$FIXTURE_ROOT/usr/local/lib/node_modules/acpx/dist/cli.js"\n'
        'chmod +x "$FIXTURE_ROOT/usr/local/lib/node_modules/acpx/dist/cli.js"\n',
    )
    executable(
        bin_dir / "curl",
        'echo "curl $*" >> "$CALL_LOG"\n'
        '[ "${FAIL_CURL:-0}" = 0 ] || exit 7\n'
        'while [ "$1" != "-o" ]; do shift; done\n'
        "cat > \"$2\" <<'INSTALLER'\n"
        'echo installer >> "$CALL_LOG"\n'
        'mkdir -p "$FIXTURE_ROOT/root/.opencode/bin"\n'
        'printf \'#!/bin/sh\\necho "opencode $*" >> "$CALL_LOG"\\n\' > "$FIXTURE_ROOT/root/.opencode/bin/opencode"\n'
        "INSTALLER\n",
    )
    (root / "tmp").mkdir()
    return (
        root,
        log,
        {
            "PATH": f"{bin_dir}:/usr/bin:/bin",
            "CALL_LOG": str(log),
            "FIXTURE_ROOT": str(root),
            "HOME": str(tmp_path / "home"),
        },
    )


def run_recipe(arg, value, fixture, **overrides):
    root, _, env = fixture
    command = tool_run(arg)
    # Relocate the image filesystem into a disposable fixture. Every executable
    # install/download command is a fixture; ordinary cp/ln/install are real.
    for path in (
        "/usr/local",
        "/opt/runtime-tools",
        "/root/.opencode",
        "/tmp/install-opencode.sh",
    ):
        command = command.replace(path, str(root) + path)
    return subprocess.run(
        ["/bin/sh", "-c", command],
        env={**env, arg: value, **overrides},
        text=True,
        capture_output=True,
    )


def test_default_build_args_are_opt_in_and_bundle_is_only_runtime_copy():
    ops = list(instructions())
    args = dict(shlex.split(body)[0].split("=", 1) for op, body in ops if op == "ARG")
    assert args["INSTALL_OPENCODE"] == "false"
    assert args["INSTALL_ACPX"] == "false"
    assert args["PYTHON_EXTRAS"] == ""
    copies = [
        shlex.split(body) for op, body in ops if op == "COPY" and "--from=" in body
    ]
    assert copies == [
        ["--from=acpx", "/opt/runtime-tools/", "/usr/local/"],
        ["--from=frontend", "/frontend/dist", "/app/webui/frontend/dist"],
    ]
    assert any(
        op == "RUN"
        and shlex.split(body)
        == ["python", "scripts/container_install.py", "--extras", "$PYTHON_EXTRAS"]
        for op, body in ops
    )


@pytest.mark.parametrize("arg", ["INSTALL_ACPX", "INSTALL_OPENCODE"])
def test_disabled_tool_does_not_invoke_installer_or_copy_binaries(arg, recipe_env):
    result = run_recipe(arg, "false", recipe_env)
    assert result.returncode == 0, result.stderr
    root, log, _ = recipe_env
    assert log.read_text() == ""
    assert not (root / "opt/runtime-tools/bin").exists()
    assert not (root / "usr/local/bin/opencode").exists()


@pytest.mark.parametrize("arg", ["INSTALL_ACPX", "INSTALL_OPENCODE"])
@pytest.mark.parametrize("value", ["", "yes", "TRUE", "1", "false; true"])
def test_invalid_tool_flag_fails_before_any_install(arg, value, recipe_env):
    result = run_recipe(arg, value, recipe_env)
    assert result.returncode != 0
    assert f"{arg} must be true or false" in result.stderr
    assert recipe_env[1].read_text() == ""


def test_acpx_opt_in_stages_node_and_a_resolving_cli_symlink(recipe_env):
    result = run_recipe("INSTALL_ACPX", "true", recipe_env)
    assert result.returncode == 0, result.stderr
    root, log, _ = recipe_env
    bundle = root / "opt/runtime-tools"
    assert (bundle / "bin/node").is_file()
    cli = bundle / "bin/acpx"
    assert cli.is_symlink()
    assert os.readlink(cli) == "../lib/node_modules/acpx/dist/cli.js"
    assert cli.resolve().is_file()
    assert sorted(p.name for p in (bundle / "lib/node_modules").iterdir()) == ["acpx"]
    assert log.read_text().splitlines() == ["npm install -g acpx@0.20.0", "acpx --help"]
    assert not (root / "usr/local/bin/opencode").exists()


def test_opencode_opt_in_installs_checks_and_cleans_up(recipe_env):
    result = run_recipe("INSTALL_OPENCODE", "true", recipe_env)
    assert result.returncode == 0, result.stderr
    root, log, _ = recipe_env
    assert os.access(root / "usr/local/bin/opencode", os.X_OK)
    assert "installer" in log.read_text().splitlines()
    assert "opencode --version" in log.read_text().splitlines()
    assert not (root / "root/.opencode").exists()
    assert not (root / "tmp/install-opencode.sh").exists()
    assert "npm" not in log.read_text()


def test_opencode_download_failure_stops_before_installer(recipe_env):
    result = run_recipe("INSTALL_OPENCODE", "true", recipe_env, FAIL_CURL="1")
    assert result.returncode == 7
    assert "installer" not in recipe_env[1].read_text()
    assert not (recipe_env[0] / "usr/local/bin/opencode").exists()


def installer_module():
    spec = importlib.util.spec_from_file_location(
        "container_install", ROOT / "scripts/container_install.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize(
    "extras,target",
    [
        ("", "."),
        ("  ", "."),
        ("oauth", ".[oauth]"),
        ("deploy", ".[deploy]"),
        ("oauth, tui,oauth", ".[oauth,tui]"),
    ],
)
def test_python_extras_are_explicit(extras, target):
    project = tomllib.loads((ROOT / "pyproject.toml").read_text())
    assert installer_module().install_target(extras, project) == target


@pytest.mark.parametrize(
    "extras", ["unknown", "oauth,", "oauth; echo bad", "[oauth]", "OAUTH"]
)
def test_unknown_python_extras_fail_instead_of_silently_installing_core(extras):
    project = tomllib.loads((ROOT / "pyproject.toml").read_text())
    with pytest.raises(ValueError, match="Unknown PYTHON_EXTRAS"):
        installer_module().install_target(extras, project)


def test_installer_invokes_pip_without_cache_for_core(monkeypatch):
    module = installer_module()
    calls = []
    monkeypatch.chdir(ROOT)
    monkeypatch.setattr(module.sys, "argv", ["container_install.py"])
    monkeypatch.setattr(
        module.subprocess, "run", lambda *a, **kw: calls.append((a, kw))
    )
    module.main()
    assert calls == [
        (
            ([module.sys.executable, "-m", "pip", "install", "--no-cache-dir", "."],),
            {"check": True},
        )
    ]


@pytest.mark.parametrize("enabled", ["false", "true"])
def test_final_image_checks_acpx_only_when_requested(enabled, recipe_env):
    commands = [
        body
        for op, body in instructions()
        if op == "RUN" and body.startswith('if [ "$INSTALL_ACPX"')
    ]
    assert len(commands) == 1
    root, log, env = recipe_env
    executable(root / "usr/local/bin/acpx", 'echo "runtime-acpx $*" >> "$CALL_LOG"\n')
    result = subprocess.run(
        ["/bin/sh", "-c", commands[0]],
        env={**env, "INSTALL_ACPX": enabled},
        capture_output=True,
    )
    assert result.returncode == 0
    assert log.read_text().splitlines() == (
        ["runtime-acpx --help"] if enabled == "true" else []
    )


def test_missing_open_code_readiness_and_acpx_guidance(monkeypatch):
    import sys
    import types

    catalog = types.ModuleType("swarm.core.cli_catalog")
    catalog.which_cli = lambda _name: None
    monkeypatch.setitem(sys.modules, "swarm.core.cli_catalog", catalog)
    spec = importlib.util.spec_from_file_location(
        "acp_launch", ROOT / "src/swarm/core/acp_launch.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    ready = module.acp_launch_readiness("opencode")
    assert ready["ok"] is False
    assert ready["reason"] == "opencode is not on PATH"
    assert "--build-arg INSTALL_ACPX=true" in module.acpx_missing_message()
    assert "falls back to raw" in module.acpx_missing_message()
