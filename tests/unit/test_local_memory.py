"""Pure checks for local-memory paths, redaction, and the remote-call boundary."""

from __future__ import annotations

import ast
from pathlib import Path

import pytest

from swarm.core.local_memory import (
    canonical_project_key,
    redact_principal,
    redact_project,
)

ROOT = Path("src/swarm")
BANNED = ("getzep", "graphiti", "requests", "httpx", "urllib", "socket")


def test_canonical_project_key_rejects_noncanonical_namespaces():
    assert canonical_project_key("/opt/swarm/workspace/demo") == "/opt/swarm/workspace/demo"
    for raw in (
        "//opt/swarm/workspace/demo",
        "/opt/swarm//workspace/demo",
        "/opt/swarm/workspace/../demo",
        "/opt/swarm/workspace/./demo",
        "opt/swarm/workspace/demo",
        "/opt/swarm/workspace/demo/",
        "",
        None,
    ):
        with pytest.raises(ValueError):
            canonical_project_key(raw)


def test_redaction_hides_the_owner_and_the_full_path():
    principal = "token:0123456789abcdef01234567"
    path = "/opt/swarm/workspace/demo"
    hidden_principal = redact_principal(principal)
    hidden_path = redact_project(path)
    assert principal not in hidden_principal
    assert path not in hidden_path
    assert hidden_principal.startswith("token:")
    assert hidden_path.startswith("…/")


def test_local_memory_modules_do_not_import_remote_clients():
    for rel in (
        "core/local_memory.py",
        "views/local_memory_api.py",
        "models/local_memory.py",
    ):
        tree = ast.parse((ROOT / rel).read_text(encoding="utf-8"))
        names: list[str] = []
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                names.extend(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                names.append(node.module or "")
                names.extend(alias.name for alias in node.names)
        for name in names:
            lowered = name.lower()
            assert not any(word in lowered for word in BANNED), name


def test_api_seat_kind_does_not_autoenable_memory():
    text = (ROOT / "core/kind_bases.py").read_text(encoding="utf-8").lower()
    assert "local_memory" not in text
    assert "getzep" not in text
    assert "graphiti" not in text
