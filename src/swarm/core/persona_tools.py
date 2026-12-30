"""Persona tool grants — deny-all, then re-allow. Narrowed at construction.

The problem this solves
-----------------------
A skeptic handed the engineer's tool set is not a skeptic. It can fix the
thing it was asked to review, and then it is reviewing its own edit — the one
reviewer whose pass costs nothing. OS can attach an MCP server to an agent but
cannot *subtract* a tool at runtime, so until now a read-only reviewer was
inexpressible.

The reference implementation resolves this with a declarative policy::

    deny  {action: "*", resource: "*"}
    then  allow the specific reads

That is the shape adopted here, and this module is the whole of it: a
:class:`ToolGrant` is a deny-all rule plus an explicit allow-list, and
:func:`resolve_grant` turns one into a resolved grant against a real catalogue
of tools. The resolved grant names what was *denied*, not only what was allowed,
so a reviewer can be shown the difference rather than asked to trust it.

Why construction, and not mutation
----------------------------------
A runtime mutator — ``grant.revoke(agent, "write_file")``, or a helper that
appends and removes on a live agent — lets *any* module remove *any other*
module's tool. That is precisely the asymmetry the reference has and OS
rejects: it turns every grant in :data:`swarm.core.team_rosters.TOOL_TYPES`
into a suggestion, because a mutator that can subtract can also subtract the
thing that was granted on purpose.

So the asymmetry is resolved by **construction order** instead. A persona agent
is built by :func:`build_persona_agent`, which resolves the grant *before* the
agent object exists and passes the result to the constructor. There is no API
in this module that removes a tool from an existing agent, because there is
nothing to remove: the narrow list *is* the agent's tool list. The engineer's
agent is built from the same function with a wider grant, so the difference
between the two personas is a difference in declarations, and both are readable
by an operator who wants to know why the skeptic cannot write files.

Unknown names are errors
------------------------
A name in the allow-list that the catalogue does not have is raised as
:class:`UnknownGrantTool`. It is not skipped. A silently-ignored unknown name
is the same failure as :mod:`swarm.core.rig_addresses` resolving an unknown
rig to "probably that one": a policy that looks narrower than it is. A grant
naming a tool the operator does not have installed should say so at build time.

What the deny rule does and does not say
----------------------------------------
``{"action": "*", "resource": "*"}`` is the honest way to spell "nothing is
allowed yet" in a policy language — it is the starting state, and every tool
the persona keeps had to be re-allowed by name. It is a default, not a claim:
:attr:`ToolGrant.denied` is what actually took effect, and
:func:`resolve_grant` will refuse a grant whose allow-list contains a name the
catalogue lacks.
"""

from __future__ import annotations

import logging
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any, Iterable, Mapping

logger = logging.getLogger(__name__)

#: The deny-all rule every persona grant starts from. Matching the reference
#: implementation's spelling keeps the two policies readable side by side:
#: nothing is allowed, and every surviving tool was re-allowed by name.
DENY_ALL: Mapping[str, str] = {"action": "*", "resource": "*"}

#: Tool-name prefixes treated as read-only by :func:`is_read_only_name`.
#:
#: A prefix match is not a security boundary — an MCP server is free to name a
#: mutating tool ``read_`` something. It is here so that the *default* read set
#: is expressible without enumerating every installed tool, and so that a grant
#: which re-allows a prefix has made a decision an operator can see. A grant
#: that wants a real boundary enumerates names explicitly.
READ_ONLY_PREFIXES: tuple[str, ...] = (
    "read_",
    "get_",
    "list_",
    "search_",
    "inspect_",
    "view_",
    "show_",
    "fs_",
    "git_status",
    "git_log",
    "git_diff",
    "catalog_",
)


class UnknownGrantTool(ValueError):
    """A grant names a tool the catalogue does not have.

    Raised instead of skipped: a policy that quietly ignores a name it cannot
    honour is a policy that is not what it says.
    """

    def __init__(self, names: Iterable[str]) -> None:
        self.names = tuple(sorted({str(name) for name in names if str(name)}))
        super().__init__(
            "grant names tool(s) absent from the catalogue: " + ", ".join(self.names)
        )


@dataclass(frozen=True)
class ToolRule:
    """One policy rule: an action glob and a resource glob."""

    action: str = "*"
    resource: str = "*"

    @property
    def deny_all(self) -> bool:
        """True when this rule matches everything — the starting state."""
        return self.action == "*" and self.resource == "*"

    def as_dict(self) -> dict[str, str]:
        return {"action": self.action, "resource": self.resource}

    @classmethod
    def from_dict(cls, raw: Any) -> "ToolRule":
        if not isinstance(raw, Mapping):
            return cls()
        return cls(
            action=str(raw.get("action") or "*"),
            resource=str(raw.get("resource") or "*"),
        )


@dataclass(frozen=True)
class ToolGrant:
    """Deny-all, then re-allow: a persona's declared tool policy.

    ``allow`` is the re-allow list. ``mandatory`` is re-allowed
    unconditionally because the persona cannot state a verdict or do its job
    without it — for the skeptic that is
    :data:`~swarm.core.classifier_verdict.SKEPTIC_VERDICT_TOOL`. ``mandatory``
    is kept separate so that "the tools the policy chose" and "the tool the
    contract requires" are distinguishable in an audit rather than merged into
    one list that cannot be questioned.
    """

    persona: str = ""
    allow: frozenset[str] = frozenset()
    mandatory: frozenset[str] = frozenset()
    #: When true, :func:`read_only_tool_names` may stand in for an explicit
    #: ``allow`` list. Off by default: an explicit list is the boundary.
    allow_read_only: bool = False

    @property
    def deny(self) -> ToolRule:
        """The rule in force before any re-allow. Always deny-all."""
        return ToolRule.from_dict(DENY_ALL)

    def as_dict(self) -> dict[str, Any]:
        return {
            "persona": self.persona,
            "deny": self.deny.as_dict(),
            "allow": sorted(self.allow),
            "mandatory": sorted(self.mandatory),
            "allow_read_only": self.allow_read_only,
        }


@dataclass(frozen=True)
class GrantedTools:
    """A grant resolved against a real catalogue.

    ``granted`` is the persona's tool list, in catalogue order.
    ``denied`` is every catalogue tool the deny-all rule removed and no
    re-allow rescued — the auditable half of the answer.
    """

    persona: str = ""
    granted: tuple[str, ...] = ()
    denied: tuple[str, ...] = ()

    def as_dict(self) -> dict[str, Any]:
        return {
            "persona": self.persona,
            "granted": list(self.granted),
            "denied": list(self.denied),
        }


def tool_name(tool: Any) -> str:
    """Best-effort name for a tool object, dict, or bare string."""
    if tool is None:
        return ""
    if isinstance(tool, str):
        return tool.strip()
    if isinstance(tool, Mapping):
        for key in ("name", "tool_name", "__name__"):
            value = str(tool.get(key) or "").strip()
            if value:
                return value
        return ""
    for attr in ("name", "tool_name", "__name__"):
        value = str(getattr(tool, attr, "") or "").strip()
        if value:
            return value
    return ""


def catalog_names(catalogue: Any) -> list[str]:
    """Every tool name in *catalogue*, in order, de-duplicated.

    Accepts what callers actually hold: a list of openai-agents ``FunctionTool``
    objects, a list of names, a mapping of name → tool, or any mapping of
    id → seat carrying a ``tools`` list. Order is preserved so a granted list is
    reproducible rather than set-ordered.
    """
    names: list[str] = []
    seen: set[str] = set()

    def _add(value: Any) -> None:
        name = tool_name(value)
        if name and name not in seen:
            seen.add(name)
            names.append(name)

    if catalogue is None:
        return names
    if isinstance(catalogue, Mapping):
        for key, value in catalogue.items():
            if isinstance(value, (list, tuple)):
                for item in value:
                    _add(item)
            else:
                _add(value)
        return names
    for item in catalogue:
        inner = getattr(item, "tools", None)
        if isinstance(inner, (list, tuple)):
            for tool in inner:
                _add(tool)
            continue
        _add(item)
    return names


def is_read_only_name(name: Any) -> bool:
    """Whether *name* looks read-only by prefix. Advisory, not a boundary."""
    text = str(name or "").strip().lower()
    if not text:
        return False
    return any(text == prefix or text.startswith(prefix) for prefix in READ_ONLY_PREFIXES)


def read_only_tool_names(catalogue: Any) -> frozenset[str]:
    """Read-only-looking names present in *catalogue*."""
    return frozenset(name for name in catalog_names(catalogue) if is_read_only_name(name))


def resolve_grant(grant: ToolGrant, catalogue: Any) -> GrantedTools:
    """Resolve *grant* against *catalogue* into granted and denied names.

    Deny-all is applied first and the re-allow list is then intersected with
    what the catalogue actually holds, so the granted set cannot name a tool the
    persona was not offered.

    ``mandatory`` is the one exception, and it is an honest one: those names are
    the tools the runtime supplies itself (for a persona, the verdict tool
    attached by
    :func:`swarm.core.classifier_verdict.attach_classifier_tools`), so they are
    not in the catalogue to begin with and requiring them there would make every
    persona grant raise against a perfectly ordinary installation. They are
    re-allowed unconditionally and listed first in the granted set, because a
    persona that cannot state its verdict is not a persona.

    A name in the ``allow`` list that the catalogue lacks is
    :class:`UnknownGrantTool` — raised, not dropped.
    """
    available = catalog_names(catalogue)
    available_set = set(available)

    requested = set(grant.allow)
    if grant.allow_read_only:
        requested |= set(read_only_tool_names(available))
    missing = {name for name in requested if name and name not in available_set}
    if missing:
        raise UnknownGrantTool(missing)

    granted_set = requested | set(grant.mandatory)
    # Mandatory tools lead, then catalogue order for the re-allowed ones, so the
    # result is reproducible rather than set-ordered.
    mandatory = tuple(name for name in sorted(grant.mandatory) if name)
    rest = tuple(name for name in available if name in requested)
    granted = mandatory + rest
    denied = tuple(name for name in available if name not in granted_set)
    return GrantedTools(persona=grant.persona, granted=granted, denied=denied)


def grants_differ(left: GrantedTools, right: GrantedTools) -> bool:
    """True when two resolved grants are not the same tool set.

    The narrowing assertion for a persona pair: a skeptic whose grant equals the
    engineer's is not narrowed, whatever its ``denied`` list claims.
    """
    return set(left.granted) != set(right.granted)


def select_tools(catalogue: Any, granted: Iterable[str]) -> list[Any]:
    """The tool objects in *catalogue* whose name is in *granted*.

    This is the whole of the narrowing, and it is a **filter over the
    catalogue, evaluated before any agent exists**. There is nothing to revoke
    afterwards because nothing has been built yet: the returned list is passed
    to the ``Agent`` constructor and becomes that agent's tool list.

    Order follows the catalogue, so the selection is reproducible.
    """
    wanted = {str(name) for name in granted if str(name)}
    selected: list[Any] = []
    for item in _iter_tools(catalogue):
        name = tool_name(item)
        if name and name in wanted and item not in selected:
            selected.append(item)
    return selected


def _iter_tools(catalogue: Any) -> Iterator[Any]:
    """Yield each tool object in *catalogue*, unwrapping seat-shaped values."""
    if catalogue is None:
        return
    if isinstance(catalogue, Mapping):
        for value in catalogue.values():
            yield from _iter_tools(value)
        return
    for item in catalogue:
        inner = getattr(item, "tools", None)
        if isinstance(inner, (list, tuple)):
            yield from inner
            continue
        yield item


__all__ = [
    "DENY_ALL",
    "READ_ONLY_PREFIXES",
    "GrantedTools",
    "ToolGrant",
    "ToolRule",
    "UnknownGrantTool",
    "catalog_names",
    "grants_differ",
    "is_read_only_name",
    "read_only_tool_names",
    "resolve_grant",
    "select_tools",
    "tool_name",
]
