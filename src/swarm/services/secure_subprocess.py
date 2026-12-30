"""
Secure subprocess execution utilities

This module provides secure alternatives to subprocess.run with shell=True,
which is vulnerable to command injection attacks.
"""

import ntpath
import shlex
import subprocess


# Preserve the conservative policy for free-form command strings and the
# explicit SecureCommandExecutor. Internal structured argv transports carry
# literal text without shell interpretation, but must share the same baseline
# argument and executable checks.
_DENIED_EXECUTABLES = frozenset(("rm", "mv", "chmod", "chown", "dd", "mkfs"))


def _validated_argv(command: list[str] | str) -> list[str]:
    if isinstance(command, str):
        try:
            argv = shlex.split(command)
        except ValueError as exc:
            raise ValueError("Invalid command syntax") from exc
    elif isinstance(command, list):
        argv = list(command)
    else:
        raise ValueError("Invalid command type")
    if not argv or not all(isinstance(arg, str) and "\x00" not in arg for arg in argv):
        raise ValueError("Command list cannot be empty or invalid")
    if not argv[0].strip():
        raise ValueError("Command executable cannot be empty")
    name = ntpath.basename(argv[0]).casefold()
    if name.endswith(".exe"):
        name = name[:-4]
    if name in _DENIED_EXECUTABLES:
        raise ValueError("Unsafe command executable")
    return argv


def execute_command_safe(
    command: list[str] | str,
    timeout: int | None = None,
    capture_output: bool = True,
    text: bool = True,
    check: bool = False,
    env: dict | None = None
) -> subprocess.CompletedProcess:
    """
    Execute a command safely without shell=True vulnerability.

    Args:
        command: Command as list of arguments or string to parse
        timeout: Timeout in seconds
        capture_output: Capture stdout and stderr
        text: Return output as string (True) or bytes (False)
        check: Raise CalledProcessError if command fails
        env: Optional environment for the child (inherited when None). Used to
            widen a child's PATH to the same dirs the product resolves
            CLIs from, without mutating ``os.environ``.

    Returns:
        CompletedProcess with result

    Raises:
        ValueError: If command is empty or invalid
        subprocess.TimeoutExpired: If command times out
        subprocess.CalledProcessError: If check=True and command fails
    """
    command_list = _validated_argv(command)
    if isinstance(command, str) and not validate_command_safety(command_list):
        raise ValueError("Unsafe command syntax")

    # Execute with shell=False for security
    result = subprocess.run(
        command_list,
        shell=False,  # CRITICAL: Prevents command injection
        capture_output=capture_output,
        text=text,
        timeout=timeout,
        check=check,
        env=env
    )

    return result


def execute_command_with_fallback(
    command: list[str] | str,
    timeout: int | None = None,
    capture_output: bool = True,
    text: bool = True
) -> tuple[subprocess.CompletedProcess, bool]:
    """Run ``execute_command_safe``; never fall back to ``shell=True``.

    Historical name retained for callers. A previous implementation caught
    parse/exec failures and re-ran via ``shell=True``, which reintroduced
    command injection. Failures now propagate; the second tuple element is
    always ``False`` (no shell fallback).
    """
    if not validate_command_safety(command):
        # Preserve the parse error contract; no alternate execution path.
        _validated_argv(command)
        raise ValueError("Unsafe command syntax")
    result = execute_command_safe(
        command,
        timeout=timeout,
        capture_output=capture_output,
        text=text,
        check=False,
    )
    return result, False


def validate_command_safety(command: list[str] | str) -> bool:
    """
    Validate command for security best practices.

    Args:
        command: Command to validate

    Returns:
        True if command appears safe, False if potential issues found
    """
    if not command:
        return False

    try:
        command_list = _validated_argv(command)
    except ValueError:
        return False

    # Check for suspicious patterns
    suspicious_patterns = [';', '&&', '||', '|', '>', '<', '`', '$(', '${']

    for arg in command_list:
        # Check for command injection patterns
        for pattern in suspicious_patterns:
            if pattern in arg:
                return False

    return True


def sanitize_environment(env: dict | None = None) -> dict:
    """
    Sanitize environment variables for subprocess execution.

    Args:
        env: Optional environment dict to sanitize

    Returns:
        Sanitized environment dictionary
    """
    if env is None:
        env = {}

    # Remove potentially dangerous environment variables
    dangerous_vars = ['PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH']

    for var in dangerous_vars:
        if var in env:
            # Keep only known-safe paths
            safe_paths = ["/usr/bin", "/bin", "/usr/local/bin"]
            if var == "PATH":
                env[var] = ":".join(safe_paths)
            else:
                del env[var]

    return env


class SecureCommandExecutor:
    """
    Context manager for secure command execution.

    Provides additional safety checks and logging.
    """

    def __init__(self, timeout: int | None = None):
        self.timeout = timeout
        self.last_command = None
        self.last_result = None
        self.used_fallback = False

    def execute(self, command: list[str] | str, **kwargs) -> subprocess.CompletedProcess:
        """Execute command with security checks (shell=False only)."""
        if not validate_command_safety(command):
            raise ValueError("Unsafe command detected")

        result, used_fallback = execute_command_with_fallback(
            command,
            timeout=self.timeout,
            **kwargs
        )

        self.last_command = command
        self.last_result = result
        self.used_fallback = used_fallback
        return result

    def get_last_command(self) -> list[str] | str | None:
        """Get last executed command."""
        return self.last_command

    def get_last_result(self) -> subprocess.CompletedProcess | None:
        """Get last execution result."""
        return self.last_result

    def did_use_fallback(self) -> bool:
        """Always False — shell=True fallback was removed (fail closed)."""
        return self.used_fallback
