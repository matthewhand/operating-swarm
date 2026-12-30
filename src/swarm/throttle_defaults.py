"""Canonical default DRF throttle rates (no Django/DRF imports).

Imported by ``swarm.settings`` so the SPA read-burst defaults live in one
place. Kept dependency-free so tests can assert the numbers even though the
pytest suite disables throttling entirely (see ``settings.TESTING``), and so
``swarm.settings`` may import it while it is still executing -- importing
``swarm.throttling`` from there would recurse into DRF's ``api_settings``.

Each rate below ships as a ``DEFAULT_THROTTLE_RATES`` scope and is
env-overridable; the override names are documented in ``.env.example``:

  * ``anon``        -> ``SWARM_THROTTLE_ANON``
  * ``user``        -> ``SWARM_THROTTLE_USER``
  * ``anon_read``   -> ``SWARM_THROTTLE_ANON_READ``
  * ``user_read``   -> ``SWARM_THROTTLE_USER_READ``
  * ``anon_health`` -> ``SWARM_THROTTLE_ANON_HEALTH``
  * ``user_health`` -> ``SWARM_THROTTLE_USER_HEALTH``
"""

# Sustained budgets for mutating / unsafe requests.
ANON_RATE = "60/min"
USER_RATE = "120/min"

# Read-burst budgets for safe (read-only) requests: GET / HEAD / OPTIONS.
ANON_READ_RATE = "240/min"
USER_READ_RATE = "480/min"

# Seat-health poll budgets. The rail batches a whole tick's seats into one
# request, so these are sized per *poll* rather than per seat: a generous
# multiple of the write budget, because a poll is more expensive than a read
# and less urgent than a write, and it must never be able to exhaust a user's
# write allowance.
#
# The anon figure is the one that matters for the 429 incident this scope
# exists to close. Before it, an unauthenticated poll was charged to ``anon``
# (60/min) -- the same bucket as /v1/responses and the operator's own actions --
# so a fleet large enough to poll on a short interval throttled the user for
# traffic they did not generate. It is finite, which is the point: a
# pathological poll loop is still capped rather than exempted.
ANON_HEALTH_RATE = "240/min"
USER_HEALTH_RATE = "480/min"

# The width of every rate above, in seconds. DRF reads it from the
# ``N/min`` suffix; the telemetry log needs the same number to decide when a
# (client, endpoint) rejection bucket has closed, so it lives here rather than
# being written down a second time in the logging code.
RATE_WINDOW_SECONDS = 60
