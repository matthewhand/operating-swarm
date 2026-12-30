"""slice 5 — REQ-203 harness wiring, moved verbatim out of
``swarm.core.remotes``. The ``RemoteHarness`` registrations (binders,
bound senders, ``_install_remote_harnesses``) live here; ``remotes``
imports this module and calls :func:`install` once at import. References
to ``remotes`` names go through ``R`` so monkeypatching still lands.
"""

from __future__ import annotations

import importlib
import os
import re
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:  # annotations only, never evaluated at runtime
    # These names are used in ANNOTATIONS ONLY -- 'from __future__ import
    # annotations' keeps them strings, never evaluated at runtime -- and a
    # runtime import of swarm.core.remotes here would close the import cycle
    # these modules exist to avoid: their bodies reach remotes through the
    # lazily-imported module object 'R' instead. Without this declaration
    # ruff F821 reports every one of those annotations as an undefined name
    # and a type checker resolves them to nothing.
    from swarm.core.remotes import HealthResult, OperateResult, RemoteSpec

R: Any = importlib.import_module("swarm.core.remotes")

# The authority's userinfo, matched on the raw string rather than through
# ``urlparse`` so a malformed address still classifies instead of raising.
_URL_USERINFO_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.\-]*://[^/@?#]*@")
# The exact shape `os.path.expandvars` resolves. `$NAME` without braces is
# deliberately not matched: it is not what a base_url reference looks like, and
# matching it would refuse an ordinary path containing a dollar sign.
_ENV_REF_RE = re.compile(r"\$\{[A-Za-z_][A-Za-z0-9_]*\}")
_USERINFO_MASK = "<redacted>"


def _split_userinfo(url: Any) -> tuple[str, str, str] | None:
    """``(head, userinfo, "@" + rest)`` for a URL that carries userinfo.

    ``head`` keeps the ``scheme://``; a scheme-less address is prefixed for the
    match only, and the returned pieces come from the caller's own string. The
    split is on the *first* ``@`` before any ``/``, ``?`` or ``#``, which is
    what makes it the authority's userinfo rather than a path or a query.
    """
    raw = str(url or "").strip()
    if not raw:
        return None
    if "://" not in raw:
        # A scheme-less address is prefixed for the match only; the synthetic
        # scheme is never echoed back, so `head` stays empty and the userinfo is
        # the whole string up to the '@'.
        match = _URL_USERINFO_RE.match("http://" + raw)
        if not match:
            return None
        return "", raw[: match.end() - len("http://") - 1], raw[match.end() - len("http://") - 1 :]
    match = _URL_USERINFO_RE.match(raw)
    if not match:
        return None
    # The regex consumes `scheme://`, so the userinfo starts after it and the
    # '@' is the last character of the match.
    start = raw.index("://") + 3
    return raw[:start], raw[start : match.end() - 1], raw[match.end() - 1 :]


def url_userinfo_of(url: Any) -> str:
    """The literal ``user[:password]@`` of a URL, or ``""`` when it has none.

    Deliberately *literal*: this runs before expansion, so an operator's
    ``${TOKEN}`` is reported as the reference it is, not as a secret. A
    scheme-less address (``user:pass@host:8791``) is classified too, because
    ``_normalize_base_url`` accepts that shape and would later prepend a scheme
    to it.
    """
    raw = str(url or "").strip()
    if not raw:
        return ""
    parts = _split_userinfo(raw)
    return parts[1] if parts else ""


def base_url_expand(value: Any) -> str:
    """``os.path.expandvars`` for a remote address, except inside its userinfo.

    #1673 hardening (5), on OS's side of it. ``remotes._expand`` runs plain
    ``expandvars`` over ``base_url``, so an operator who wrote the obvious
    ``http://user:${TOKEN}@host:8791`` got the resolved secret substituted
    *into the URL* — the one place a credential is most likely to be surfaced,
    because ``base_url`` is rendered in Settings, quoted in error text and
    written to logs, while ``_auth_headers`` sends the very same secret
    properly, in a header.

    So a reference in userinfo is left as written. The address then fails closed
    (it authenticates as the literal string, not as the secret) and stays
    visibly wrong instead of quietly becoming a leaked credential. Everything
    outside the userinfo still expands normally, so a plain ``${HOST}`` remote
    keeps working.
    """
    raw = str(value or "")
    if not raw:
        return ""
    parts = _split_userinfo(raw)
    if parts is None:
        return os.path.expandvars(raw)
    head, userinfo, tail = parts
    if not _ENV_REF_RE.search(userinfo):
        return os.path.expandvars(raw)
    return f"{os.path.expandvars(head)}{userinfo}{os.path.expandvars(tail)}"


def redacted_base_url(url: Any) -> str:
    """A remote's address with its whole userinfo masked, for anything read.

    #1673 hardening (5), second half: "at least redact userinfo when rendering a
    remote". A literal password an operator typed into a URL is a secret too,
    and the reference above only stops the *expanded* case. The shape is kept —
    scheme, ``@``, host, port, path — so a renderer can still resolve the
    address; only the credential half is replaced.

    ``swarm.utils.redact.redact_uri_credentials`` was the obvious reuse and is
    used elsewhere for URIs, but it masks only the password segment and returns
    a passwordless ``user@host`` untouched, which is not enough for a field whose
    whole job is to be read by a human.
    """
    parts = _split_userinfo(url)
    if parts is None:
        return str(url or "")
    head, _userinfo, tail = parts
    return f"{head}{_USERINFO_MASK}{tail}"


def anonymous_access_note(spec: Any) -> str:
    """Name the exposure when an UP answer arrived with no credential attached.

    ``remotes._auth_headers`` sends a bearer only when the spec carries a
    *resolved* key — an unresolved ``${ENV_VAR}`` placeholder is deliberately not
    sent. So when the health prober sent no ``Authorization`` and no ``Cookie``
    and the instance still answered ``2xx``, the instance is serving anyone who
    can reach it, while Settings shows a green row that does not say so.

    What this claims is bounded on purpose: it is an observation about the
    request this process actually made. It cannot tell a permissive instance
    from one that would also admit a stranger on a different path, so it says
    "answered a request carrying no credential" and never "is
    unauthenticated". The other side of the pair already exists — a ``401``
    becomes the named env-var remediation in ``remote_impls/trueforge.py`` — so a
    remote that refuses us and a remote that admits anyone are now
    distinguishable instead of both reading UP.

    Lives here, not in the kernel: ``tests/unit/test_issue812_impls_move.py``
    holds ``remotes.py`` to a line high-water mark, and a health *sentence* is
    presentation, not kernel logic.
    """
    headers = R._auth_headers(spec)
    if headers.get("Authorization") or headers.get("Cookie"):
        return ""
    return (
        " · this instance answered a request carrying no credential, so anyone "
        "who can reach it is served the same answer"
    )


def install() -> None:
    """Public alias kept for the moved installer (module-private upstream)."""
    _install_remote_harnesses()


def _bind_health(impl_id: str):
    def _health(spec: RemoteSpec, *, timeout: float, config: dict[str, Any] | None = None) -> HealthResult:  # noqa: ARG001
        target_id = spec.id if hasattr(spec, "id") and spec.id else impl_id
        return R.check_health(target_id, config=config, timeout=timeout)

    return _health


def _bind_http_list(fn):
    def _list(spec: RemoteSpec, *, timeout: float, config: dict[str, Any] | None = None) -> OperateResult:  # noqa: ARG001
        return fn(spec, timeout)

    return _list


def _hermes_send_bound(
    spec: R.RemoteSpec,
    prompt: str,
    target: str = "",  # noqa: ARG001 — RemoteHarness.send signature
    *,
    timeout: float,
    config: dict[str, Any] | None = None,  # noqa: ARG001
    session_id: str | None = None,
) -> R.OperateResult:
    from swarm.remotes.hermes import send_hermes

    return send_hermes(spec, prompt, timeout, target, session_id)


def _anythingllm_send_bound(
    spec: R.RemoteSpec,
    prompt: str,
    target: str = "",
    *,
    timeout: float,
    config: dict[str, Any] | None = None,  # noqa: ARG001
    session_id: str | None = None,
) -> R.OperateResult:
    return R._anythingllm_send(spec, prompt, timeout, session_id=session_id, target=target)



def _n8n_send_bound(
    spec: R.RemoteSpec,
    prompt: str,
    target: str = "",
    *,
    timeout: float,
    config: dict[str, Any] | None = None,  # noqa: ARG001
    session_id: str | None = None,
) -> R.OperateResult:
    send_timeout = timeout if timeout != R._OPERATE_TIMEOUT_S else R._N8N_SEND_TIMEOUT_S
    return R._n8n_send(spec, prompt, send_timeout, session_id=session_id, target=target)



def _flowise_send_bound(
    spec: R.RemoteSpec,
    prompt: str,
    target: str = "",
    *,
    timeout: float,
    config: dict[str, Any] | None = None,  # noqa: ARG001
    session_id: str | None = None,
) -> R.OperateResult:
    send_timeout = timeout if timeout >= 30 else R._FLOWISE_SEND_TIMEOUT_S
    return R._flowise_send(spec, prompt, send_timeout, session_id=session_id, target=target)



def _openwebui_list_bound(
    spec: R.RemoteSpec, *, timeout: float, config: dict[str, Any] | None = None  # noqa: ARG001
) -> R.OperateResult:
    from swarm.core.openwebui_remote import openwebui_list

    return openwebui_list(spec, timeout)


def _openwebui_send_bound(
    spec: R.RemoteSpec,
    prompt: str,
    *,
    target: str = "",
    timeout: float,
    session_id: str | None = None,
    config: dict[str, Any] | None = None,  # noqa: ARG001
) -> R.OperateResult:
    from swarm.core.openwebui_remote import openwebui_send, send_timeout

    return openwebui_send(
        spec, prompt, send_timeout(timeout), session_id=session_id, target=target
    )


def _omb_send_bound(
    spec: R.RemoteSpec,
    prompt: str,
    target: str = "",
    *,
    timeout: float,
    config: dict[str, Any] | None = None,  # noqa: ARG001
    session_id: str | None = None,
) -> R.OperateResult:
    return R._omb_send(spec, prompt, target or (session_id or ""), timeout)


def _rakazo_send_bound(
    spec: R.RemoteSpec,
    prompt: str,
    target: str = "",
    *,
    timeout: float,
    config: dict[str, Any] | None = None,  # noqa: ARG001
    session_id: str | None = None,  # noqa: ARG001
) -> R.OperateResult:
    return R._rakazo_send(spec, prompt, target, timeout)


def _swarm_send_bound(
    spec: R.RemoteSpec,
    prompt: str,
    target: str = "",
    *,
    timeout: float,
    config: dict[str, Any] | None = None,  # noqa: ARG001
    session_id: str | None = None,
) -> R.OperateResult:
    # Forwarded, not swallowed: for a nested swarm the session id IS the child's
    # ``resp_*`` id, and dropping it here would quietly turn every continuation
    # into a first turn.
    return R._swarm_send(spec, prompt, target, timeout, session_id=session_id)


def _trueforge_send_bound(
    spec: R.RemoteSpec,
    prompt: str,
    target: str = "",
    *,
    timeout: float,
    config: dict[str, Any] | None = None,  # noqa: ARG001
    session_id: str | None = None,
) -> R.OperateResult:
    return R._trueforge_send(spec, prompt, target=target, timeout=timeout, session_id=session_id)


def _octop_send_bound(
    spec: R.RemoteSpec,
    prompt: str,
    target: str = "",
    *,
    timeout: float,
    config: dict[str, Any] | None = None,  # noqa: ARG001
    session_id: str | None = None,
) -> R.OperateResult:
    return R._octop_send(spec, prompt, timeout, session_id=session_id, target=target)


def _openmuse_send_bound(
    spec: R.RemoteSpec,
    prompt: str,
    target: str = "",
    *,
    timeout: float,
    config: dict[str, Any] | None = None,  # noqa: ARG001
    session_id: str | None = None,
) -> R.OperateResult:
    return R._openmuse_send(spec, prompt, timeout, session_id=session_id, target=target)


def _orca_health_bound(
    spec: R.RemoteSpec, *, timeout: float, config: dict[str, Any] | None = None
) -> R.HealthResult:
    return R._orca_health(spec, timeout, config)


def _orca_list_bound(
    spec: R.RemoteSpec, *, timeout: float, config: dict[str, Any] | None = None  # noqa: ARG001
) -> R.OperateResult:
    return R._orca_unsupported(spec, "list")


def _orca_send_bound(
    spec: R.RemoteSpec,
    prompt: str,  # noqa: ARG001
    target: str = "",  # noqa: ARG001
    *,
    timeout: float,  # noqa: ARG001
    config: dict[str, Any] | None = None,  # noqa: ARG001
    session_id: str | None = None,  # noqa: ARG001
) -> R.OperateResult:
    return R._orca_unsupported(spec, "send")


def _paperclip_health_bound(
    spec: R.RemoteSpec, *, timeout: float, config: dict[str, Any] | None = None  # noqa: ARG001
) -> R.HealthResult:
    """Probe the spec's own instance, not a re-resolved catalog id.

    ``_bind_health`` would reload by id and hand the result to the generic
    prober, which asks the spec's default ``/health``. This instance serves
    ``/api/health``, so the generic prober could only ever see a 404 and
    report a live harness as down.
    """
    return R._paperclip_health(spec, timeout)


def _paperclip_list_bound(
    spec: R.RemoteSpec, *, timeout: float, config: dict[str, Any] | None = None  # noqa: ARG001
) -> R.OperateResult:
    return R._paperclip_list(spec, timeout)


def _paperclip_send_bound(
    spec: R.RemoteSpec,
    prompt: str,
    target: str = "",
    *,
    timeout: float,
    config: dict[str, Any] | None = None,  # noqa: ARG001
    session_id: str | None = None,
) -> R.OperateResult:
    return R._paperclip_send(spec, prompt, timeout, session_id=session_id, target=target)


def _paperclip_operate_bound(
    spec: R.RemoteSpec,
    op: str,
    *,
    timeout: float,
    config: dict[str, Any] | None = None,
    prompt: str = "",  # noqa: ARG001
    target: str = "",
    session_id: str | None = None,
) -> R.OperateResult:
    return R._paperclip_operate(
        spec,
        op,
        timeout=timeout,
        config=config,
        target=target,
        session_id=session_id,
    )


# Operate verbs that only a ``tasks=True`` harness implements are dispatched
# to that harness's own ``operate_fn`` from HERE, beside the registrations.
# ``HARNESS_TASK_OPS`` (the verb names) stays in ``remotes`` as catalog data,
# beside the list/send/routines tuple operate() already carries.
#
# The seam belongs with the registrations because a task harness is a *declared
# capability* (``RemoteCapabilities.tasks``) plus an impl method -- not a branch
# the kernel has to learn about. That is what lets the next task harness cost
# one module + one registration and keeps ``remotes.py`` on its own side of the
# #812 alarm (kernel = config persistence, specs, health, operate's guards,
# catalog).


def _unknown_operate_detail(rkind: str, op: str) -> str:
    """Unknown-op message naming only verbs this harness actually has."""
    verbs = "list, send, or routines"
    try:
        from swarm.core.remote_harness import capabilities_for

        if capabilities_for(rkind).tasks:
            verbs += ", or " + "/".join(R.HARNESS_TASK_OPS)
    except Exception:  # never let a help string change a verdict
        pass
    return f"Unknown op '{op}'. Use {verbs}."


def _harness_task_operate(
    remote_id: str,
    op: str,
    spec: R.RemoteSpec,
    rkind: str,
    *,
    timeout: float,
    config: dict[str, Any] | None,
    target: str,
    session_id: str | None,
) -> R.OperateResult:
    """Task verbs for a ``tasks=True`` harness, through its own operate_fn.

    A harness that does not declare ``tasks`` gets the honest unknown-op answer,
    never a task-shaped result it has no implementation for.
    """
    from swarm.core.remote_harness import capabilities_for, get_harness

    harness = get_harness(rkind) if capabilities_for(rkind).tasks else None
    if harness is None:
        declared = capabilities_for(rkind).tasks
        return R.OperateResult(
            remote=remote_id,
            op=op,
            ok=False,
            detail=(
                f"{R.kind_label(rkind)} declares task work but has no registered harness."
                if declared
                else _unknown_operate_detail(rkind, op)
            ),
        )
    try:
        return harness.operate(
            spec, op, timeout=timeout, config=config, target=target, session_id=session_id
        )
    except Exception as exc:  # never let a task verb take down the process
        R.logger.warning("remotes.operate %s %s failed: %s", remote_id, op, exc)
        return R.OperateResult(
            remote=remote_id, op=op, ok=False, detail=f"operate error: {exc}"
        )


def _openmuse_operate_bound(
    spec: R.RemoteSpec,
    op: str,
    *,
    timeout: float,
    config: dict[str, Any] | None = None,
    prompt: str = "",
    target: str = "",
    session_id: str | None = None,
) -> R.OperateResult:
    return R._openmuse_operate(
        spec,
        op,
        timeout=timeout,
        config=config,
        prompt=prompt,
        target=target,
        session_id=session_id,
    )


def _trueforge_routines_bound(
    spec: R.RemoteSpec,
    *,
    timeout: float,
    config: dict[str, Any] | None = None,  # noqa: ARG001
) -> R.OperateResult:
    return R._trueforge_routines(spec, timeout=timeout)


def _herdr_list_bound(
    spec: R.RemoteSpec,
    *,
    timeout: float,
    config: dict[str, Any] | None = None,
) -> R.OperateResult:
    return R._herdr_list(spec, timeout, config)


def _herdr_send_bound(
    spec: R.RemoteSpec,
    prompt: str,
    target: str = "",
    *,
    timeout: float,
    config: dict[str, Any] | None = None,
    session_id: str | None = None,  # noqa: ARG001
) -> R.OperateResult:
    del prompt, target, timeout, config
    return R.OperateResult(spec.id,"send",False,"Herdr terminal is read-only; select its native machine and tab.")


def _herdr_operate_bound(
    spec: R.RemoteSpec,
    op: str,
    *,
    timeout: float,
    config: dict[str, Any] | None = None,
    prompt: str = "",
    target: str = "",
    session_id: str | None = None,  # noqa: ARG001
) -> R.OperateResult:
    del prompt, target
    if op == "interrogate":
        return R.OperateResult(spec.id,"interrogate",False,"Use the exact native terminal read operation.")
    if op == "list":
        return R._herdr_list(spec, timeout, config)
    return R.OperateResult(spec.id,"send",False,"Herdr terminal is read-only; select its native machine and tab.")


def _install_remote_harnesses() -> None:
    """Map existing remotes.py adapters onto :class:`RemoteHarness` (REQ-203)."""
    from swarm.core.remote_harness import (
        BoundRemoteHarness,
        RemoteCapabilities,
        capabilities_for,
        register_harness,
    )

    register_harness(
        BoundRemoteHarness(
            impl_id="hermes",
            label="Hermes",
            capabilities=capabilities_for("hermes"),
            health_fn=_bind_health("hermes"),
            list_fn=_bind_http_list(R._hermes_list),
            send_fn=_hermes_send_bound,
        )
    )
    register_harness(
        BoundRemoteHarness(
            impl_id="omb",
            label="OpenMousBot",
            capabilities=capabilities_for("omb"),
            health_fn=_bind_health("omb"),
            list_fn=_bind_http_list(R._omb_list),
            send_fn=_omb_send_bound,
        )
    )
    register_harness(
        BoundRemoteHarness(
            impl_id="rakazo",
            label="Rakazo",
            capabilities=capabilities_for("rakazo"),
            health_fn=_bind_health("rakazo"),
            list_fn=_bind_http_list(R._rakazo_list),
            send_fn=_rakazo_send_bound,
        )
    )
    register_harness(
        BoundRemoteHarness(
            impl_id="herdr",
            label="Herdr",
            capabilities=capabilities_for("herdr"),
            health_fn=_bind_health("herdr"),
            list_fn=_herdr_list_bound,
            send_fn=_herdr_send_bound,
            operate_fn=_herdr_operate_bound,
        )
    )
    register_harness(
        BoundRemoteHarness(
            impl_id="swarm",
            label="Swarm",
            capabilities=capabilities_for("swarm"),
            health_fn=_bind_health("swarm"),
            list_fn=_bind_http_list(R._swarm_list),
            send_fn=_swarm_send_bound,
        )
    )
    register_harness(
        BoundRemoteHarness(
            impl_id="anythingllm",
            label="AnythingLLM",
            capabilities=capabilities_for("anythingllm"),
            health_fn=_bind_health("anythingllm"),
            list_fn=_bind_http_list(R._anythingllm_list),
            send_fn=_anythingllm_send_bound,
        )
    )
    register_harness(
        BoundRemoteHarness(
            impl_id="openwebui",
            label="Open WebUI",
            capabilities=capabilities_for("openwebui"),
            health_fn=_bind_health("openwebui"),
            list_fn=_openwebui_list_bound,
            send_fn=_openwebui_send_bound,
        )
    )
    register_harness(
        BoundRemoteHarness(
            impl_id="flowise",
            label="Flowise",
            capabilities=capabilities_for("flowise"),
            health_fn=_bind_health("flowise"),
            list_fn=_bind_http_list(R._flowise_list),
            send_fn=_flowise_send_bound,
        )
    )
    register_harness(
        BoundRemoteHarness(
            impl_id="n8n",
            label="n8n",
            capabilities=capabilities_for("n8n"),
            health_fn=_bind_health("n8n"),
            list_fn=_bind_http_list(R._n8n_list),
            send_fn=_n8n_send_bound,
        )
    )
    register_harness(
        BoundRemoteHarness(
            impl_id="trueforge",
            label="TrueForge",
            # Declared by the impl, not a core vendor table: TrueForge exposes
            # GET /api/v1/sessions, so the picker must offer resume.
            capabilities=RemoteCapabilities(routines=True, sessions=True, elicit_questions=True),
            health_fn=_bind_health("trueforge"),
            list_fn=_bind_http_list(R._trueforge_list),
            send_fn=_trueforge_send_bound,
            routines_fn=_trueforge_routines_bound,
        )
    )
    register_harness(
        BoundRemoteHarness(
            impl_id="octop",
            label="Tencent Octop",
            # Threads live on the Octop server. OS sends one turn and resumes
            # agent_id:thread_id; it does not replay history or pin a model.
            capabilities=RemoteCapabilities(
                sessions=True,
                server_managed_context=True,
                transport="http",
            ),
            health_fn=_bind_health("octop"),
            list_fn=_bind_http_list(R._octop_list),
            send_fn=_octop_send_bound,
        )
    )
    register_harness(
        BoundRemoteHarness(
            impl_id="openmuse",
            label="OpenMuse",
            # Declared here, not in a core vendor table: an OpenMuse *task*
            # is the resumable unit (its id is the session id), and a task
            # can stop on a pending question the operator answers via
            # POST /api/agent/tasks/:id/input. So sessions + ask-user, and
            # OpenMuse owns the context — OS never replays the task history.
            #
            # `agents=False`: OpenMuse has no nested roster. Its list rows are
            # tasks, and a task's title is the prompt that started it, so
            # offering those rows as agents put "Reply with exactly: OK" in an
            # agent picker and made selecting one write `?session=<task id>`.
            # The SPA reads this declaration and mounts no Agents control.
            capabilities=RemoteCapabilities(
                sessions=True,
                agents=False,
                elicit_questions=True,
                server_managed_context=True,
                transport="http",
            ),
            health_fn=_bind_health("openmuse"),
            list_fn=_bind_http_list(R._openmuse_list),
            send_fn=_openmuse_send_bound,
            # pause / resume / cancel / retry on one task.
            operate_fn=_openmuse_operate_bound,
        )
    )
    register_harness(
        BoundRemoteHarness(
            impl_id="paperclip",
            label="Paperclip",
            # Declared here, not in a core vendor table. A Paperclip *task* is
            # the delegated unit and has its own external id and lifecycle;
            # there is no chat transcript to resume, so `sessions` stays False
            # and no task id may reach a `?session=` control. `agents=True`
            # because Paperclip workers are what a task can be assigned to and
            # they belong in agent selection -- they are not inference models,
            # so they never reach the composer provider list. `tasks=True` is
            # the axis the SPA reads to disable native session/streaming
            # controls instead of offering a composer whose reply could only
            # ever be an acknowledgement.
            #
            # Deliberately False: routines/schedules (no recurring work) and
            # the ask-user bridge (a task pause is not a chat question).
            capabilities=RemoteCapabilities(tasks=True, sessions=False, agents=True),
            health_fn=_paperclip_health_bound,
            list_fn=_paperclip_list_bound,
            send_fn=_paperclip_send_bound,
            # `task` / `cancel-task`: read one task's status and its recorded
            # result, and request cancellation of the run executing it.
            operate_fn=_paperclip_operate_bound,
        )
    )
    # OpenRig uses a dedicated owner-scoped native queue API, not the
    # generic chat/task UI until that UI can preserve exact request receipts.
    def openrig_health(spec, *, timeout, config=None):
        from swarm.remotes.openrig import OpenRigAdapter

        return OpenRigAdapter(spec, config).health(timeout, config)

    def openrig_list(spec, *, timeout, config=None):
        from swarm.remotes.openrig import OpenRigAdapter

        return OpenRigAdapter(spec, config).list(timeout)

    def openrig_send(spec, prompt, target="", *, timeout, config=None, session_id=None):
        from swarm.remotes.openrig import OpenRigAdapter

        return OpenRigAdapter(spec, config).send(prompt, timeout, target=target, session_id=session_id)

    register_harness(
        BoundRemoteHarness(
            impl_id="openrig",
            label="OpenRig",
            capabilities=RemoteCapabilities(list=False, send=False, health=False, agents=False, native_queue=True),
            health_fn=openrig_health,
            list_fn=openrig_list,
            send_fn=openrig_send,
        )
    )
    register_harness(
        BoundRemoteHarness(
            impl_id="orca",
            label="Orca",
            # Read-only local metadata connection via host-owned `orca-ide`.
            # Advertises health only; list/send/sessions/agents stay False so
            # chat pickers never offer unsupported dispatch.
            capabilities=RemoteCapabilities(
                list=False,
                send=False,
                health=True,
                agents=False,
                sessions=False,
                tasks=False,
                transport="cli",
            ),
            health_fn=_orca_health_bound,
            list_fn=_orca_list_bound,
            send_fn=_orca_send_bound,
        )
    )


