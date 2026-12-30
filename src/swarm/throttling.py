"""Scoped DRF throttles for the SPA cold-mount read burst.

A cold SPA mount fans out dozens of read-only ``GET /v1/*`` requests in one
tick (preferences, LLM profiles, config options, skills, speech probe,
cli-agents, routines, mcp-plugins, remote health checks, CLI sessions per
agent…). Under the plain ``AnonRateThrottle`` / ``UserRateThrottle`` those
reads share the same small budget as writes (``anon`` 60/min, ``user``
120/min), so a normal first paint trips 429 and the UI fails to hydrate.

These subclasses give *safe* methods (GET/HEAD/OPTIONS) their own, larger
scope (``anon_read`` / ``user_read``) tracked under a distinct cache key, so:

* first paint hydrates without 429;
* writes keep the tighter base budget (``anon`` / ``user``);
* the read budget is still finite — a genuine flood of GETs is throttled.

A third scope exists for the same reason on a different axis. The seat-health
poll is a **POST** — it carries a body naming the seats to probe — so the
read split above cannot reach it: a POST is not a safe method, and it was being
charged to the ``anon`` write budget, the same bucket ``/v1/responses`` and the
operator's own actions draw on. The poll's rate is a function of how many seats
exist, not of what anybody is doing, so charging it to the write budget means a
large fleet throttles a user for something the user did not do. It gets its own
scope, sized per poll rather than per request, and it is still finite.

Security trade-off: reads are idempotent and the cheapest requests to serve,
so granting them a higher *sustained* rate (default 240/min anon, 480/min
user — still only 4–8 req/s) does not enable state change or bulk
exfiltration beyond what the base rates already permitted, while writes and
every unsafe method keep the original limits. The health scope is a liveness
signal: it is unauthenticated, read-only in effect, and its response reveals
only whether a named seat answers. Nothing is exempted — there is no
endpoint/method bypass.

These classes are wired up by ``swarm.settings`` (``DEFAULT_THROTTLE_CLASSES``
plus the matching rates); before that they were dead code and every SPA read was
charged against the write bucket. The wiring and the mixin below are two halves
of one fix: the mixin *refuses* to fall back to the base scope when its own scope
is absent, because that silent downgrade is indistinguishable from the bug it
replaces -- a deployment that throttles "correctly" and still 429s every cold
mount.
"""

from __future__ import annotations

from django.core.exceptions import ImproperlyConfigured
from rest_framework.throttling import AnonRateThrottle, UserRateThrottle

SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


class _ScopedMixin:
    """Route a named scope on the same client identity, refusing to fall back.

    Shared by both mixins below. ``missing_scope_message`` exists so each
    subclass can say which axis it failed to configure: a safe request falling
    back to the base scope charges reads against writes, and an unsafe request
    falling back does the reverse. Both are silent, both look like correct
    throttling, and both produce 429s nobody can explain from the config.
    """

    read_scope: str = ""
    missing_scope_message: str = ""

    def allow_request(self, request, view):
        rates = getattr(self, "THROTTLE_RATES", {}) or {}
        if request.method in SAFE_METHODS:
            # A missing read rate is a misconfiguration, not a fallback worth
            # taking. Falling through to the base scope charges SPA reads
            # against the *write* budget -- the exact defect these classes
            # exist to remove -- and it is invisible: the deployment looks
            # correctly throttled while every cold mount 429s. Say so instead,
            # naming the missing scope and what is actually configured.
            if self.read_scope not in rates:
                raise ImproperlyConfigured(
                    f"{type(self).__name__} serves safe requests "
                    f"({'/'.join(sorted(SAFE_METHODS))}) out of the "
                    f"{self.read_scope!r} scope, which is missing from "
                    f"REST_FRAMEWORK['DEFAULT_THROTTLE_RATES'] "
                    f"(configured scopes: {', '.join(sorted(rates)) or 'none'})."
                )
            self.scope = self.read_scope
            self.rate = self.get_rate()
            self.num_requests, self.duration = self.parse_rate(self.rate)
        return super().allow_request(request, view)


class _FixedScopeMixin:
    """Pin every request to one scope, whatever the method.

    The read split keys on method, so it cannot help an endpoint that is a POST
    for a structural reason. The health poll is exactly that: it names the seats
    to probe in a request body, so it cannot be a GET without moving the payload
    to a query string and losing the batching the rail depends on.

    A missing scope here is treated the same way as above -- raise, naming what
    is configured. The tempting fallback is to fall through to the base throttle,
    which is the behaviour this class exists to remove.
    """

    fixed_scope: str = ""
    scope_label: str = ""

    def allow_request(self, request, view):
        rates = getattr(self, "THROTTLE_RATES", {}) or {}
        # A table whose every value is None means throttling is switched off.
        # DRF always populates DEFAULT_THROTTLE_RATES with its own
        # ``{'user': None, 'anon': None}`` placeholders, so an emptiness check
        # sees a non-empty table even when this project configured nothing --
        # which is exactly the state the test harness runs in. Only a value that
        # is actually set counts as configured.
        configured = {name: rate for name, rate in rates.items() if rate}
        # "No rate is set anywhere" is a deliberate state, not a
        # misconfiguration, and must allow the request. Refusing here would turn
        # "no throttling" into a 500 on every call, which is the opposite of what
        # an absent limit means. A table with real rates but *not this one* is the
        # real error: falling through would charge the poll to the write budget
        # again, invisibly.
        if configured and self.fixed_scope and self.fixed_scope not in configured:
            raise ImproperlyConfigured(
                f"{type(self).__name__} serves {self.scope_label} out of the "
                f"{self.fixed_scope!r} scope, which is missing from "
                f"REST_FRAMEWORK['DEFAULT_THROTTLE_RATES'] "
                f"(configured scopes: {', '.join(sorted(configured))})."
            )
        if configured and self.fixed_scope:
            self.scope = self.fixed_scope
            self.rate = self.get_rate()
            self.num_requests, self.duration = self.parse_rate(self.rate)
        return super().allow_request(request, view)


class ReadBurstAnonRateThrottle(_ScopedMixin, AnonRateThrottle):
    """Guest throttle: safe reads use ``anon_read``; unsafe methods use ``anon``."""

    read_scope = "anon_read"


class ReadBurstUserRateThrottle(_ScopedMixin, UserRateThrottle):
    """Authenticated throttle: safe reads use ``user_read``; writes use ``user``."""

    read_scope = "user_read"


class HealthProbeAnonRateThrottle(_FixedScopeMixin, AnonRateThrottle):
    """Unauthenticated seat-health poll: its own budget, on any method.

    Sized per *poll*, not per request, because the rail batches a whole tick's
    seats into one request. The default is therefore a multiple of the write
    budget rather than a rate in its own right: a poll is more expensive than a
    read and less urgent than a write, and it must not be able to exhaust a
    user's write allowance.
    """

    fixed_scope = "anon_health"
    scope_label = "the unauthenticated seat-health poll"


class HealthProbeUserRateThrottle(_FixedScopeMixin, UserRateThrottle):
    """Authenticated seat-health poll, for the operator's own dashboard."""

    fixed_scope = "user_health"
    scope_label = "the authenticated seat-health poll"
