"""Measure a TrueForge instance's **write-path** auth posture without agent work.

#1823 is explicit about what is missing from #1673's evidence: the write path was
never tested, so "if the write path is confirmed unauthenticated, this becomes
Critical" stayed a static deduction from reading ``app.ts``. Testing it the
obvious way -- ``POST /api/v1/sessions`` with a real body -- would create a
session and execute an agent turn, including on the LAN instance whose agents
hold ``local-terminal``.

This measures it with a request that cannot do either. A body of ``{`` is
unparseable JSON, so the server cannot build a session from it; the write is
still a real write attempt on the real route. What the status code reports is
which layer answered:

* ``401`` -- a credential gate ran before body parsing and refused. The gate is
  real on this route.
* ``400`` with a body-parse message -- the request got *past* authentication
  into body parsing, so nothing refused it.

``400`` on its own would be weak: a broken body parser can also answer ``400``.
The contrast is what makes it a measurement. The same process sends the same
malformed body to ``/api/internal/schedules/runs/execute``, the one route group
that really does carry the API-key middleware (``app.ts:231`` -> ``:449``). If
that route answers ``401`` and the data API answers ``400`` on the same instance
at the same moment, then ``400`` on the data API is the absence of a gate and not
a quirk of the parser. If both answer the same thing, this measurement proves
nothing and the script says so instead of guessing.

Nothing here can start agent work: the body never parses, so no session id is
ever created, no turn is enqueued, and no agent tool runs. One POST per route per
instance. No credential is sent on the gated-route probe by design -- it is there
to demonstrate the gate, not to be passed.

Run: PYTHONPATH=src .venv/bin/python scripts/measure_trueforge_write_posture_1673.py [base_url ...]
"""

from __future__ import annotations

import json
import sys
import urllib.error
import urllib.request

# The route group that genuinely enforces: createApiKeyAuthMiddleware(TRUEFORGE_API_KEY),
# wrapped by withAuth at app.ts:449. Used as the live control, not as the subject.
GATED_ROUTE = "/api/internal/schedules/runs/execute"
# The route under test: createSessionsRouter + authMiddleware, app.ts:440.
DATA_WRITE_ROUTE = "/api/v1/sessions"
MALFORMED_BODY = b"{"

DEFAULT_BASE_URLS = ("http://127.0.0.1:8791",)


class ProbeError(RuntimeError):
    """The probe could not be completed, so it has no verdict to report."""


def probe(base_url: str, route: str, *, token: str | None = None) -> tuple[int, str]:
    """POST an unparseable body to ``route``; return ``(status, body)``.

    Read-only in effect: ``MALFORMED_BODY`` cannot satisfy any create schema, so
    a ``400`` here creates no session and starts no turn. Raises :class:`ProbeError`
    rather than guessing when the transport itself fails.
    """
    request = urllib.request.Request(
        f"{base_url.rstrip('/')}{route}",
        data=MALFORMED_BODY,
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    if token is not None:
        request.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status, response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:  # 4xx/5xx still carry the answer
        return exc.code, exc.read().decode("utf-8", "replace")
    except OSError as exc:
        raise ProbeError(f"{base_url}{route}: transport failed: {exc}") from exc


def classify(data_status: int, gated_status: int) -> str:
    """Return the verdict for one instance, and refuse to guess.

    ``gate_enforced``  -- the data write route refused without a credential.
    ``no_gate_on_write`` -- the data write route parsed the body while the
    control route refused: the write path is ungated.
    ``inconclusive`` -- the control route did not behave like a gate, or the data
    route refused for some reason that is not attributable to the gate, so this
    pair of responses settles nothing and must not be read as either verdict.
    """
    if gated_status != 401:
        return "inconclusive"
    if data_status == 401:
        return "gate_enforced"
    if data_status == 400:
        return "no_gate_on_write"
    return "inconclusive"


def measure(base_url: str, *, token: str | None = None) -> dict:
    """Probe both routes on one instance and return the raw result plus a verdict."""
    data_status, data_body = probe(base_url, DATA_WRITE_ROUTE)
    gated_status, gated_body = probe(base_url, GATED_ROUTE, token=token)
    return {
        "base_url": base_url,
        "data_route": {
            "route": DATA_WRITE_ROUTE,
            "status": data_status,
            "body": data_body.strip()[:200],
        },
        "control_route": {
            "route": GATED_ROUTE,
            "status": gated_status,
            "body": gated_body.strip()[:200],
        },
        "verdict": classify(data_status, gated_status),
        "created_anything": False,
    }


def main(argv: list[str]) -> int:
    base_urls = argv[1:] or list(DEFAULT_BASE_URLS)
    results = []
    for base_url in base_urls:
        try:
            results.append(measure(base_url))
        except ProbeError as exc:
            results.append({"base_url": base_url, "verdict": "probe_failed", "detail": str(exc)})
    print(json.dumps(results, indent=2))
    return 1 if any(r["verdict"] in {"inconclusive", "probe_failed"} for r in results) else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
