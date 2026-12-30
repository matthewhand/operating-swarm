"""A stored LLM profile is a *connection*, and a connection has a lifecycle.

This module is the whole of that lifecycle for a stored ``llm.<id>`` record: the
fields that describe it (:data:`ENABLED_KEY`, :data:`ALLOWLIST_KEY`,
:data:`PREFIX_KEY`, and — since #1833 — :data:`HIDDEN_MODELS_KEY` and
:data:`MODEL_CAPABILITIES_KEY`), what they mean, how they compose into the ids a
client sees, and the two refusals the write path applies before it persists.

Why it is its own module
------------------------
:mod:`swarm.core.llm_task_routing` already knows how to *resolve* a stored name to
a model, and :mod:`swarm.core.llm_profile_credentials` already knows how to keep a
credential reference from being lost on save. Both of those are single-purpose
factories with exactly one gate. The connection lifecycle is a third thing and it
has no home: the questions "is this connection switched off", "which upstream ids
may it serve", "what is its stable identity" and "does this save collide with a
sibling" are answered by a dozen call sites in the routing layer today, which is
how a disabled row ends up disagreeing with an enabled one about its own model.

So: one declaration, imported by every caller. Nothing here reaches for a
provider, reads a secret or touches Django.

Three names, and none of them is the upstream one
-------------------------------------------------
The distinction the whole design turns on:

``connection id``
    ``llm.<id>`` — the stored record's own name. Stable, unique by construction,
    and the only name a binding should ever store.
``connection identity``
    :func:`connection_identity` — ``<connection id>::<upstream model>``. The pair
    that stays stable when the operator renames the prefix, and that cannot
    collide when two connections serve the same upstream model.
``display / catalog prefix``
    :data:`PREFIX_KEY` — a *label*. It is prepended to an upstream model id to
    form a catalog row id so the operator can tell ``acme/gpt-4o`` from
    ``openai/gpt-4o``. It is never sent to a provider, it is never part of a
    connection identity, and renaming it is a cosmetic act.

That separation is why the prefix needs a collision check rather than being
trusted: two connections behind one gateway model both publish ``gpt-4o``, and
whichever the catalog saw first would silently answer for both. The prefix is
the operator's way out, so the write path refuses a *new* collision and names the
sibling — but it never refuses a save that merely *keeps* a collision already in
the config, because then the only way to fix one is through a save, which is the
involuntary save prohibition this module exists to avoid.

Disabled is not deleted
-----------------------
:func:`connection_enabled` gates the catalog and dispatch. It is deliberately not
a deletion and not a validation: a switched-off connection is still a stored
record, still editable, still testable, and a binding that names it must be
*surfaced* as unavailable rather than silently resolved to something else. See
``llm_task_routing.resolve_binding``.
"""

from __future__ import annotations

import re
from typing import Any, Iterable

#: The operator's switch. Absent ⇒ enabled, so every config written before this
#: field existed keeps working with no migration and no edit.
ENABLED_KEY = "enabled"

#: Which upstream model ids this connection may serve. Absent or empty ⇒ no
#: restriction. Named ``model_ids`` because it is a list of *upstream* ids, not
#: of catalog rows: a prefix is a label and never appears in this list.
ALLOWLIST_KEY = "model_ids"

#: The display/catalog prefix. Absent ⇒ no prefix.
PREFIX_KEY = "prefix_id"

#: Upstream model ids the operator has withdrawn from every picker, **without**
#: switching the connection off (#1833). ``enabled`` is a connection-wide switch;
#: this is per model, and the two answer different questions — "is this provider
#: off" and "I do not want to be offered *that* one". Absent ⇒ nothing hidden,
#: so every connection written before this field existed keeps its full catalog.
#: Declared rather than inferred: a model is hidden because an operator said so,
#: never because a name looked deprecated.
HIDDEN_MODELS_KEY = "hidden_model_ids"

#: Per-model capability declarations (#1833): ``{upstream model id: {axis: bool}}``.
#: An axis the operator did not write is **unknown**, and an axis the operator
#: wrote as ``false`` is a real "no". Nothing here is ever derived from the
#: provider's brand or from a substring of the model id: a capability this
#: product has not been told about is unknown, and the OWUI ``?? true`` bug the
#: ticket names is exactly the shape this field exists to refuse.
MODEL_CAPABILITIES_KEY = "model_capabilities"

#: The three axes #1833 names. Any other axis is dropped on read, so a typo in a
#: hand-written config cannot become a badge the product believes.
MODEL_CAPABILITY_AXES = ("vision", "tools", "citations")

#: The only "why is this not offered" reason today. Kept as a named constant
#: because it travels on the wire, into ``llm_task_routing``'s binding codes and
#: into the SPA's copy; a bare literal in four places is a string that will drift.
UNAVAILABLE_DISABLED = "disabled"

#: Separator for :func:`connection_identity`. Not ``/`` — an upstream model id
#: routinely contains one, and an identity that cannot be split back apart is not
#: a qualified identity.
IDENTITY_SEPARATOR = "::"

#: Long enough for ``staging-eu`` / ``openai-prod``, short enough that a pasted
#: paragraph is obviously wrong.
MAX_PREFIX_LEN = 64

_PLACEHOLDER_PREFIX = "${"
_FALSEY = frozenset({"", "0", "false", "no", "off", "none"})
_TRUTHY = frozenset({"1", "true", "yes", "on"})

#: Model ids are provider-owned strings. The prefix is *ours*, so it is held to a
#: tighter rule: no whitespace-adjacent control characters, no placeholder
#: syntax, nothing that would make ``<prefix>/<model>`` ambiguous.
_PREFIX_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._:@+-]*$")


class ConnectionPolicyError(Exception):
    """A save that contradicts itself or its siblings. Never a verification gate.

    ``code`` is the machine-readable half; the message is the operator's
    sentence. The distinction matters because a *refusal* and a *failed probe*
    are different facts: one says "this record is not coherent", the other says
    "the host did not answer", and only the first may stop a save.
    """

    def __init__(self, message: str, *, code: str = "bad_connection") -> None:
        super().__init__(message)
        self.code = code


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def truthy_flag(value: Any, *, default: bool = False) -> bool:
    """Read a boolean-ish stored or posted flag.

    Strings are read the way the rest of the config layer reads them (``"false"``
    is false), because a value that reached a YAML or JSON file by way of a form
    is a string more often than a bool, and ``bool("false")`` being ``True`` is
    how a connection gets switched off by an operator who never meant to.
    """
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    text = str(value).strip().lower()
    if text in _FALSEY:
        return False
    if text in _TRUTHY:
        return True
    return default


def connection_enabled(profile: dict[str, Any] | None) -> bool:
    """Whether the operator has this connection switched on.

    Absent means on. That default is the whole backward-compatibility story for
    a field added to records that already exist: a config with no ``enabled`` key
    anywhere is a config where nothing was ever turned off.
    """
    if not isinstance(profile, dict):
        return True
    if ENABLED_KEY not in profile:
        return True
    return truthy_flag(profile.get(ENABLED_KEY), default=True)


def unavailable_reason(profile: dict[str, Any] | None) -> str:
    """The machine-readable "not available for new work" code, or ``""``.

    Not a sentence. The client builds the sentence, so the copy can be
    translated and worded per surface without the server shipping English into a
    wire field.
    """
    return "" if connection_enabled(profile) else UNAVAILABLE_DISABLED


def normalize_prefix(raw: Any) -> str:
    """A display prefix as ``""`` or ``"<label>/"``.

    The trailing slash is part of the normalised form so that
    :func:`qualified_model_id` is a plain concatenation and cannot produce
    ``acmegpt-4o``. Blank in ⇒ blank out: clearing the prefix is a legitimate
    edit, and it is distinguishable from omitting the key (which means "keep
    what is stored") only because this function is never called for an omission.
    """
    if raw is None:
        return ""
    if isinstance(raw, bool) or not isinstance(raw, str):
        raise ConnectionPolicyError(
            "Model id prefix must be text.",
            code="bad_prefix",
        )
    label = raw.strip().strip("/").strip()
    if not label:
        return ""
    if len(label) > MAX_PREFIX_LEN:
        raise ConnectionPolicyError(
            f"Model id prefix must be {MAX_PREFIX_LEN} characters or fewer.",
            code="bad_prefix",
        )
    if label.startswith(_PLACEHOLDER_PREFIX) or not _PREFIX_RE.match(label):
        raise ConnectionPolicyError(
            "Model id prefix is a literal label — letters, digits, spaces, "
            "'.', '_', ':', '@', '+' or '-'. It cannot be an environment "
            "variable and cannot start with a character that would merge it "
            "into the model id.",
            code="bad_prefix",
        )
    return f"{label}/"


def display_prefix(profile: dict[str, Any] | None) -> str:
    """This connection's normalised prefix, or ``""``.

    Reads leniently — a stored value is normalised or ignored rather than
    refused — because a read has no operator standing in front of it to explain
    the error, and a config that predates the field has none at all. Writes go
    through :func:`normalize_prefix`, which *does* refuse.
    """
    if not isinstance(profile, dict):
        return ""
    try:
        return normalize_prefix(profile.get(PREFIX_KEY))
    except ConnectionPolicyError:
        return ""


def qualified_model_id(prefix: str, model_id: str) -> str:
    """``<prefix><model>``. The catalog row id, and only ever that."""
    return f"{prefix or ''}{_text(model_id)}"


def upstream_model(profile: dict[str, Any] | None) -> str:
    """The upstream model id this connection serves, or ``""``.

    An env template (``${DEFAULT_MODEL}``) is not an id: it resolves per
    process and cannot be labelled, allowlisted or prefixed, so it is not one.
    This mirrors what ``collect_catalog`` has always done with such a model, and
    it is why a template never publishes a second catalog row.
    """
    if not isinstance(profile, dict):
        return ""
    model = _text(profile.get("model"))
    if model.startswith(_PLACEHOLDER_PREFIX):
        return ""
    return model


def normalize_allowlist(raw: Any) -> tuple[str, ...]:
    """Upstream model ids, de-duplicated, in the order given.

    Accepts a list or a newline/comma separated string. The string form is not
    slack — it is what a textarea produces, and a form that silently stored
    ``'["a", "b"]'`` as one model id would be a far worse answer than accepting
    both spellings at one boundary.
    """
    if raw is None:
        return ()
    if isinstance(raw, str):
        parts: Iterable[Any] = raw.replace(",", "\n").split("\n")
    elif isinstance(raw, (list, tuple)):
        parts = list(raw)
    else:
        raise ConnectionPolicyError(
            "Model id allowlist must be a list of upstream model ids.",
            code="bad_allowlist",
        )
    out: list[str] = []
    seen: set[str] = set()
    for part in parts:
        if isinstance(part, bool) or not isinstance(part, (str, int, float)):
            raise ConnectionPolicyError(
                "Model id allowlist must be a list of upstream model ids.",
                code="bad_allowlist",
            )
        model = str(part).strip()
        if not model or model in seen:
            continue
        seen.add(model)
        out.append(model)
    return tuple(out)


def allowlist(profile: dict[str, Any] | None) -> tuple[str, ...]:
    """The allowlist as stored, or ``()`` when unrestricted."""
    if not isinstance(profile, dict):
        return ()
    try:
        return normalize_allowlist(profile.get(ALLOWLIST_KEY))
    except ConnectionPolicyError:
        return ()


def served_models(profile: dict[str, Any] | None) -> tuple[str, ...]:
    """The upstream ids this connection publishes catalog rows for.

    With an allowlist, the allowlist — that is what an allowlist is *for*. Without
    one, the single model the record names, which is what a profile did before
    allowlists existed. A disabled connection publishes nothing: it is not in the
    catalog, and re-asserting its ids here would manufacture a collision against
    a sibling that *is* switched on.
    """
    if not isinstance(profile, dict) or not connection_enabled(profile):
        return ()
    listed = allowlist(profile)
    if listed:
        return listed
    model = upstream_model(profile)
    return (model,) if model else ()


def allows_model(profile: dict[str, Any] | None, value: Any) -> bool:
    """Whether this connection may serve ``value``.

    Accepts the bare upstream id *or* the prefixed catalog id, because both name
    the same row and a caller holding a catalog id should not have to know which
    spelling it came from. A disabled connection allows nothing: "may serve" is a
    dispatch question and dispatch does not go there.
    """
    if not isinstance(profile, dict):
        return False
    model = _text(value)
    if not model:
        return False
    prefix = display_prefix(profile)
    if prefix and model.startswith(prefix):
        model = model[len(prefix) :]
    listed = allowlist(profile)
    if listed:
        return model in listed
    return bool(model) and model == upstream_model(profile)


def normalize_hidden_model_ids(raw: Any) -> tuple[str, ...]:
    """Upstream model ids withdrawn from every picker, de-duplicated, in order.

    Accepts the same list-or-string spellings as :func:`normalize_allowlist` and
    for the same reason (a textarea produces a string). Raises rather than
    coercing on a wrong shape, exactly like the allowlist: a save that means
    something different from what was asked is not a save.
    """
    if raw is None:
        return ()
    if isinstance(raw, str):
        parts: Iterable[Any] = raw.replace(",", "\n").split("\n")
    elif isinstance(raw, (list, tuple)):
        parts = list(raw)
    else:
        raise ConnectionPolicyError(
            "Hidden model ids must be a list of upstream model ids.",
            code="bad_hidden_models",
        )
    out: list[str] = []
    seen: set[str] = set()
    for part in parts:
        if isinstance(part, bool) or not isinstance(part, (str, int, float)):
            raise ConnectionPolicyError(
                "Hidden model ids must be a list of upstream model ids.",
                code="bad_hidden_models",
            )
        model = str(part).strip()
        if not model or model in seen:
            continue
        seen.add(model)
        out.append(model)
    return tuple(out)


def hidden_models(profile: dict[str, Any] | None) -> tuple[str, ...]:
    """The ids this connection has withdrawn, or ``()``.

    Tolerant read, like :func:`allowlist`: a hand-edited record with a broken
    value must not make the connection's *other* rows vanish, so a bad value
    degrades to "nothing is hidden" — the pre-#1833 behavior — rather than
    silently hiding or exposing anything.
    """
    if not isinstance(profile, dict):
        return ()
    try:
        return normalize_hidden_model_ids(profile.get(HIDDEN_MODELS_KEY))
    except ConnectionPolicyError:
        return ()


def is_hidden_model(profile: dict[str, Any] | None, value: Any) -> bool:
    """Whether this connection's operator withdrew ``value`` from the pickers.

    Accepts the bare upstream id or the prefixed catalog id, for the same reason
    :func:`allows_model` does.
    """
    if not isinstance(profile, dict):
        return False
    hidden = hidden_models(profile)
    if not hidden:
        return False
    model = _text(value)
    if not model:
        return False
    prefix = display_prefix(profile)
    if prefix and model.startswith(prefix):
        model = model[len(prefix) :]
    return model in hidden


def normalize_model_capabilities(raw: Any) -> dict[str, dict[str, bool]]:
    """``{upstream model id: {axis: bool}}``, restricted to the three axes.

    Only axes in :data:`MODEL_CAPABILITY_AXES` with a real boolean survive, so a
    hand-written ``"true"`` string or a fourth axis cannot become a claim the
    product displays. A model id whose entry normalizes to nothing is dropped
    rather than stored as an empty object, because "declared nothing" and
    "declared an empty set" are the same unknown and one spelling is enough.
    """
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ConnectionPolicyError(
            "Model capabilities must be an object of {model id: {axis: true|false}}.",
            code="bad_model_capabilities",
        )
    out: dict[str, dict[str, bool]] = {}
    for model_id, axes in raw.items():
        if isinstance(model_id, bool) or not isinstance(model_id, (str, int, float)):
            raise ConnectionPolicyError(
                "Model capabilities must be an object of {model id: {axis: true|false}}.",
                code="bad_model_capabilities",
            )
        key = str(model_id).strip()
        if not key or not isinstance(axes, dict):
            continue
        kept: dict[str, bool] = {}
        for axis in MODEL_CAPABILITY_AXES:
            if axis not in axes:
                continue
            value = axes[axis]
            if isinstance(value, bool):
                kept[axis] = value
        if kept:
            out[key] = kept
    return out


def model_capabilities(
    profile: dict[str, Any] | None, model_id: Any
) -> dict[str, bool] | None:
    """What the operator declared about one upstream model, or ``None``.

    ``None`` is the load-bearing answer and it means **unknown**: nobody wrote
    down what this model can do. Callers must not read it as "no", and must not
    substitute a brand- or name-based guess — an absent declaration is the honest
    unknown the REQ asks to be surfaced, not a default.
    """
    if not isinstance(profile, dict):
        return None
    try:
        table = normalize_model_capabilities(profile.get(MODEL_CAPABILITIES_KEY))
    except ConnectionPolicyError:
        return None
    if not table:
        return None
    model = _text(model_id)
    if not model:
        return None
    prefix = display_prefix(profile)
    if prefix and model.startswith(prefix):
        model = model[len(prefix) :]
    declared = table.get(model)
    return dict(declared) if declared else None


def declared_capability_axes(profile: dict[str, Any] | None) -> set[str]:
    """Every axis any model of this connection has a declaration for.

    Settings uses it to say which axes this connection knows about at all, so an
    operator who has declared nothing is not left wondering whether the product
    lost their declaration.
    """
    if not isinstance(profile, dict):
        return set()
    try:
        table = normalize_model_capabilities(profile.get(MODEL_CAPABILITIES_KEY))
    except ConnectionPolicyError:
        return set()
    axes: set[str] = set()
    for declared in table.values():
        axes.update(declared)
    return axes


def claimed_catalog_ids(name: str, profile: dict[str, Any] | None) -> tuple[str, ...]:
    """Every catalog id this connection claims, its own name included.

    Its own name is a claim even though two connections cannot share one (they
    are dict keys), because a connection can be *named* ``gpt-4o`` while a
    sibling publishes ``gpt-4o`` as a model row — and that is a real collision
    the catalog would silently resolve by dict order.
    """
    if not isinstance(profile, dict):
        return ()
    ids: list[str] = []
    seen: set[str] = set()

    def _claim(value: str) -> None:
        if value and value not in seen:
            seen.add(value)
            ids.append(value)

    _claim(_text(name))
    if not connection_enabled(profile):
        # A switched-off connection is out of the catalog entirely, so it claims
        # nothing a sibling could collide with. This is also how an operator
        # resolves a legacy collision: switch one of the two off.
        return tuple(ids)
    prefix = display_prefix(profile)
    for model in served_models(profile):
        _claim(qualified_model_id(prefix, model))
    return tuple(ids)


def connection_identity(connection_id: Any, model: Any = "") -> str:
    """The stable, connection-qualified identity of one row.

    Stable across a prefix rename (the prefix is a label, so renaming it changes
    the row's display id and nothing else) and unique across connections serving
    one upstream model. It is *not* an upstream id and is never sent to a
    provider — :func:`llm_task_routing.CatalogEntry.model` carries that.
    """
    cid = _text(connection_id)
    mid = _text(model)
    return f"{cid}{IDENTITY_SEPARATOR}{mid}" if mid else cid


def apply_connection_fields(
    cleaned: dict[str, Any],
    stored: dict[str, Any] | None,
    spec: dict[str, Any],
) -> dict[str, Any]:
    """Resolve the connection fields for a write.

    The merge rule is :func:`llm_profile_credentials.merge_credential`'s, and for
    the same reason: **the profile dict is replaced wholesale, so an absent key
    means "the operator did not touch this" and must keep what is stored.** A form
    whose Advanced disclosure was closed must not switch a connection off, empty
    its allowlist or strip its prefix by omission — that would make the fields
    unusable from the one surface that edits them.

    Absent key and nothing stored ⇒ contribute nothing, so an unrelated edit does
    not stamp ``enabled: true`` onto every record it touches. Same rule, same
    reason as the credential's no-op branch.
    """
    out = dict(cleaned) if isinstance(cleaned, dict) else {}
    stored = stored if isinstance(stored, dict) else {}

    if ENABLED_KEY in spec:
        out[ENABLED_KEY] = connection_enabled({ENABLED_KEY: spec.get(ENABLED_KEY)})
    elif ENABLED_KEY in stored:
        out[ENABLED_KEY] = connection_enabled(stored)
    else:
        out.pop(ENABLED_KEY, None)

    if ALLOWLIST_KEY in spec:
        listed = normalize_allowlist(spec.get(ALLOWLIST_KEY))
        if listed:
            out[ALLOWLIST_KEY] = list(listed)
        else:
            # An empty allowlist is "no restriction", which is what an absent one
            # means. Storing `[]` would make every surface special-case it.
            out.pop(ALLOWLIST_KEY, None)
    elif ALLOWLIST_KEY in stored:
        listed = allowlist(stored)
        if listed:
            out[ALLOWLIST_KEY] = list(listed)
        else:
            out.pop(ALLOWLIST_KEY, None)
    else:
        out.pop(ALLOWLIST_KEY, None)

    if PREFIX_KEY in spec:
        prefix = normalize_prefix(spec.get(PREFIX_KEY))
        if prefix:
            out[PREFIX_KEY] = prefix
        else:
            out.pop(PREFIX_KEY, None)
    elif PREFIX_KEY in stored:
        prefix = display_prefix(stored)
        if prefix:
            out[PREFIX_KEY] = prefix
        else:
            out.pop(PREFIX_KEY, None)
    else:
        out.pop(PREFIX_KEY, None)

    # #1833 — the same non-destructive rule for the two new connection fields.
    # An absent key means "the operator did not touch it", and an empty value
    # means the real thing it means everywhere else on this record: nothing
    # hidden, nothing declared. Storing `[]` / `{}` would make every reader
    # special-case an empty collection, so those are dropped, as the allowlist's
    # is.
    if HIDDEN_MODELS_KEY in spec:
        hidden = normalize_hidden_model_ids(spec.get(HIDDEN_MODELS_KEY))
        if hidden:
            out[HIDDEN_MODELS_KEY] = list(hidden)
        else:
            out.pop(HIDDEN_MODELS_KEY, None)
    elif HIDDEN_MODELS_KEY in stored:
        hidden = hidden_models(stored)
        if hidden:
            out[HIDDEN_MODELS_KEY] = list(hidden)
        else:
            out.pop(HIDDEN_MODELS_KEY, None)
    else:
        out.pop(HIDDEN_MODELS_KEY, None)

    if MODEL_CAPABILITIES_KEY in spec:
        declared = normalize_model_capabilities(spec.get(MODEL_CAPABILITIES_KEY))
        if declared:
            out[MODEL_CAPABILITIES_KEY] = declared
        else:
            out.pop(MODEL_CAPABILITIES_KEY, None)
    elif MODEL_CAPABILITIES_KEY in stored:
        declared = normalize_model_capabilities(stored.get(MODEL_CAPABILITIES_KEY))
        if declared:
            out[MODEL_CAPABILITIES_KEY] = declared
        else:
            out.pop(MODEL_CAPABILITIES_KEY, None)
    else:
        out.pop(MODEL_CAPABILITIES_KEY, None)
    return out


def merge_section_fields(
    stored_section: dict[str, Any] | None,
    upsert: Any,
) -> Any:
    """:func:`apply_connection_fields` across a whole ``llm`` section upsert.

    ``PATCH /v1/config/sections/llm/`` replaces each profile dict wholesale, so
    the connection fields need the same non-destructive merge the named endpoint
    applies — and they need it here for the same reason the credential does: a
    write path that cannot be reached from the settings pane is not a write path
    that is safe. The form now uses the named endpoint, but "nobody in our own UI
    calls this" is not a reason to let it lose data for anyone else.

    Raises :class:`ConnectionPolicyError`; the caller owns the HTTP shape.
    """
    if not isinstance(upsert, dict):
        return upsert
    stored_section = stored_section if isinstance(stored_section, dict) else {}
    merged: dict[str, Any] = {}
    for name, value in upsert.items():
        if not isinstance(value, dict):
            merged[name] = value
            continue
        spec = dict(value)
        merged[name] = apply_connection_fields(spec, stored_section.get(name), spec)
    return merged


def validate_allowlist_covers_model(profile: dict[str, Any] | None) -> None:
    """Refuse a record whose own model its own allowlist forbids.

    ``model: gpt-4o`` with ``model_ids: [claude-3]`` is a record that says two
    contradictory things about which model the connection is for, and the
    allowlist is the narrower claim — so the model would be published as an id and
    then refused at dispatch. Silently keeping either half is how an operator ends
    up with a profile that looks configured and answers on a host they did not
    choose.
    """
    if not isinstance(profile, dict):
        return
    listed = allowlist(profile)
    if not listed:
        return
    model = upstream_model(profile)
    if model and model not in listed:
        raise ConnectionPolicyError(
            f"Model {model!r} is not in this connection's model id allowlist "
            f"({', '.join(listed)}). Add it, or change the model.",
            code="model_not_allowed",
        )


def find_conflicts(
    profile_id: str,
    candidate: dict[str, Any],
    siblings: Iterable[tuple[str, dict[str, Any]]],
) -> list[dict[str, Any]]:
    """Catalog ids ``candidate`` would claim that a sibling already claims.

    ``siblings`` is ``(name, profile)`` pairs *excluding* the profile being
    written — the caller has the stored record in hand and must compare the
    candidate, not the old one.

    A disabled candidate claims nothing, and so does a disabled sibling: that is
    deliberate, and it is what makes "switch one of the two colliding connections
    off" a valid fix rather than something the guard itself forbids.
    """
    mine = set(claimed_catalog_ids(profile_id, candidate))
    if not mine:
        return []
    rows: list[dict[str, Any]] = []
    for name, profile in siblings:
        if not isinstance(profile, dict) or str(name) == str(profile_id):
            continue
        theirs = set(claimed_catalog_ids(str(name), profile))
        if not theirs:
            continue
        overlap = sorted(mine & theirs)
        if overlap:
            rows.append({"profile": str(name), "catalog_ids": overlap})
    return rows
