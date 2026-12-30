"""End-to-end offline checks for retention and test evidence entry points."""
import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_recovery_report_is_advisory_and_preserves_all_refs(tmp_path, monkeypatch):
    monkeypatch.setenv("GIT_COMMITTER_DATE", "2000-01-01T00:00:00Z")
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=tmp_path, text=True).strip()

    git("init", "-q", "-b", "main")
    git("config", "user.name", "Fixture")
    git("config", "user.email", "fixture@example.invalid")
    file = tmp_path / "item"
    file.write_text("base")
    git("add", "item")
    git("commit", "-qm", "base")
    git("branch", "old")
    git("branch", "fix/release-readiness-4-5")
    git("update-ref", "refs/remotes/origin/old", "HEAD")
    git("update-ref", "refs/pull/1993/head", "HEAD")
    git("switch", "-qc", "topic")
    file.write_text("new")
    git("commit", "-qam", "patch")
    git("switch", "-q", "main")
    (tmp_path / "other").write_text("unrelated")
    git("add", "other")
    git("commit", "-qm", "independent")
    git("cherry-pick", "topic")
    file.write_text("later")
    git("commit", "-qam", "evolved")
    git("update-ref", "refs/remotes/origin/main", "HEAD")
    git("switch", "-qc", "local")
    file.write_text("unique")
    git("commit", "-qam", "local")
    before = git("show-ref")
    index = (tmp_path / ".git/index").read_bytes()
    cmd = [sys.executable, str(ROOT / "scripts/recovery_inventory.py")]

    def rows(days=90):
        data = json.loads(subprocess.check_output([*cmd, "--days", str(days)], cwd=tmp_path))
        assert data["dry_run"] and all(not row["delete_allowed"] for row in data["refs"])
        return {row["ref"]: row for row in data["refs"]}

    report = rows()
    assert report["refs/heads/topic"]["equivalence"] == "patch_equivalent"
    assert "push_unverified" in report["refs/heads/local"]["reasons"]
    assert "checked_out" in report["refs/heads/local"]["reasons"]
    assert "protected" in report["refs/pull/1993/head"]["reasons"]
    assert "protected" in report["refs/heads/fix/release-readiness-4-5"]["reasons"]
    assert report["refs/heads/old"]["disposition"] == "review_only"
    assert "retention_window" in rows(100000)["refs/heads/old"]["reasons"]
    expiry = report["refs/heads/old"]["expires_epoch"]
    assert rows(1)["refs/heads/old"]["expires_epoch"] == expiry - 89 * 86400
    (tmp_path / "untracked").write_text("hold")
    assert all("dirty_checkout" in row["reasons"] for row in rows().values())
    assert subprocess.run(cmd + ["--delete"], cwd=tmp_path).returncode == 2
    assert git("show-ref") == before
    assert (tmp_path / ".git/index").read_bytes() == index


def test_pytest_report_counts_without_leaking_skip_details(tmp_path):
    env = {**os.environ, "PYTHONPATH": os.pathsep.join([str(ROOT), str(ROOT / "src")]),
           "PYTEST_ADDOPTS": "", "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1"}
    (tmp_path / "test_sample.py").write_text(
        "import pytest\n"
        "def test_ok(): pass\n"
        "def test_skip(): pytest.skip('private literal')\n"
        "@pytest.mark.xfail\n"
        "def test_known(): assert False\n"
    )
    (tmp_path / "test_missing.py").write_text(
        "import pytest\npytest.skip('requires Windows', allow_module_level=True)\n"
    )
    for mode in ("collect", "execute"):
        path = tmp_path / f"{mode}.json"
        args = ["--collect-only"] if mode == "collect" else []
        subprocess.run([sys.executable, "-m", "pytest", "-p", "scripts.release_evidence",
                        "--release-report", str(path), "-q", *args], cwd=tmp_path, env=env, check=True)
        data = json.loads(path.read_text())
        assert data["selected"] == 3 and data["collection_skip_reasons"] == {"platform": 1}
        assert "private literal" not in path.read_text()
        if args:
            assert data["runtime"] is None and data["started"] == 0
        else:
            assert data["runtime"]["skip_reports"] == data["runtime"]["xfailed"] == 1
            assert data["runtime"]["passed"] == 1
