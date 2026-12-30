import json
from pathlib import Path

import pytest

from swarm.core.qwen_native_picker import parse_catalogue, selected_history

SID = "11111111-2222-4333-8444-555555555555"


def fixture(tmp_path):
    root = tmp_path / "projects"
    cwd = tmp_path / "actual-folder"
    cwd.mkdir()
    p = root / "escaped-but-not-the-real-path" / "chats" / (SID + ".jsonl")
    p.parent.mkdir(parents=True)
    p.write_text("\n".join(json.dumps({
        "sessionId": SID, "cwd": str(cwd), "type": kind,
        "message": {"role": role, "parts": parts}
    }) for kind, role, parts in [
        ("user", "user", [{"text": "fixture prompt"}]),
        ("assistant", "model", [{"text": "hidden thought", "thought": True}, {"text": "fixture reply"}]),
    ]) + "\n")
    row = {"sessionId": SID, "cwd": str(cwd), "filePath": str(p),
           "customTitle": "Native custom title", "titleSource": "custom",
           "prompt": "fixture prompt", "mtime": 1798547439410.2083}
    return root, cwd, p, row


def test_native_metadata_exact_real_folder_and_title(tmp_path):
    root, cwd, p, row = fixture(tmp_path)
    rows = parse_catalogue(json.dumps(row), root, titles=True)
    assert rows == [{"id": SID, "title": "Native custom title", "title_source": "native_custom",
                     "snippet": "", "source": "provider", "cwd": str(cwd),
                     "folder": str(cwd), "updated_at": "2026-12-29T12:30:39Z"}]
    private = parse_catalogue(json.dumps(row), root, titles=False)
    assert private[0]["title"] == SID
    assert "fixture prompt" not in str(private)
    assert "Native custom title" not in str(private)
    assert str(p) not in str(private)


def test_native_history_exact_rejects_stale_and_mismatch(tmp_path):
    root, cwd, p, row = fixture(tmp_path)
    result = selected_history(root, json.dumps(row), SID)
    assert result["cwd"] == str(cwd)
    assert result["turns"] == [{"role": "user", "content": "fixture prompt"},
                               {"role": "assistant", "content": "fixture reply"}]
    with pytest.raises(ValueError):
        selected_history(root, json.dumps({**row, "cwd": str(root)}), SID)
    p.unlink()
    with pytest.raises(ValueError):
        selected_history(root, json.dumps(row), SID)


def test_reject_duplicate_and_out_of_store(tmp_path):
    root, cwd, p, row = fixture(tmp_path)
    assert not parse_catalogue(json.dumps(row) + "\n" + json.dumps(row), root)
    assert not parse_catalogue(json.dumps({**row, "filePath": str(tmp_path / p.name)}), root)
    outside = tmp_path / "outside.jsonl"
    outside.write_bytes(p.read_bytes())
    p.unlink()
    p.symlink_to(outside)
    assert not parse_catalogue(json.dumps(row), root)



def test_native_transcript_identity_and_scope(tmp_path):
    root, cwd, p, row = fixture(tmp_path)
    assert not parse_catalogue(json.dumps(row), root, folder=str(tmp_path))
    wrong = "66666666-7777-4888-8999-aaaaaaaaaaaa"
    p.write_text(p.read_text().replace(SID, wrong))
    with pytest.raises(ValueError):
        selected_history(root, json.dumps(row), SID)



def test_bound_qwen_cannot_launch_or_fallback(monkeypatch, tmp_path):
    import asyncio
    from swarm.blueprints.cli_agent import blueprint_cli_agent as module
    from swarm.blueprints.common import cli_fusion_support as support
    from swarm.core import native_gemini_omp_history
    blueprint = module.CliAgentBlueprint(blueprint_id="qwen_agent")
    monkeypatch.setattr(blueprint, "_thread_ref", lambda params: ("u1", "qwen_agent"))
    monkeypatch.setattr(module, "approved_cli_route", lambda *a: None)
    monkeypatch.setattr(module, "get_cli_session", lambda *a, **k: SID)
    def recorded_readonly(owner, seat, conversation, provider, native_id):
        return (owner, seat, conversation, provider, native_id) == ("u1", "qwen_agent", "fixture", "qwen", SID)

    monkeypatch.setattr(native_gemini_omp_history, "is_readonly_binding", recorded_readonly)

    async def run(chain):
        monkeypatch.setattr(support, "resolve_failover_chain", lambda *a, **k: chain)
        return [chunk async for chunk in blueprint._run_cli_turn_in_workdir(
            [{"role": "user", "content": "synthetic only"}],
            {"conversation_id": "fixture"}, "synthetic only", str(tmp_path),
        )]

    for chain in (["qwen"], ["grok"], []):
        result = asyncio.run(run(chain))
        assert len(result) == 1 and result[0]["meta"]["dispatch_failed"] is True
        assert "continuation has not been verified" in result[0]["messages"][0]["content"]
