"""#1901 — the floating agent badge's field preference, server half.

What the browser-less half of this change cannot do, and does not try to.

The client owns the taxonomy (``BADGE_OPTIONAL_FIELDS`` in
``webui/frontend/src/lib/badgeFields.ts``) and the CSS that reads it.
The server owns the stored value. Between them sits one contract that has to
hold in BOTH places at once, and neither language can check it alone:

  * the field ids are the same three rows in the same order, so a value the
    server stores is a value the client can act on and the reverse;
  * the floor — the seat's face, its name, the selected member's name — is
    unreachable from a stored value, on this side as well as the client's;
  * a corrupt or partial stored value costs one tier, not the whole map.

The first is a genuine cross-language assertion and this is the only side of the
pair that can read both files, so it is here rather than in vitest. It reads the
TypeScript declaration as TEXT, which is normally the thing this repository
forbids — and the rule is right in general, because a substring assertion
passes on a comment. It is safe here for one reason: the read is a parse of a
declared `as const` tuple whose every member must appear inside that one
bracket pair, so neither a comment nor a neighbouring identifier can satisfy it.
``test_the_client_array_is_read_from_its_declaration_not_a_comment`` is the
assertion that keeps that honest — it moves the whole declaration into a comment
and requires the reader to answer "absent".
"""

from __future__ import annotations

import json
import re
from pathlib import Path

from swarm.core.user_preferences import (
    BADGE_HIDDEN_FIELDS,
    BADGE_VIEWPORT_TIERS,
    FLOATING_BADGE_FIELDS_KEY,
    PREF_REGISTRY,
    coerce_values,
    empty_values,
    extras_bag,
    is_secret_key,
    merge_values,
    normalize_floating_badge_fields,
    public_payload,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
CLIENT_MODULE = (
    REPO_ROOT
    / "webui"
    / "frontend"
    / "src"
    / "lib"
    / "badgeFields.ts"
)

# The badge's floor, on this side too. Not a preference value; the list exists so
# the test below can hand the normalizer every spelling of every one of them and
# require that none survives.
BADGE_FLOOR = ("face", "name", "member")


def _strip_comments(source: str) -> str:
    return re.sub(r"/\*[\s\S]*?\*/", " ", source)


def _client_optional_fields() -> list[str]:
    """``BADGE_OPTIONAL_FIELDS`` as the client declares it.

    Read from inside the declaration's own bracket pair, with block comments
    removed first, so a docstring that lists the same three words cannot satisfy
    it. Removing the comments is not a nicety: the client's own docstring explains
    the field list, so a reader that does not strip them finds the names in the
    prose and reports a declaration that is not there — which is precisely what
    ``test_the_client_array_is_read_from_its_declaration_not_a_comment`` proves.
    A miss returns ``[]``, which is never equal to the server's tuple.
    """
    source = _strip_comments(CLIENT_MODULE.read_text(encoding="utf-8"))
    match = re.search(
        r"export const BADGE_OPTIONAL_FIELDS\s*=\s*\[(?P<body>[^\]]*)\]",
        source,
    )
    if match is None:
        return []
    return re.findall(r"'([^']+)'", match.group("body"))


# --------------------------------------------------------------- the mirror


def test_the_client_and_the_server_name_the_same_fields_in_the_same_order() -> None:
    # Drift here is silent and one-sided: the server stores a field the client's
    # `~=` never matches, so the toggle appears to do nothing and the stored value
    # looks correct in the API. A comment cannot be blamed for that, and a
    # comment cannot be the assertion.
    assert _client_optional_fields() == list(BADGE_HIDDEN_FIELDS)
    assert len(BADGE_HIDDEN_FIELDS) >= 1


def test_the_client_and_the_server_agree_on_the_tiers() -> None:
    # The client's tiers come from `VIEWPORT_TIERS` in `lib/responsivePrefs.ts`,
    # which the client-side test asserts equals `['mobile','tablet','desktop']`.
    # This is the server's half of the same list; a fourth tier added to one side
    # would mean a stored value the other side reads as "no opinion".
    responsive = _strip_comments(
        (REPO_ROOT / "webui" / "frontend" / "src" / "lib" / "responsivePrefs.ts").read_text(
            encoding="utf-8"
        )
    )
    declared = re.search(
        r"VIEWPORT_TIERS:\s*readonly ViewportTier\[\]\s*=\s*\[([^\]]*)\]", responsive
    )
    assert declared is not None, "responsivePrefs.ts must declare VIEWPORT_TIERS"
    tiers = [t.strip().strip("'\"") for t in declared.group(1).split(",") if t.strip()]
    assert tiers == list(BADGE_VIEWPORT_TIERS)


def test_the_client_array_is_read_from_its_declaration_not_a_comment() -> None:
    """The reader above must fail when the declaration is gone.

    A cross-language text read is the sanctioned exception to the
    never-assert-on-source-text rule, and this is the guard that keeps it an
    exception: comment the declaration out and the reader must report absence,
    not find the same three words in the prose that explains them.
    """
    raw = CLIENT_MODULE.read_text(encoding="utf-8")
    source = _strip_comments(raw)
    # A true DELETION, not a comment-out: `_strip_comments` removes block
    # comments, and a `//` line comment it does not know about would leave the
    # very text the reader looks for sitting in the file — which is the trap this
    # test exists to close, so it must not be walked into by the test itself.
    deleted = re.sub(
        r"export const BADGE_OPTIONAL_FIELDS\s*=\s*\[[^\]]*\]",
        "",
        source,
        count=1,
    )
    assert deleted != source, "the declaration under test was not found to delete"

    match = re.search(
        r"export const BADGE_OPTIONAL_FIELDS\s*=\s*\[(?P<body>[^\]]*)\]", deleted
    )
    assert match is None, "a removed declaration must read as absent"
    # And the words survive elsewhere in the file — the docstring, and the
    # `FIELD_LABELS` the settings control renders from — so the assertion above
    # failed for the right reason: the names are there, the DECLARATION is not.
    assert "'profileTitle'" in raw


# ------------------------------------------------------------ the floor again


def test_no_stored_value_can_name_a_floor_field() -> None:
    # The client drops these because they are not in its optional-field set. This
    # is the same guarantee from the other side, and it is the one that matters
    # for a row written by a client that disagreed: the server is where a
    # hand-edited value gets cleaned up before it is ever stored again.
    for spelling in BADGE_FLOOR:
        assert normalize_floating_badge_fields({"desktop": [spelling]})["desktop"] == []
    # Mis-cased and padded spellings are dropped with them, and a genuinely
    # optional field in the same list is kept — so the guarantee is "the floor is
    # unreachable", not "this list is emptied".
    mixed = [*BADGE_FLOOR, "FACE", " roleAddress ", "workspace"]
    assert normalize_floating_badge_fields({"desktop": mixed})["desktop"] == ["workspace"]


def test_the_registry_key_is_a_real_key_that_is_not_secret_shaped() -> None:
    # `is_secret_key` rejects keys whose NAME looks like a credential, so a key
    # added with "token" in it would be silently dropped on write and the
    # preference would appear to work and not persist. Cheap to check, invisible
    # until somebody renames it.
    assert FLOATING_BADGE_FIELDS_KEY in PREF_REGISTRY
    assert not is_secret_key(FLOATING_BADGE_FIELDS_KEY)
    assert PREF_REGISTRY[FLOATING_BADGE_FIELDS_KEY]["type"] == "badge_hidden_fields"


#: Where ``FLOATING_BADGE_FIELDS_KEY`` sits in the published order, as of
#: ``f4e442a45``. This is stable under every legal change: the registry contract
#: is APPEND-ONLY, so later preferences arrive after this key and never move
#: it. Pinning it is therefore not a rotted position -- it is the assertion
#: that nobody reordered published entries to make room, which is the one thing
#: the previous version of this gate claimed to check but did not.
BADGE_KEY_PUBLISHED_INDEX = 18


def test_every_registry_entry_is_complete_so_an_append_cannot_rot_the_order() -> None:
    # #1901's earlier version of this gate asserted
    # ``keys.index(FLOATING_BADGE_FIELDS_KEY) >= len(keys) - 1`` — "this key is
    # last" — in a comment that said doing so was the rotted shape. It was: the
    # registry's own docstring (``user_preferences.PREF_REGISTRY``) says the list
    # is APPEND-ONLY, "a new key goes at the end", and then spells out the
    # corollary: never assert "I am the last key", because it rots the moment
    # the next preference lands. #1833's ``model_favourites`` is that next
    # preference, appended exactly as the contract requires, and it turned this
    # gate red on correct code. Measured: on untouched main ``f4e442a45`` this
    # file was 13 passed; with #1833's append (PR #2154, ``23577cc188``) the
    # 30-file affected set was 1 failed, 595 passed.
    #
    # What the old assertion never tested is what it was named for. Inserting a
    # key in the MIDDLE -- reordering published entries to make room, the thing
    # the contract actually forbids -- leaves this key last, so the old gate
    # stayed green through the exact defect it claimed to prevent. The
    # append-only property is guarded where the registry says it is, by the
    # ordered key lists in ``test_public_payload_marks_empty_and_lists_registry``
    # and ``test_get_empty_when_no_row``, which pin the order key-for-key and
    # both go red on a mid-list insert. Duplicating that pin here is the rot the
    # corollary warns about, so this gate stops pinning order at all.
    #
    # What it asserts instead is the property that makes appending SAFE, and
    # which no append can invalidate: every entry stays structurally complete,
    # and the key set stays duplicate-free.
    keys = list(PREF_REGISTRY)
    assert len(set(keys)) == len(keys), "a duplicate key would make the order meaningless"
    incomplete = {
        key: entry
        for key, entry in PREF_REGISTRY.items()
        if not str(entry.get("type", "")).strip()
        or not str(entry.get("description", "")).strip()
    }
    assert not incomplete, (
        "every registry entry declares a type and a description; an entry that "
        f"does not is silently unusable: {sorted(incomplete)}"
    )
    # The badge key stays registered, and at the position the published order
    # already gave it: it is not moved to make room for a later arrival.
    assert FLOATING_BADGE_FIELDS_KEY in PREF_REGISTRY
    assert keys.index(FLOATING_BADGE_FIELDS_KEY) == BADGE_KEY_PUBLISHED_INDEX


# ------------------------------------------------------- normalisation, corner


def test_a_corrupt_tier_costs_one_tier_and_not_the_map() -> None:
    # A tier whose value is not a list is that tier's default, not a load
    # failure and not another tier's value: the operator loses one phone setting
    # and keeps the desktop one.
    out = normalize_floating_badge_fields(
        {"mobile": ["workspace"], "tablet": "everything", "desktop": None}
    )
    assert out == {"mobile": ["workspace"], "tablet": [], "desktop": []}


def test_a_non_mapping_reads_as_an_untouched_install() -> None:
    for raw in (None, "workspace", 7, ["workspace"]):
        assert normalize_floating_badge_fields(raw) == {
            "mobile": [],
            "tablet": [],
            "desktop": [],
        }


def test_the_canonical_order_is_a_function_of_the_set_not_of_the_writes() -> None:
    # Two clients that hid the same two fields in a different order must store
    # the same JSON, or a PATCH is a diff where it could have been a value and a
    # reviewer comparing two rows cannot tell whether anything changed.
    a = normalize_floating_badge_fields(
        {"desktop": ["workspace", "profileTitle", "workspace"]}
    )
    b = normalize_floating_badge_fields(
        {"desktop": ["profileTitle", "workspace", "profileTitle"]}
    )
    assert a == b
    assert json.dumps(a) == json.dumps(b)
    # And it is the declared order, not the arrival order.
    assert a["desktop"] == [f for f in BADGE_HIDDEN_FIELDS if f in a["desktop"]]


# ------------------------------------------------------------- round tripping


def test_a_patched_map_survives_the_round_trip_through_the_public_payload() -> None:
    written = {
        "mobile": ["workspace"],
        "tablet": [],
        "desktop": ["profileTitle", "roleAddress", "workspace"],
    }
    merged = merge_values(empty_values(), {FLOATING_BADGE_FIELDS_KEY: written})
    payload = public_payload(
        principal="user:alice", guest=False, empty=False, values=merged
    )
    assert payload[FLOATING_BADGE_FIELDS_KEY] == written
    # Canonicalised on the way out, so a hand-edited row cannot reach the client
    # in a shape the client's own normaliser would have to undo.
    payload_dirty = public_payload(
        principal="user:alice",
        guest=False,
        empty=False,
        values={FLOATING_BADGE_FIELDS_KEY: {"desktop": ["workspace", "nope"]}},
    )
    assert payload_dirty[FLOATING_BADGE_FIELDS_KEY]["desktop"] == ["workspace"]


def test_a_fresh_install_reads_as_every_field_shown_on_every_tier() -> None:
    # The defaults-preserve-current-behaviour requirement, from the server's
    # side: an install that has never opened the pane must read back as the badge
    # it has always painted.
    payload = public_payload(
        principal="user:alice", guest=False, empty=True, values=empty_values()
    )
    assert payload[FLOATING_BADGE_FIELDS_KEY] == {
        "mobile": [],
        "tablet": [],
        "desktop": [],
    }
    assert payload["empty"] is True


def test_the_canonical_key_is_top_level_and_not_in_the_extras_bag() -> None:
    # `extras_bag` is what reaches the client under `values`, and a registered key
    # appearing in both places is two sources for one value — the #1834 shape,
    # one layer down. The client reads the top-level key and falls back to the
    # bag for rows written before the registry entry, so exactly one of the two
    # may carry it on any given read.
    merged = merge_values(
        empty_values(), {FLOATING_BADGE_FIELDS_KEY: {"desktop": ["workspace"]}}
    )
    coerced = coerce_values(merged)
    assert FLOATING_BADGE_FIELDS_KEY in coerced
    assert FLOATING_BADGE_FIELDS_KEY not in extras_bag(coerced)


def test_a_missing_key_is_answered_rather_than_omitted() -> None:
    # A row written before this key existed must still produce a payload the
    # client can adopt: absent, the client cannot tell "the server has no
    # opinion" from "the server says nothing is hidden", and that distinction is
    # the whole reason the field is spread in only when present.
    payload = public_payload(
        principal="user:alice", guest=False, empty=False, values={"theme": "dark"}
    )
    assert payload[FLOATING_BADGE_FIELDS_KEY] == {
        "mobile": [],
        "tablet": [],
        "desktop": [],
    }
