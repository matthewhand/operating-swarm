"""Public visual export guard; historical GIF/capture assertions remain in the private evidence suite."""
import re
from swarm.core.handoff_graph import repo_root
from helpers.private_net import private_ip_hits

_SECRET_TOKEN = re.compile(
    r"(?<![A-Za-z0-9_])"  # not the tail of a longer word ("a|sk-", "di|sk-")
    r"sk-[A-Za-z0-9_\-]{8,}"  # credential-shaped tail, not a hyphenated word
)

_RAW_SECRET_NEEDLES = ("github_pat_", "ghp_")

def _secret_findings(text: str) -> list[str]:
    """Labels for every credential / private-IP hit in `text` (empty == clean).

    Never returns or logs the matched value: a hit is reported as `sk-<redacted>`
    so that a real key cannot be echoed into CI output.
    """
    lowered = text.lower()
    findings = ["sk-<redacted>" for _ in _SECRET_TOKEN.finditer(lowered)]
    findings += [n for n in _RAW_SECRET_NEEDLES if n in lowered]
    findings += ["private-IP-<redacted>" for _ in private_ip_hits(lowered)]
    return findings

def test_secret_detector_flags_credential_shapes():
    """Non-vacuity guard for `_secret_findings`.

    The detector was narrowed to a token-shaped match so that the product's own
    "ask-user" wording stops tripping the gate. That narrowing is only legitimate
    while real key shapes are still caught, so pin BOTH directions here.
    """
    must_flag = [
        "export OPENAI_API_KEY=sk-abc123def456ghi789jkl012mno345pqr678stu",
        "Authorization: Bearer sk-proj-0123456789abcdefghijklmnop",
        "ANTHROPIC_AUTH_TOKEN=sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "LITELLM_API_KEY=sk-l1234567890abcdefghij",
        "token github_pat_11ABCDEFG0aaaaaaaaaa_zzzzzzzzzzzzzzzzzzzzzzzz",
        "token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
        # Assembled at runtime, not written as literals: this file is itself
        # scanned by tests/contracts/repository/test_tracked_files_sanitization.py, and a literal
        # private IP written here would make THAT gate fail on this file.
        "host " + ".".join(("192", "168", "1", "50")),
        "host " + ".".join(("10", "0", "0", "7")),
    ]
    for probe in must_flag:
        assert _secret_findings(probe), f"detector MISSED a real credential shape: {probe[:24]}..."

    # English that merely CONTAINS the substring "sk-" must not be flagged.
    must_not_flag = [
        "Remote ask-user bridge. A remote agent can ask a question mid-turn.",
        "the ask-user tool resolves the same Future",
        "task-manager integration",
        "disk-space accounting",
        "risk-adjusted returns",
        'export OPENAI_API_KEY="sk-..."',  # the documented OpenAI placeholder
    ]
    for probe in must_not_flag:
        assert not _secret_findings(probe), f"detector flagged ordinary prose: {probe!r}"

def test_public_readme_and_docs_index_have_no_credential_shapes():
    root = repo_root()
    for f in (root / "README.md", root / "docs" / "README.md"):
        findings = _secret_findings(f.read_text(encoding="utf-8"))
        assert not findings, f"Credential-like material in {f.name}: {findings}"

def test_public_source_omits_historical_media_and_generated_state():
    root = repo_root()
    for name in ("docs/screenshots", "docs/proofs", "docs/demo/captures", "assets/readme"):
        assert not (root / name).exists(), f"Historical evidence is not a public source input: {name}"
    assert "assets/readme/" not in (root / "README.md").read_text(encoding="utf-8")
