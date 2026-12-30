"""Static/deterministic self-dogfood checks, no live agents or model calls."""
from __future__ import annotations

import importlib.util
from pathlib import Path
import sys

from pytest import MonkeyPatch

ROOT = Path(__file__).resolve().parents[2]
PATH = ROOT / "scripts/probe_oswarm_goal_doctor.py"


def _module():
    spec = importlib.util.spec_from_file_location("goal_doctor_smoke", PATH)
    assert spec and spec.loader
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


def test_public_source_keeps_private_agents_guidance_out():
    """Private operator guidance is not shipped; generic contributor docs are."""
    assert not (ROOT / "AGENTS.md").exists()
    assert (ROOT / "CONTRIBUTING.md").is_file()
    assert (ROOT / "DEVELOPMENT.md").is_file()


def test_toc_enforcement_finds_missing_anchors(tmp_path):
    m = _module()
    file = tmp_path / "AGENTS.md"
    file.write_text("# Agents\n\n## First\n" + "\n" * 102 + "## Another\n")
    result = m.check_agents_file(file)
    assert result["verdict"] == "fail"
    assert set(result["missing_heading_anchors"]) == {"first", "another"}
    file.write_text("# Agents\n\n## Contents\n\n- [First](#first)\n"
                    "- [Another](#another)\n\n## First\n"
                    + "\n" * 102 + "## Another\n")
    assert m.check_agents_file(file)["verdict"] == "pass"


def test_reject_fake_reviews_with_mutations_or_missing_participants():
    m = _module()
    payload = {
        "backend": "fake", "mode": "consensus_only",
        "panel_wrote": False, "writes": [], "specialists": [],
        "act": None,
        "opinions": [
            {"name": "reviewer", "ok": True}, {"name": "skeptic", "ok": True},
        ],
        "determination": {"answer": "test"},
    }
    assert m.verify_payload(payload) == []
    assert "read-only" in m.verify_payload({**payload, "writes": ["bad"]})
    assert "reviewer-seats" in m.verify_payload({**payload, "opinions": []})
    assert "side-effects" in m.verify_payload({**payload, "specialists": [{}]})
    assert "determination" in m.verify_payload({**payload, "determination": None})


def test_safe_executable_resolution_never_uses_ambient_path(monkeypatch, tmp_path):
    m = _module()
    monkeypatch.setenv("PATH", str(tmp_path / "untrusted"))
    assert m.local_executable("oswarm", prefix=tmp_path / "missing") is None
    own_bin = tmp_path / "venv" / ("Scripts" if m.os.name == "nt" else "bin")
    own_bin.mkdir(parents=True)
    exe = own_bin / ("oswarm.exe" if m.os.name == "nt" else "oswarm")
    exe.write_text("dummy")
    assert m.local_executable("oswarm", prefix=tmp_path / "venv") == exe


def test_run_isolated_cli_without_inheriting_provider_secrets(monkeypatch, tmp_path):
    m = _module()
    monkeypatch.setenv("OPENAI_API_KEY", "should-never-be-forwarded")
    monkeypatch.setenv("SWARM_CONFIG", "not-allowed")
    invocations = []

    class Completed:
        returncode = 0
        stdout = "help"

    def fake_run(argv, **kwargs):
        assert "OPENAI_API_KEY" not in kwargs["env"]
        assert "SWARM_CONFIG" not in kwargs["env"]
        assert kwargs["stdin"] == m.subprocess.DEVNULL
        assert "--team" not in argv
        invocations.append(argv)
        if "moa" in argv:
            import json
            return type("Result", (), {"returncode": 0, "stdout": json.dumps({
                "backend": "fake", "mode": "consensus_only",
                "panel_wrote": False, "writes": [], "specialists": [],
                "act": None, "opinions": [
                    {"name": "reviewer", "ok": True},
                    {"name": "skeptic", "ok": True},
                ], "determination": {"answer": "synthetic"},
            })})()
        return Completed()

    monkeypatch.setattr(m.subprocess, "run", fake_run)
    result = m.run_cli(tmp_path / "own" / "bin" / "oswarm", tmp_path)
    assert result["verdict"] == "pass"
    assert len(invocations) == 2


def test_skip_does_not_become_green(monkeypatch, tmp_path, capsys):
    m = _module()
    file = tmp_path / "AGENTS.md"
    file.write_text("# tiny\n", encoding="utf-8")
    assert m.main(["--agents-file", str(file), "--skip-cli"]) == 1
    assert '"not_run"' in capsys.readouterr().out



def test_duplicate_agency_section_headings_need_distinct_github_toc_anchors(tmp_path):
    m = _module()
    file = tmp_path / "AGENTS.md"
    file.write_text(
        "# Agents\n\n## Contents\n\n- [Same](#same)\n"
        + "\n" * 110 + "## Same\n\n## Same\n",
        encoding="utf-8",
    )
    missing = m.check_agents_file(file)
    assert missing["verdict"] == "fail"
    assert missing["missing_heading_anchors"] == ["same-1"]
    file.write_text(file.read_text().replace(
        "- [Same](#same)\n",
        "- [Same](#same)\n- [Same again](#same-1)\n",
    ))
    assert m.check_agents_file(file)["verdict"] == "pass"


def test_multiple_nested_agents_files_cannot_overwrite_failing_receipt(
    tmp_path, capsys,
):
    import json

    m = _module()
    folders = [tmp_path / "a", tmp_path / "b"]
    for folder in folders:
        folder.mkdir()
    paths = [folder / "AGENTS.md" for folder in folders]
    paths[0].write_text("# Small\n", encoding="utf-8")
    paths[1].write_text("# Missing ToC\n\n## Needs a link\n" + "\n" * 110,
                        encoding="utf-8")
    assert m.main(["--agents-file", str(paths[0]), "--agents-file",
                   str(paths[1]), "--skip-cli"]) == 1
    record = json.loads(capsys.readouterr().out)
    assert len(record["agents"]) == 2
    assert sorted(item["verdict"] for item in record["agents"].values()) == [
        "fail", "pass",
    ]
    assert all("/" not in key for key in record["agents"])
