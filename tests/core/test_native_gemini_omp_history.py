import json
import hashlib
from pathlib import Path
import pytest

from swarm.core.native_gemini_omp_history import gemini_history, omp_catalogue, omp_history
from swarm.core.cli_session_stores import list_gemini_sessions, gemini_session_file_for_project

SID = "11111111-2222-4333-8444-555555555555"


def test_gemini_modern_registry_rewind_and_exact_history(tmp_path):
    cwd = tmp_path / "real-project"
    cwd.mkdir()
    home = tmp_path / ".gemini"
    root = home / "tmp"
    bucket = root / "short-id"
    chats = bucket / "chats"
    chats.mkdir(parents=True)
    (home / "projects.json").write_text(json.dumps({"projects": {str(cwd): "short-id"}}))
    (bucket / ".project_root").write_text(str(cwd))
    hash_value = hashlib.sha256(str(cwd).encode()).hexdigest()
    rows = [
        {"sessionId": SID, "projectHash": hash_value, "kind": "main"},
        {"id": "a", "type": "user", "content": [{"text": "first prompt"}]},
        {"id": "b", "type": "gemini", "content": "discarded response"},
        {"$rewindTo": "b"},
        {"id": "c", "type": "gemini", "content": "new response", "thoughts": [{"description": "private thought"}]},
        {"id": "c", "type": "gemini", "content": "updated response", "thoughts": [{"description": "private thought"}]},
        {"$set": {"summary": "native summary"}},
    ]
    path = chats / "session-2026-example.jsonl"
    path.write_text("".join(json.dumps(r) + "\n" for r in rows))
    listed = list_gemini_sessions(root, project_cwd=str(cwd))
    assert [r["id"] for r in listed] == [SID]
    assert gemini_session_file_for_project(root, str(cwd), SID) == path
    result = gemini_history(root, str(cwd), SID)
    assert [r["content"] for r in result["turns"]] == ["first prompt", "updated response"]
    assert result["title"] == "native summary"
    assert "private thought" not in str(result)
    (bucket / ".project_root").write_text(str(tmp_path))
    assert not list_gemini_sessions(root, project_cwd=str(cwd))
    with pytest.raises(ValueError):
        gemini_history(root, str(cwd), SID)


def test_omp_exact_v3_title_branch_and_deletion(tmp_path):
    cwd = tmp_path / "omp-cwd"
    cwd.mkdir()
    root = tmp_path / "sessions"
    bucket = root / ("--" + str(cwd).lstrip("/").replace("/", "-") + "--")
    bucket.mkdir(parents=True)
    path = bucket / ("2026-12-29T12-46-16-684Z_" + SID + ".jsonl")
    rows = [
        {"type": "title", "v": 1, "title": "Native OMP name"},
        {"type": "session", "version": 3, "id": SID, "cwd": str(cwd)},
        {"type": "message", "id": "a", "parentId": None, "message": {"role": "user", "content": "one"}},
        {"type": "message", "id": "b", "parentId": "a", "message": {"role": "assistant", "content": "discarded"}},
        {"type": "message", "id": "c", "parentId": "a", "message": {"role": "assistant", "content": [{"type": "thinking", "thinking": "secret thought"}, {"type": "text", "text": "retained"}]}},
    ]
    path.write_text("".join(json.dumps(r) + "\n" for r in rows))
    listed = omp_catalogue(root, folder=str(cwd), titles=True)
    assert listed[0]["id"] == SID and listed[0]["title"] == "Native OMP name"
    assert listed[0]["folder"] == str(cwd)
    result = omp_history(root, SID, folder=str(cwd))
    assert [r["content"] for r in result["turns"]] == ["one", "retained"]
    assert "secret thought" not in str(result)
    path.unlink()
    with pytest.raises(ValueError):
        omp_history(root, SID, folder=str(cwd))



@pytest.mark.parametrize("native_name", ["gemini", "omp"])
def test_imported_native_history_never_dispatches_or_falls_back(monkeypatch, tmp_path, native_name):
    import asyncio
    from swarm.blueprints.cli_agent import blueprint_cli_agent as module
    from swarm.blueprints.common import cli_fusion_support as support
    from swarm.core import native_gemini_omp_history
    blueprint = module.CliAgentBlueprint(blueprint_id=native_name + "_agent")
    monkeypatch.setattr(blueprint, "_thread_ref", lambda params: ("u1", native_name + "_agent"))
    monkeypatch.setattr(module, "approved_cli_route", lambda *a: None)
    monkeypatch.setattr(module, "get_cli_session", lambda _key, _agent, provider, **k: SID if provider == native_name else None)
    monkeypatch.setattr(blueprint, "_gemini_resume_guard", lambda *a: None)
    monkeypatch.setattr(native_gemini_omp_history, "is_readonly_binding", lambda *a: True)
    async def run(chain):
        monkeypatch.setattr(support, "resolve_failover_chain", lambda *a, **k: chain)
        return [chunk async for chunk in blueprint._run_cli_turn_in_workdir(
            [{"role": "user", "content": "synthetic only"}], {"conversation_id": "fixture"},
            "synthetic only", str(tmp_path))]
    for chain in ([native_name], ["grok"], []):
        assert "continuation has not been verified" in str(asyncio.run(run(chain)))
