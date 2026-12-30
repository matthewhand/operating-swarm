import subprocess
import sys
from unittest.mock import patch

import pytest

from src.swarm.services.secure_subprocess import (
    SecureCommandExecutor,
    execute_command_safe,
    execute_command_with_fallback,
    sanitize_environment,
    validate_command_safety,
)


def test_execute_command_safe_success():
    cmd = [sys.executable, "-c", "print('hello')"] if sys.platform == "win32" else ["echo", "hello"]
    res = execute_command_safe(cmd)
    assert res.returncode == 0
    assert "hello" in res.stdout

def test_execute_command_safe_string_parsing():
    cmd = "python -c \"print('world')\"" if sys.platform == "win32" else "echo world"
    if sys.platform == "win32":
        import os

        env = dict(os.environ)
        py_dir = os.path.dirname(sys.executable)
        env["PATH"] = py_dir + os.pathsep + env.get("PATH", "")
        res = execute_command_safe(cmd, env=env)
    else:
        res = execute_command_safe(cmd)
    assert res.returncode == 0
    assert "world" in res.stdout

def test_execute_command_safe_empty_raises():
    with pytest.raises(ValueError):
        execute_command_safe("")

def test_validate_command_safety():
    assert validate_command_safety(["echo", "safe"]) is True
    assert validate_command_safety(["echo", "test; rm -rf /"]) is False
    assert validate_command_safety(["echo", "a && b"]) is False
    assert validate_command_safety(["rm", "file"]) is False

def test_sanitize_environment():
    env = {"PATH": "/usr/bin:/bin", "LD_PRELOAD": "/malicious.so", "CUSTOM_VAR": "value"}
    clean = sanitize_environment(env)
    assert "LD_PRELOAD" not in clean
    assert clean["CUSTOM_VAR"] == "value"

def test_secure_command_executor():
    executor = SecureCommandExecutor(timeout=10)
    cmd = (
        [sys.executable, "-c", "print('secure_executor_test')"]
        if sys.platform == "win32"
        else ["echo", "secure_executor_test"]
    )
    res = executor.execute(cmd)
    assert res.returncode == 0
    assert executor.get_last_command() == cmd
    assert executor.did_use_fallback() is False


def test_execute_command_with_fallback_never_uses_shell():
    """Parse failures must raise — never re-run via shell=True."""
    with patch("src.swarm.services.secure_subprocess.subprocess.run") as mock_run:
        with pytest.raises(ValueError, match="Invalid command syntax|empty"):
            execute_command_with_fallback("echo 'unclosed")
        mock_run.assert_not_called()


def test_execute_command_with_fallback_success_no_shell_flag():
    with patch("src.swarm.services.secure_subprocess.subprocess.run") as mock_run:
        mock_run.return_value = subprocess.CompletedProcess(
            args=["echo", "ok"], returncode=0, stdout="ok\n", stderr=""
        )
        result, used_fallback = execute_command_with_fallback(["echo", "ok"])
        assert used_fallback is False
        assert result.returncode == 0
        mock_run.assert_called_once()
        assert mock_run.call_args.kwargs.get("shell") is False


def test_secure_executor_rejects_unsafe_without_shell_fallback():
    executor = SecureCommandExecutor()
    with patch("src.swarm.services.secure_subprocess.subprocess.run") as mock_run:
        with pytest.raises(ValueError, match="Unsafe command"):
            executor.execute(["rm", "-rf", "/"])
        mock_run.assert_not_called()
        assert executor.did_use_fallback() is False


def test_command_wrappers_share_structural_validation():
    invalid = [[], [" "], ["echo", None], "   "]
    with patch("src.swarm.services.secure_subprocess.subprocess.run") as run:
        for command in invalid:
            assert not validate_command_safety(command)
            with pytest.raises(ValueError):
                execute_command_safe(command)
            with pytest.raises(ValueError):
                execute_command_with_fallback(command)
        run.assert_not_called()


def test_structured_argv_retains_literal_text_but_free_form_policy_is_strict():
    # A normal sentence with punctuation is data in a preconstructed argv.
    # The stricter free-form policy still protects the public command wrapper.
    with patch("src.swarm.services.secure_subprocess.subprocess.run") as run:
        run.return_value = subprocess.CompletedProcess(["echo"], 0)
        literal = ["echo", "First; second"]
        execute_command_safe(literal)
        assert run.call_args.args[0] == literal
        assert run.call_args.kwargs["shell"] is False
        run.reset_mock()
        with pytest.raises(ValueError, match="Unsafe command"):
            execute_command_safe('echo "First; second"')
        with pytest.raises(ValueError, match="Unsafe command"):
            execute_command_with_fallback(literal)
        run.assert_not_called()
