"""#1675 — `--deep` on a remote seat must say what the deep probe actually did.

The runbook's own closing line tells the operator that `--deep` "proves a turn
for more seats". For a **remote** seat `--deep` does not run a turn: it runs
`remotes.operate(list)`, a real data-API read. The report already honoured that
distinction — the row stays `unverified` with `turn_proved: false`, which is
right, because a list is not a turn.

What the report did *not* do was record the list's **outcome on success**. The
deep block only wrote evidence inside `if not ok:`, so:

* a list that failed → promoted to `broken` with a bucket and a remediation;
* a list that **succeeded** → a bare `deep_probe: "remotes.operate(list)"` label
  and nothing else.

Measured on this host, 2026-10-06, `seat_doctor --kind remote --deep --all`:
`trueforge`, `trueforge-2` and `omb` each carried `deep_probe` and each stayed
`unverified` — indistinguishable, in the output an operator reads, from a probe
that got no answer at all. So the operator is told a deep probe ran and learns
nothing about what it found, which is the same defect the rest of this report
exists to fix elsewhere: an unexplained state.

The fix records the outcome in both directions, and deliberately does **not**
promote a successful list to `ok`/`turn_proved` — a list is not a turn, and
inventing that promotion would trade this lie for a worse one.

Hermetic and inert: the probes are stubbed at the two functions `seat_doctor`
calls (`remotes.check_health`, `_remote_list`), so no network, no credential, no
model and no service is contacted.
"""

from __future__ import annotations

from typing import Any

import pytest

from swarm.core import seat_doctor as sd


class _Health:
    """The subset of ``HealthResult`` the remote probe reads."""

    def __init__(
        self,
        ok: bool = True,
        http_status: int = 200,
        state: str = "UP",
        detail: str = "http 200 on /healthz",
        gap: str = "",
    ):
        self.ok = ok
        self.http_status = http_status
        self.state = state
        self.detail = detail
        self.gap = gap
        self.latency_ms = 1
        self.version = None
        self.url = ""


class _Resolved:
    """The subset of ``RemoteSpec`` the remote probe reads."""

    def __init__(self) -> None:
        self.base_url = "http://198.51.100.7:8791"
        self.health_path = "/healthz"
        self.source = "config"
        self.version_path = "/healthz"
        self.api_key_env = "TRUEFORGE_API_KEY"
        self.session_cookie_env = ""
        self.api_key = ""
        self.cookie = ""
        self.kind = "trueforge"

    def origin(self) -> tuple[str, int]:
        return "198.51.100.7", 8791


@pytest.fixture
def remote(monkeypatch):
    """Stub the calls the remote probe makes; returns a mutable harness.

    ``remotes`` is imported *inside* ``_probe_remote_seat``, so the real module
    is patched rather than a local name.
    """
    from swarm.core import remotes as real_remotes

    state: dict[str, Any] = {"health": _Health(), "list": (True, "listed 1 agent(s)", 200)}
    # The stubs must accept the caller's signature, so their unused parameters
    # are the point, not an oversight; each carries its own ARG005 suppression.
    monkeypatch.setattr(
        real_remotes, "check_health", lambda seat_id, timeout=0.0: state["health"]  # noqa: ARG005
    )
    monkeypatch.setattr(real_remotes, "load_remote", lambda seat_id: _Resolved())  # noqa: ARG005
    monkeypatch.setattr(real_remotes, "is_configured", lambda seat_id: True)  # noqa: ARG005
    monkeypatch.setattr(real_remotes, "operate", lambda *a, **k: None)  # noqa: ARG005
    monkeypatch.setattr(sd, "_remote_list", lambda remote_id: state["list"])  # noqa: ARG005
    monkeypatch.setattr(sd, "_tcp_state", lambda host, port: "refused")  # noqa: ARG005
    return state


def _spec(seat_id: str = "trueforge") -> Any:
    return sd.SeatSpec(
        seat_id=seat_id,
        kind="remote",
        label=seat_id,
        origin="remote_config",
        base_url="http://198.51.100.7:8791",
    )


def _probe(*, deep: bool) -> Any:
    return sd._probe_remote_seat(_spec(), deep=deep, redactor=sd._Redactor())


# --- the defect: a successful deep list was silence --------------------------


def test_a_successful_deep_list_is_recorded_and_not_left_as_silence(remote) -> None:  # noqa: ARG001
    """The measured case: `deep_probe` present, verdict unchanged, no outcome."""
    finding = _probe(deep=True)

    assert finding.verdict == sd.VERDICT_UNVERIFIED, "a list is not a turn; the verdict must not move"
    assert finding.proves == sd.PROVES_LIVENESS
    assert finding.evidence["deep_probe"] == "remotes.operate(list)"
    # The three facts that were missing, and that make the row legible:
    assert finding.evidence["deep_ok"] is True
    assert "listed 1 agent" in finding.evidence["deep_detail"]
    assert finding.evidence["deep_http_status"] == 200
    # And it reaches the line the operator actually reads.
    assert "answered a real list" in finding.detail


def test_a_deep_list_that_answered_nothing_is_distinguishable(remote) -> None:  # noqa: ARG001
    """The whole point: these two rows must not look alike to an operator."""
    remote["list"] = (False, "", None)  # no answer, and no marker to bucket it

    finding = _probe(deep=True)

    assert finding.evidence["deep_probe"] == "remotes.operate(list)"
    assert finding.evidence["deep_ok"] is False
    # No status to record, and the row must not invent one.
    assert "deep_http_status" not in finding.evidence
    assert "answered a real list" not in finding.detail


# --- what must not change ---------------------------------------------------


def test_a_deep_list_does_not_promote_to_ok_or_claim_a_turn(remote) -> None:  # noqa: ARG001
    """Trading this lie for a worse one is not a fix."""
    finding = _probe(deep=True)

    assert finding.verdict != sd.VERDICT_OK
    assert finding.proves != sd.PROVES_TURN
    assert finding.as_dict()["turn_proved"] is False


def test_a_deep_auth_failure_still_promotes_and_still_carries_its_evidence(remote) -> None:
    """The branch that already worked must keep working, unchanged."""
    remote["list"] = (False, "requires auth. Name the env var in Settings → Remotes", 401)

    finding = _probe(deep=True)

    assert finding.verdict == sd.VERDICT_BROKEN
    assert finding.bucket == sd.BUCKET_AUTH
    assert finding.proves == sd.PROVES_NOTHING
    assert finding.evidence["deep_ok"] is False
    assert finding.evidence["deep_http_status"] == 401
    assert finding.remediation


def test_a_non_deep_run_records_nothing_about_a_list(remote) -> None:  # noqa: ARG001
    """Without `--deep` no list is attempted, so no list is claimed."""
    finding = _probe(deep=False)

    assert "deep_probe" not in finding.evidence
    assert "deep_ok" not in finding.evidence
    assert "answered a real list" not in finding.detail


def test_the_deep_detail_is_scrubbed_like_every_other_emitted_string(remote) -> None:
    """`--all --json` output is scrubbed before printing; a new field must be too."""
    remote["list"] = (False, "refused: token sk-live-AAAABBBBCCCCDDDD is wrong", 403)

    finding = _probe(deep=True)

    emitted = str(finding.as_dict())
    assert "sk-live-AAAABBBBCCCCDDDD" not in emitted


# --- the seam itself, so this cannot rot back ------------------------------


def test_the_probe_resolves_a_binary_through_the_products_own_resolver() -> None:
    """The regression that goes with the five repaired tests.

    ``seat_doctor`` used to answer "is this CLI installed?" with
    ``shutil.which`` on the bare ``PATH``. A-119 routed it through the product's
    own resolver, ``seat_health.resolve_cli_executable`` — which is what made
    the 22:07Z capture's ``not_installed`` bucket empty.

    Five tests in ``test_seat_doctor.py`` still patched ``seat_doctor.shutil``,
    which no longer exists, so every one of them died at ``AttributeError``
    before reaching a single assertion. They were not failing *tests*; they were
    tests that had stopped testing, which is worse: five CLI-path regressions
    reporting green-by-crash while proving nothing.

    So the seam is pinned from the module's own AST — if a bare ``shutil.which``
    or a re-introduced ``shutil`` import comes back, this goes red rather than
    letting the next reader trust a test that patches nothing.
    """
    import ast
    import pathlib

    source = pathlib.Path(sd.__file__ or "").read_text(encoding="utf-8")
    tree = ast.parse(source)

    imported = {
        alias.name
        for node in ast.walk(tree)
        if isinstance(node, (ast.Import, ast.ImportFrom))
        for alias in node.names
    }
    assert "shutil" not in imported, (
        "seat_doctor must resolve binaries through the product's own resolver; "
        "a shutil import here is how shutil.which on the bare PATH came back"
    )

    which_calls = [
        node.func.attr
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
    ]
    assert "which" not in which_calls, (
        "seat_doctor must not call shutil.which: the product launches CLI seats "
        "on a PATH widened by host_cli_path, so which reports not-installed for a "
        "binary that runs"
    )
    assert hasattr(sd, "resolve_cli_executable"), (
        "the resolver seat_doctor patches in tests must be the one it actually calls"
    )
