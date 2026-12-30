"""Measure #1659 against the live public instance through OS's own entry points.

Prints three things, none of them from a fixture:

1. ``R.check_health("openmuse_public")`` — the exact call the seat rail and
   ``seat_doctor`` make, so the detail below is the operator-visible string.
2. The raw ``GET /api/health`` body, so the mapping's claim can be compared with
   what the instance actually said.
3. What OS advertises as this kind's capabilities, because the second acceptance
   bullet is about the seat's tool surfaces: if OS never advertises a browser or
   computer surface for ``openmuse``, there is nothing that can be silently
   absent.

The three imports below are ordered deliberately: ``swarm.core.remotes`` installs
the remote-impl wiring on import, and importing an impl module first raises a
circular-import ``AttributeError``.

Run: DJANGO_DEBUG=true PYTHONPATH=src .venv/bin/python
     scripts/measure_openmuse_browser_capability_1659.py [remote_id]
"""

import json
import os
import sys

sys.path.insert(0, "src")

import django  # noqa: E402

os.environ.setdefault("DJANGO_DEBUG", "true")
os.environ.setdefault("DJANGO_SETTINGS_MODULE", "swarm.settings")
django.setup()

from swarm.core import remotes as R  # noqa: E402
from swarm.core.remote_harness import capabilities_for  # noqa: E402
from swarm.core.remote_impls import openmuse as om  # noqa: E402

remote_id = sys.argv[1] if len(sys.argv) > 1 else "openmuse_public"

health = R.check_health(remote_id, timeout=10.0)
print("== OS check_health (the operator-visible row) ==")
print("remote_id  ", remote_id)
print("state      ", repr(health.state))
print("ok         ", repr(health.ok))
print("http_status", repr(health.http_status))
print("detail     ", health.detail)

print()
print("== raw GET /api/health from this process ==")
# The same spec check_health resolved from real config, not the packaged
# default: printing the default's base_url next to a real verdict would be a lie.
spec = R.load_remote(remote_id, None)
print("base_url   ", spec.base_url)

# A-127's order, read directly rather than through a helper: the health route is
# unauthenticated on a stock instance, so the row asks it WITHOUT a credential
# first and only mints on an instance that gates the route. This script used to
# mint first unconditionally, which made a correct `check_health` row sit directly
# above an "requires an access key" error -- the proof tool reproducing the bug it
# was written to disprove. No credential is sent on this probe.
direct = R.http_json(
    "GET",
    f"{str(spec.base_url).rstrip('/')}/api/health",
    headers={"Accept": "application/json", "User-Agent": "open-swarm-remotes/1"},
    timeout=5.0,
)
print()
print("-- attempt 1: unauthenticated, no credential sent (the order the row uses)")
print("status     ", direct.status)
print("body       ", json.dumps(direct.body, default=str, sort_keys=True))
if direct.status not in R._UP:
    # Only an instance that actually refuses the unauthenticated read is worth
    # a second attempt; otherwise attempt 1 is the whole story.
    print()
    print("-- attempt 2: mint-then-call, only because attempt 1 was not 2xx")
    result, err, token = om._openmuse_call(spec, "GET", "/api/health", timeout=10.0)
    print("status     ", result.status if result is not None else None)
    print("error      ", err.detail if err is not None else None)
    if result is not None:
        scrubbed = om._scrub(result.body, spec, token) if result.status in R._UP else None
        print("body       ", json.dumps(scrubbed or result.body, default=str, sort_keys=True))

print()
print("== what OS advertises for this kind ==")
caps = capabilities_for("openmuse")
print("operate(advertised computer surface)", caps.operate)
print("capabilities", json.dumps(vars(caps), default=str, sort_keys=True))
