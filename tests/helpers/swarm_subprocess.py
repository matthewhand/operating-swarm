"""Isolated Windows Swarm paths and Git Bash helpers for test subprocesses."""

import os
import shutil
import sys
from pathlib import Path


def windows_swarm_paths(fixture_dir: Path) -> dict[str, str]:
    """Use the fixture's config and data on native Windows as well as XDG hosts."""
    if sys.platform != "win32":
        return {}
    environment = {
        "SWARM_CONFIG_DIR": str(fixture_dir / ".config" / "swarm"),
        "SWARM_USER_DATA_DIR": str(fixture_dir / ".local" / "share" / "OpenSwarm" / "swarm"),
        # These fixtures test the CLI and API, not legacy config migration.
        "SWARM_SKIP_CONFIG_MIGRATE": "1",
    }
    # Windows needs its real system root to load networking providers.
    system_root = os.environ.get("SystemRoot")
    if system_root:
        environment["SystemRoot"] = system_root
    return environment


def find_git_bash() -> str | None:
    """Return a usable bash executable, avoiding WSL's stub on Windows."""
    if sys.platform != "win32":
        return shutil.which("bash")
    candidates = [
        Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Git" / "bin" / "bash.exe",
        Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")) / "Git" / "bin" / "bash.exe",
        Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "Git" / "bin" / "bash.exe",
    ]
    for cand in candidates:
        if cand.is_file():
            return str(cand)
    found = shutil.which("bash")
    if found and "system32" not in found.lower() and "windowsapps" not in found.lower():
        return found
    return None


def to_posix_path(path: str | Path) -> str:
    """Convert a Windows drive path to Git Bash ``/c/...`` form (no-op on POSIX)."""
    text = str(path)
    if sys.platform != "win32":
        return text
    normalized = text.replace("\\", "/")
    if len(normalized) >= 2 and normalized[1] == ":" and normalized[0].isalpha():
        return f"/{normalized[0].lower()}{normalized[2:]}"
    return normalized
