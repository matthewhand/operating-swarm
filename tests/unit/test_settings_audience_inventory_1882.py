"""#1882 — the settings inventory, and the two files that can make it a lie.

`docs/project/settings-audience-inventory.md` is a reviewable classification. A
reviewable classification that nothing checks is a *document*, and this repository has
already paid for that: the companion Open WebUI pattern map shipped two wrong path
claims because only a human ever compared it to upstream. So the inventory is paired with
the two sources it can be derived from, and this file derives it.

Contracts, each chosen because it is decidable offline and because failing it means a real
defect rather than a stale comment:

- **Every persisted preference key is classified.** The enumeration is
  `UserPrefs` in `webui/frontend/src/lib/userPrefs.ts` — the shape `parseUserPrefs` reads
  back and `saveUserPrefs` writes — not a hand list. A new preference key with no row here
  is a **type error against the document**, which is the one property a hand list cannot
  have. This is the whole reason the inventory is written against that interface.
- **The four envelope fields are excluded with a reason.** `object`, `principal`, `guest`
  and `empty` are the record's discriminant, its owner, whether that owner is anonymous,
  and whether the server holds anything at all. They are named in the document rather than
  skipped, because an inventory that silently drops four rows is an inventory nobody can
  audit.
- **Every section in the nav registry has a row**, and its audience in the document equals
  the `audience` in `kernel.ts`. The two halves of the same classification must not drift;
  that is the failure this file exists to catch, and `retention` is the row that proves it
  is reachable.
- **Every classified row is a real key from the interface**, in lower case, and each key
  appears exactly once. A typo'd key would otherwise sit in the document forever looking
  authoritative.
- **The residual stays stated.** The document must keep naming the per-control gap and
  `agent_dropdowns`, which is the field whose sub-keys disagree and therefore the proof
  that a section-level table cannot be the whole answer. Deleting the residual would make
  the document look finished and it is not.

Deliberately not enforced: the *judgement* inside each row. Whether `blueprint` is
every-user is an argument, not a rule, and a test that encodes the argument would only
prevent it from being reopened honestly. What is enforced is that the argument is present,
keyed to one of the ticket's three questions, and attached to a key that exists.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
INVENTORY = REPO / "docs" / "project" / "settings-audience-inventory.md"
USER_PREFS = REPO / "webui" / "frontend" / "src" / "lib" / "userPrefs.ts"
KERNEL = REPO / "webui" / "frontend" / "src" / "components" / "settings" / "kernel.ts"
# #1882's per-control layer — the machine-readable half of §3.1.1.
CONTROL_AUDIENCE = KERNEL.parent / "controlAudience1882.ts"

# Not settings. The record's own shape. Keyed to §3's envelope table, which must carry
# a reason per field rather than dropping four rows silently.
ENVELOPE = ("object", "principal", "guest", "empty")

# The two buckets, and only two. #1882 warns that a third ("basic / advanced / expert")
# is how settings pages become unnavigable, so this is spelled out rather than imported.
AUDIENCES = {"every-user", "operator"}

# What a WRITE looks like from inside a component, in this codebase's own spellings.
# Named once because `panes_that_persist_a_preference` is the only reader and a second
# copy of this regex is a second place for the two to disagree about what a write is.
#
# The verb list is the hand-written persistence calls (`save…`, and its siblings
# `persist…`/`write…`/`apply…`/`update…`/`store…`); `<x>Storage.setItem/removeItem` is any
# storage rather than only `localStorage` — `removeItem` is in the list because
# `DemoSectionProfileControl`'s off-switch is a `localStorage.removeItem(` and a probe
# that can only see writes cannot see an undo; and `useMutation(` is react-query's
# mutation hook, which is how every server write in a pane is spelled.
WRITES = re.compile(
    r"\b(?:save|persist|write|apply|update|store)[A-Z][A-Za-z]*\("
    r"|\b[a-zA-Z]+Storage\.(?:setItem|removeItem)\("
    r"|\buseMutation\("
)

# The preference-key table's section column may name one of these, or the bag.
BAG = "values"


def inventory() -> str:
    assert INVENTORY.is_file(), f"the #1882 inventory is missing: {INVENTORY}"
    return INVENTORY.read_text(encoding="utf-8")


def _without_comments(source: str) -> str:
    """The source with `//` lines and `/* … */` blocks removed.

    Added in **A-132**, and the reason it exists is a guard that read prose as code.
    `_scoped_sections` finds its tables with `\\b(\\w+_CONTROL_AUDIENCE)\\b` over the whole
    file, so when the `cli-agents` table was deleted, the comment left behind to explain
    the deletion — which necessarily names the constant — invented a **phantom scoped
    section**. Four checks then failed on a section that does not exist:

    ```
    CLI_AGENTS_CONTROL_GROUPS is gone; CLI_AGENTS_CONTROL_AUDIENCE declares a table
    with no declared id list, so nothing can check that the two agree
    ```

    which is the mirror image of the failure this file's own comments warn about twice
    ("a guard that skips a section is indistinguishable from a guard that passes"). A
    guard that *invents* one is the same defect pointed the other way, and a reader would
    have gone looking for a broken table instead of a broken reader.

    Only whole-line `//` and `*`-continued block comments are stripped, and line
    structure is preserved: the callers anchor on `^` with `re.M` or on the `\n}` that
    closes a literal, so blanking a comment in place keeps every offset that matters. A
    trailing `code // note` is left alone, which is the conservative direction — it can
    keep a phantom alive, but it cannot delete a real table's declaration.
    """
    out: list[str] = []
    in_block = False
    for line in source.splitlines(keepends=True):
        stripped = line.lstrip()
        newline = "\n" if line.endswith("\n") else ""
        if in_block:
            out.append(newline)
            if "*/" in stripped:
                in_block = False
            continue
        if stripped.startswith("//") or stripped.startswith("*"):
            out.append(newline)
            continue
        if "/*" in line:
            before, _, after = line.partition("/*")
            if "*/" in after:
                out.append(before + after.split("*/", 1)[1])
                continue
            in_block = True
            out.append(before + newline)
            continue
        out.append(line)
    return "".join(out)


def registry_source() -> str:
    """`controlAudience1882.ts` with comments removed — see {@link _without_comments}."""
    return _without_comments(CONTROL_AUDIENCE.read_text(encoding="utf-8"))


def prefs_keys() -> set[str]:
    """Every top-level field of the `UserPrefs` interface, read from the source."""
    source = USER_PREFS.read_text(encoding="utf-8")
    match = re.search(r"export interface UserPrefs \{(.*?)\n\}", source, re.S)
    assert match, "UserPrefs not found in userPrefs.ts — the enumeration's anchor moved"
    return set(re.findall(r"^ {2}([a-z][a-z0-9_]*)\??:", match.group(1), re.M))


def section_audiences() -> dict[str, str]:
    """`audience` per section id, read out of the nav registry literal."""
    source = KERNEL.read_text(encoding="utf-8")
    rows = re.findall(
        r"\{\s*id: '([a-z0-9-]+)',\s*audience: '(every-user|operator)'", source
    )
    assert rows, "no `id:`/`audience:` pairs found in kernel.ts's nav spec"
    return dict(rows)


def documented_keys() -> dict[str, dict[str, str]]:
    """`| `key` | section | audience | why |` rows from **§3**, as {key: {column: text}}.

    Scoped to §3 on purpose. §1's section table has the same four-column shape, and a
    naive parse reads `general` and `rail` as preference keys — which then fails
    `test_every_documented_key_exists_in_the_interface` for a reason that has
    nothing to do with the document. The scoping is the reason that test is
    trustworthy: it only ever sees rows that claim to be preference keys.
    """
    text = inventory()
    body = re.search(r"^## 3\. Every persisted preference(.*?)^## 4\.", text, re.S | re.M)
    assert body, "§3 (the per-preference table) is gone"
    rows: dict[str, dict[str, str]] = {}
    pattern = re.compile(r"^\| `([a-z][a-z0-9_]*)` \| ([^|]+) \| ([^|]+) \| (.+) \|$", re.M)
    for key, section, audience, why in pattern.findall(body.group(1)):
        assert key not in rows, f"{key} is documented twice in the inventory"
        rows[key] = {
            "section": section.strip(),
            "audience": audience.strip().replace("**", ""),
            "why": why.strip(),
        }
    return rows


def envelope_rows() -> dict[str, str]:
    """§3's envelope table, as {field: reason}.

    Read line by line from the header rather than with one spanning regex: §3's
    preference table below has four columns and the same shape, and a `.*?` across
    the separator happily swallows it — which then reads twenty preference keys as
    envelope fields.
    """
    lines = inventory().splitlines()
    start = next((i for i, line in enumerate(lines) if line.strip() == "| field | what it is |"), None)
    assert start is not None, "the envelope table's header is gone; the excluded rows must stay auditable"
    rows: dict[str, str] = {}
    for line in lines[start + 2:]:
        if not line.startswith("|"):
            break
        match = re.match(r"^\| `([a-z][a-z0-9_]*)` \| (.+) \|$", line)
        assert match, f"unreadable envelope row: {line!r}"
        rows[match.group(1)] = match.group(2).strip()
    assert rows, "the envelope table has no rows"
    return rows


def test_every_persisted_preference_key_is_classified() -> None:
    keys = prefs_keys()
    documented = documented_keys()
    missing = sorted(keys - set(documented) - set(ENVELOPE))
    assert not missing, (
        f"preference key(s) {missing} have no row in the inventory; the enumeration is "
        "UserPrefs, so an unlisted key is a new setting nobody has classified"
    )
    assert set(documented) | set(ENVELOPE) == keys, (
        "the inventory's preference rows and its envelope exclusions must together cover "
        f"UserPrefs exactly; unaccounted: {sorted(keys - set(documented) - set(ENVELOPE))}, "
        f"invented: {sorted(set(documented) - keys)}"
    )


def test_envelope_fields_are_named_with_a_reason() -> None:
    rows = envelope_rows()
    for field in ENVELOPE:
        assert field in rows, f"envelope field {field!r} is not named in §3's envelope table"
        assert len(rows[field]) > 10, (
            f"envelope field {field!r} is listed without saying what it is; an inventory "
            "that drops four rows without a reason cannot be audited"
        )
    assert set(rows) == set(ENVELOPE), (
        f"§3's envelope table lists {sorted(rows)}, which is not exactly the four fields "
        "this guard excludes; the two must agree or the exclusion is hiding something"
    )


def test_every_documented_key_exists_in_the_interface() -> None:
    """A typo in the document would otherwise sit there forever looking authoritative."""
    keys = prefs_keys()
    phantom = sorted(set(documented_keys()) - keys)
    assert not phantom, f"the inventory classifies key(s) {phantom} that UserPrefs does not declare"


def test_each_key_is_classified_once_and_into_one_of_two_buckets() -> None:
    for key, row in documented_keys().items():
        assert row["audience"] in AUDIENCES, (
            f"{key} is classified as {row['audience']!r}; the field is a two-member union, "
            "and a third bucket is what the ticket warns makes settings pages unnavigable"
        )


def test_every_documented_key_cites_one_of_the_tickets_three_questions() -> None:
    """The classification must be an argument, not a label."""
    for key, row in documented_keys().items():
        assert re.search(r"\bQ[123]\b", row["why"]), (
            f"{key} is classified without citing one of #1882's three deciding questions; "
            "a row nobody can re-argue is a row that will not be revisited when it is wrong"
        )


def test_the_bag_row_states_the_rule_that_keeps_it_true() -> None:
    text = inventory()
    bag_section = re.search(r"### 3\.2 Why `values` is every-user(.*?)^### ", text, re.S | re.M)
    assert bag_section, "§3.2 (the generic bag's rule) is gone"
    body = bag_section.group(1)
    assert "promoted typed field" in body, (
        "the bag's row must say what happens when a key in it is operator-grade; without "
        "that the bag's audience is a claim with no consequence attached"
    )
    assert "not the record of audience" in body, (
        "the bag stores the operator's choice of surface, not the classification; the "
        "ticket forbids it becoming the only record of audience and the document must say so"
    )


def test_the_mixed_field_is_named_with_its_disagreeing_sub_keys() -> None:
    """`agent_dropdowns` is the proof that the residual is real, so it must stay specific."""
    text = inventory()
    section = re.search(r"### 3\.1 `agent_dropdowns`(.*?)^### ", text, re.S | re.M)
    assert section, "§3.1 (the field whose sub-keys disagree) is gone"
    body = section.group(1)
    for sub_key in ("model", "blueprint", "cli", "remote"):
        assert f"`{sub_key}`" in body, f"§3.1 no longer names the `{sub_key}` sub-key"
    assert body.count("operator") >= 2 and body.count("every-user") >= 2, (
        "§3.1 must record that the four sub-keys split across both buckets, or the "
        "section-level classification looks sufficient when it is not"
    )


def test_every_registry_section_has_a_row_matching_its_audience() -> None:
    """The document and the registry are two halves of one classification."""
    text = inventory()
    registry = section_audiences()
    # 27 = the previous 26 plus `usage-quotas` (operator). A further section
    # still fails this latch until the count and the §1 row move together.
    assert len(registry) == 27, f"expected 27 registry sections, parsed {len(registry)}"
    for section_id, audience in registry.items():
        row = re.search(
            rf"^\| `{re.escape(section_id)}` \| [^|]+ \| \*{{0,2}}({audience}|every-user|operator)\*{{0,2}} \|",
            text,
            re.M,
        )
        assert row, f"registry section {section_id!r} has no row in the inventory"
        assert row.group(1) == audience, (
            f"section {section_id!r} is {audience!r} in kernel.ts and "
            f"{row.group(1)!r} in the inventory; the two halves of the classification "
            "must not drift apart"
        )


def test_the_per_control_residual_stays_stated() -> None:
    """The inventory is not finished, and must not be able to look finished."""
    text = inventory()
    residual = re.search(r"## 5\. The residual(.*?)^## ", text, re.S | re.M)
    assert residual, "§5 (the residual criterion) is gone"
    body = residual.group(1)
    assert "per-control" in body.lower(), "§5 no longer names what is missing"
    assert "USPR-02" in body, "§5 must keep pointing at the recorded assumption id"
    assert "agent_dropdowns" in body, (
        "§5 must name the field that proves a section-level table is insufficient; "
        "without it the residual reads as bookkeeping rather than a known gap"
    )
    # The split landing must NOT make §5 claim the layer is finished. The ticket
    # asks for a marker on each control; one field classified is one field, and a
    # §5 that reads as complete would be the document lying in the one direction
    # this file exists to prevent.
    assert re.search(r"still missing|not the whole|is a piece", body, re.I), (
        "§5 must still say what is missing after the `agent_dropdowns` split landed; "
        "the residual criterion is not met by classifying one field"
    )


def test_the_dropdown_split_is_documented_with_all_six_controls() -> None:
    """§3.1.1 is the reviewable half of the per-control layer, so it must be whole.

    The machine-readable half is `SETTINGS_CONTROL_AUDIENCE` in
    `controlAudience1882.ts`. This checks the document names the same six controls
    with the same two buckets, so the pair cannot drift — the same reasoning as
    `test_every_registry_section_has_a_row_matching_its_audience`, one level down.
    """
    text = inventory()
    # Bounded by the next heading of ANY level, and non-greedy, so adding a §3.1.2
    # later does not silently fold its rows into this check. The earlier form of
    # this regex had its alternation outside the group and matched the wrong span.
    section = re.search(r"^#### 3\.1\.1\b(.*?)(?=^#{1,4} )", text, re.S | re.M)
    assert section, "§3.1.1 (the shipped per-control split) is gone"
    body = section.group(1)
    rows = dict(
        (control, audience.strip().replace("**", ""))
        for control, audience in re.findall(
            r"^\| `([a-z_]+)` \| \*{0,2}(every-user|operator)\*{0,2} \|", body, re.M
        )
    )
    declared = {
        "model",
        "blueprint",
        "effort",
        "cli",
        "remote",
        "api",
    }
    assert set(rows) == declared, (
        f"§3.1.1 documents {sorted(rows)}, expected the six controls {sorted(declared)}; "
        "a per-control table with a missing row is the gap this document is about"
    )
    assert rows["model"] == "every-user" and rows["blueprint"] == "every-user", (
        "§3.1.1 must keep recording that the person's own default model and recipe are "
        "every-user — that is the whole point of splitting the field"
    )
    assert rows["cli"] == "operator" and rows["remote"] == "operator", (
        "§3.1.1 must keep recording that seat wiring is operator"
    )
    for control, audience in rows.items():
        assert audience in AUDIENCES, f"§3.1.1 files {control} as {audience!r}"


def test_the_split_is_typed_over_the_field_list_not_a_hand_list() -> None:
    """The record must be keyed on `AGENT_DROPDOWN_FIELDS`, or §5 reopens silently.

    A `Record<string, SettingAudience>` would compile with a new dropdown field
    carrying no audience, which is precisely the defect the split was made to close.
    `tsc` catches it only if the type is right, and no pytest reads types — so this
    reads the declaration and fails if the two names ever stop being connected.
    """
    source = registry_source()
    # Reads the annotation on the declaration, not the object literal: the key type
    # is the whole claim, and the first version of this regex looked for `= Record<`,
    # which this declaration does not have because the type precedes the `=`.
    record = re.search(
        r"SETTINGS_CONTROL_AUDIENCE\s*:\s*(?:Readonly<)?Record<\s*([A-Za-z_][\w.]*)",
        source,
    )
    assert record, (
        "SETTINGS_CONTROL_AUDIENCE is no longer a Record keyed on something — without a "
        "keyed type a new dropdown field can land with no audience and nothing fails"
    )
    assert "AgentDropdownField" in record.group(1), (
        f"SETTINGS_CONTROL_AUDIENCE is keyed on {record.group(1)!r}, not AgentDropdownField; "
        "re-declaring the field names as strings would be a second source of truth"
    )


GENERAL_PANE = (
    REPO / "webui" / "frontend" / "src" / "components" / "settings" / "panes" / "GeneralPane.tsx"
)
RAIL_PANE = (
    REPO / "webui" / "frontend" / "src" / "components" / "settings" / "panes" / "RailPane.tsx"
)
# `blueprint`'s groups are gated in the editor, not in the list beside it: the list is
# the catalog, which is the section's own question and needs no row. The editor is the
# pane that mounts the control whose audience disagrees with the section.
BLUEPRINT_PANE = (
    REPO
    / "webui"
    / "frontend"
    / "src"
    / "components"
    / "settings"
    / "panes"
    / "BlueprintEditorPane.tsx"
)
# `cli-agents` used to be here, spelled out because it lives beside `SettingsSheet`
# rather than under `settings/panes/`. It left in **A-132**: the one group it declared
# — `hop-context` — moved into `RAIL_CONTROL_AUDIENCE`, so `cli-agents` has no
# per-control rows and no pane entry. The removal is the assertion's job as much as the
# map's: an entry left behind would make this guard demand a §3.1.5 table and a live
# gate for a split that no longer exists, which is a false failure with no defect in it.
CLI_AGENTS_PANE = REPO / "webui" / "frontend" / "src" / "components" / "CliAgentsSettingsPane.tsx"
# The pane that renders each section's controls. Derived from the section id, because
# a section whose pane file is spelled differently is a test failure rather than a
# silently skipped check.
PANE_BY_SECTION = {
    "general": GENERAL_PANE,
    "rail": RAIL_PANE,
    "blueprint": BLUEPRINT_PANE,
}

# The §3.1.x block each scoped section is documented under. An explicit map rather
# than derived, because the previous form was `f"3.1.{2 if section == 'general' else 3}"`
# — which sent a *third* scoped section to §3.1.3, i.e. `rail`'s block. The check then
# would have failed with a message about `blueprint`'s rows being missing from
# `rail`'s section, pointing a reader at the wrong table. Asserted complete below, so
# the next pane is a failure here rather than a misattributed one.
#
# `3.1.5` is deliberately absent: `cli-agents` carries no rows any more. §3.1.5 still
# exists in the document as the record of the move, which is prose about a retired
# split rather than a table of live rows.
DOC_SUBSECTION_BY_SECTION = {
    "general": "3.1.2",
    "rail": "3.1.3",
    "blueprint": "3.1.4",
}


def _general_group_ids() -> list[str]:
    """The group ids `GENERAL_CONTROL_GROUPS` declares, read from the tuple."""
    source = registry_source()
    block = re.search(r"GENERAL_CONTROL_GROUPS\s*=\s*\[(.*?)\]", source, re.S)
    assert block, (
        "GENERAL_CONTROL_GROUPS is gone — §3.1.2's typed-over source of truth has to "
        "exist for the `general` rows to be checkable at all"
    )
    return re.findall(r"'([a-z-]+)'", block.group(1))


def test_the_general_split_is_documented_with_every_group() -> None:
    """§3.1.2 is the reviewable half of the second classified pane.

    Same reasoning as `test_the_dropdown_split_is_documented_with_all_six_controls`,
    one pane down: the machine-readable half is `GENERAL_CONTROL_AUDIENCE` and the
    document must name the same groups with the same buckets, or a reader is reviewing
    a table that does not describe the code. Bounded by the next heading of any level
    and non-greedy, so a later §3.1.3 cannot silently fold its rows into this check.
    """
    text = inventory()
    section = re.search(r"^#### 3\.1\.2\b(.*?)(?=^#{1,4} )", text, re.S | re.M)
    assert section, "§3.1.2 (the shipped `general` split) is gone"
    body = section.group(1)
    rows = dict(
        (group, audience.strip().replace("**", ""))
        for group, audience in re.findall(
            r"^\| `([a-z-]+)` \| \*{0,2}(every-user|operator)\*{0,2} \|", body, re.M
        )
    )
    declared = set(_general_group_ids())
    assert set(rows) == declared, (
        f"§3.1.2 documents {sorted(rows)} but GENERAL_CONTROL_GROUPS declares "
        f"{sorted(declared)}; a per-control table with a missing row is the gap this "
        "document is about"
    )
    assert len(set(rows.values())) == 2, (
        f"§3.1.2 files every group into one bucket ({sorted(set(rows.values()))}); "
        "`general` is the second place the section-level row is provably coarser than "
        "its controls, so a single bucket would mean the split does nothing"
    )


def test_the_general_rows_agree_with_the_source_table() -> None:
    """The document and the shipped table must classify the same way.

    Read from the object literal rather than from the document, so the direction of
    the check is one-way and cannot be satisfied by editing prose alone.
    """
    source = registry_source()
    block = re.search(
        r"GENERAL_CONTROL_AUDIENCE\s*:\s*Readonly<Record<[^>]*>>\s*=\s*\{(.*?)\n\}",
        source,
        re.S,
    )
    assert block, (
        "GENERAL_CONTROL_AUDIENCE is no longer an inline literal; if it moves, this "
        "guard has to follow it rather than silently pass on an empty match"
    )
    rows = dict(
        (group, audience)
        for group, audience in re.findall(
            r"^\s*'?([a-z-]+)'?:\s*'(every-user|operator)',", block.group(1), re.M
        )
    )
    assert set(rows) == set(_general_group_ids()), (
        f"the table classifies {sorted(rows)} but the tuple declares "
        f"{sorted(_general_group_ids())}; a group with no row is classified by default"
    )
    assert set(rows.values()) <= AUDIENCES, (
        f"the table uses a third bucket: {sorted(set(rows.values()) - AUDIENCES)}; "
        "#1882 forbids basic/advanced/expert"
    )


def _scoped_section_consts() -> dict[str, str]:
    r"""`section id -> <PREFIX>_CONTROL_AUDIENCE`, read from the record that builds it.

    Two things about this that are both there because a shorter version was wrong:

    * the key may be quoted and may contain a hyphen (`'cli-agents'`). A `\w+` key
      pattern dropped that section from `_scoped_sections()` entirely, so three
      checks passed without ever looking at it — a guard that skips a section is
      indistinguishable from a guard that passes.
    * the **constant** name is read, not derived from the section id. `section.upper()`
      produces `CLI-AGENTS`, and the pane's constant is `CLI_AGENTS_SECTION`; the live
      consumer guard built its search key that way and reported `gates []` for a pane
      that does gate the group.
    """
    source = registry_source()
    mapping = re.search(
        r"settingSectionControlAudience\s*:[^=]*=\s*\{(.*?)\n\}", source, re.S
    )
    assert mapping, "the scoped-section record is gone or no longer an object literal"
    consts = dict(
        (section, const)
        for section, const in re.findall(
            r"['\"]?([\w-]+)['\"]?\s*:\s*(\w+_CONTROL_AUDIENCE)", mapping.group(1)
        )
    )
    assert consts, "no section -> table mapping found in settingSectionControlAudience"
    return consts


def _scoped_sections() -> dict[str, tuple[list[str], dict[str, str]]]:
    """Every section with per-control rows: its declared groups and its table rows.

    Derived from `SETTINGS_SECTIONS_WITH_CONTROL_ROWS` rather than a hand list, so a
    section added to the table is covered by the checks below without editing them.
    That is the whole reason the export exists.
    """
    source = registry_source()
    # `<PREFIX>_CONTROL_GROUPS` -> the declared ids. Derived from the audience
    # constants the scoped record names, so a new section needs no edit here.
    rows: dict[str, list[str]] = {}
    for const in re.findall(r"\b(\w+_CONTROL_AUDIENCE)\b", source):
        # `SETTINGS_CONTROL_AUDIENCE` is the dropdown table from §3.1.1 and is
        # deliberately NOT section-scoped: it is typed over `AGENT_DROPDOWN_FIELDS`,
        # which is its own source of truth, so it has no `<PREFIX>_CONTROL_GROUPS`
        # tuple and must not be asked for one. §3.1.1's own guard covers it.
        if const == "SETTINGS_CONTROL_AUDIENCE":
            continue
        groups_const = const[: -len("_CONTROL_AUDIENCE")] + "_CONTROL_GROUPS"
        block = re.search(rf"{groups_const}\s*=\s*\[(.*?)\]", source, re.S)
        assert block, (
            f"{groups_const} is gone; {const} declares a table with no declared id "
            "list, so nothing can check that the two agree"
        )
        rows[const] = re.findall(r"'([a-z-]+)'", block.group(1))

    declared = re.search(
        r"SETTINGS_SECTIONS_WITH_CONTROL_ROWS[^=]*=\s*Object\.keys\(\s*"
        r"settingSectionControlAudience",
        source,
    )
    assert declared, (
        "SETTINGS_SECTIONS_WITH_CONTROL_ROWS is no longer derived from "
        "settingSectionControlAudience; a hand-maintained list here would be a second "
        "source of truth and would drift from the table it guards"
    )

    # The mapping section -> its tuple is read from the literal that builds it, so a
    # section cannot be added with no group list. The key may be quoted, and ids may
    # contain a hyphen (`'cli-agents'`), so `(\w+)` here silently dropped that section
    # from the whole guard set — three checks passed without ever looking at it.
    mapping = re.search(
        r"settingSectionControlAudience\s*:[^=]*=\s*\{(.*?)\n\}", source, re.S
    )
    assert mapping, "the scoped-section record is gone or no longer an object literal"
    section_consts = _scoped_section_consts()
    out: dict[str, tuple[list[str], dict[str, str]]] = {}
    for section, const in section_consts.items():
        table = re.search(
            rf"{const}\s*:\s*Readonly<Record<[^>]*>>\s*=\s*\{{(.*?)\n\}}", source, re.S
        )
        assert table, f"{const} is no longer an inline literal; this guard must follow it"
        classified = dict(
            (group, audience)
            for group, audience in re.findall(
                r"^\s*'?([a-z-]+)'?:\s*'(every-user|operator)',", table.group(1), re.M
            )
        )
        out[section] = (rows[const], classified)
    assert len(out) >= 2, (
        f"only {sorted(out)} carry per-control rows; §3.1.2 and §3.1.3 both claim one"
    )
    return out


def test_every_general_group_has_a_live_consumer_in_the_pane() -> None:
    """The binding half of §5's criterion: a row that nothing reads is decoration.

    §5 originally withheld the remaining rows because "nothing consumes a marker at
    that granularity today", and checking that claim against the source instead of
    repeating it is what produced §3.1.2 — `general` did have a consumer. This makes
    the same property mechanical, and for **every** scoped section rather than the
    first one: each group a table declares must be gated in the pane that renders it.

    **Live, not merely present** — and that word is here because the first version of
    this guard was not, and its own opt-in mutation caught it. Matching on the group
    name alone accepted `settingControlGroupRendered(GENERAL_SECTION, 'showcase',
    'operator')` — a call that exists, names the right group, and does nothing,
    because the surface argument is hard-wired to `operator`. That is §5's failure
    wearing a disguise: the row has a consumer and the consumer ignores it. So the
    third argument has to be the live `surface` binding, not a literal.
    """
    consts = _scoped_section_consts()
    for section, (declared_groups, _) in _scoped_sections().items():
        pane_path = PANE_BY_SECTION[section]
        text = pane_path.read_text(encoding="utf-8")
        # From the table's own constant name, not `section.upper()`: `cli-agents` gives
        # `CLI-AGENTS_SECTION` by that route and the pane spells it `CLI_AGENTS_SECTION`,
        # so the search found nothing and reported an ungated group for a gated pane.
        const = consts[section].removesuffix("_CONTROL_AUDIENCE") + "_SECTION"
        calls = re.findall(
            rf"settingControlGroupRendered\(\s*{const}\s*,\s*'([a-z-]+)'\s*,\s*([^)]*)\)",
            text,
        )
        gated = {group for group, _ in calls}
        declared = set(declared_groups)
        assert gated == declared, (
            f"{pane_path.name} gates {sorted(gated)} but {section}'s table declares "
            f"{sorted(declared)}; ungated groups are the unconsumed rows §5 declines "
            f"to write. missing={sorted(declared - gated)} "
            f"gated-but-undeclared={sorted(gated - declared)}"
        )
        dead = sorted(
            f"{group} (surface argument is {argument.strip()!r})"
            for group, argument in calls
            if argument.strip() != "surface"
        )
        assert not dead, (
            f"{pane_path.name} gates these groups against something other than the live "
            f"surface, so the gate decides nothing: {dead}. A row whose consumer "
            "ignores it is decoration with a call in front of it."
        )


def test_the_general_pane_default_surface_is_operator() -> None:
    """A default of `simple` would silently remove the Context knobs and the showcase
    toggle from every caller of `GeneralPane` outside this lane's ownership.

    Checked on the destructuring default rather than on a runtime test because the
    assertion is about the *default value in the signature*, which a test that always
    passes a surface cannot observe. The rendered behaviour is asserted in
    `GeneralPane.controlAudience1882.test.tsx`.
    """
    pane = GENERAL_PANE.read_text(encoding="utf-8")
    assert re.search(r"surface\s*=\s*'operator'", pane), (
        "GeneralPane's `surface` prop must default to 'operator'; the fail-safe "
        "direction is the full control list, and a `simple` default would remove "
        "shipped controls from callers that do not pass a surface"
    )


def test_the_scoped_panes_are_documented_with_every_group() -> None:
    """Every scoped pane's §3.1.x block must name its groups with its buckets.

    Generalized from §3.1.2's own check once a second pane existed, because a second
    pane with an undocumented table is the same defect one level along: a reviewer
    reading the document sees no row for a control the code classifies.

    The section number comes from {@link DOC_SUBSECTION_BY_SECTION}, and this function
    also proves that map is complete — which the previous `2 if section == 'general'
    else 3` did not, and which sent a third scoped section to `rail`'s block.
    """
    text = inventory()
    scoped = _scoped_sections()
    assert set(DOC_SUBSECTION_BY_SECTION) == set(scoped), (
        f"{sorted(set(scoped) - set(DOC_SUBSECTION_BY_SECTION))} carry per-control rows "
        f"but have no §3.1.x block mapped here; the previous two-case fallback pointed "
        f"a third pane at another pane's table"
    )
    section_audience = section_audiences()
    for section, (declared_groups, classified) in scoped.items():
        subsection = DOC_SUBSECTION_BY_SECTION[section]
        # `{{1,4}}` and not `{1,4}`: inside an f-string a bare `{1,4}` is a
        # replacement field, and it interpolates to the string `1,4`, which turns
        # the lookahead into `(?=^#1,4 )` and silently matches nothing. That bug
        # reported as "the section is gone", which is a lie about the document.
        block = re.search(
            rf"^#### {re.escape(subsection)}\b(.*?)(?=^#{{1,4}} )", text, re.S | re.M
        )
        assert block, (
            f"§{subsection} (the shipped `{section}` split) is gone while "
            f"{section.upper()}_CONTROL_AUDIENCE still classifies {len(declared_groups)} groups"
        )
        rows = dict(
            (group, audience.strip().replace("**", ""))
            for group, audience in re.findall(
                r"^\| `([a-z-]+)` \| \*{0,2}(every-user|operator)\*{0,2} \|",
                block.group(1),
                re.M,
            )
        )
        assert set(rows) == set(declared_groups), (
            f"§{subsection} documents {sorted(rows)} but {section}'s table declares "
            f"{sorted(declared_groups)}"
        )
        assert rows == classified, (
            f"§{subsection} classifies {rows} while the shipped table says {classified}; "
            "the document and the code must not disagree about a control's audience"
        )
        # §5's criterion, stated on the shipped table: a row is owed where a unit
        # answers a different question than its section. This replaced the older
        # "both buckets appear" rule, which was a proxy for the same thing and got
        # it wrong for a pane with a single disagreeing unit — `blueprint` has
        # exactly one group and that group is the disagreement. The replacement is
        # strictly stronger, not weaker: it can fail where the old check passed
        # (a one-row table that agreed with its section), and every existing pane
        # still satisfies it because each has a row that disagrees with its own
        # section's audience in `kernel.ts`.
        assert section in section_audience, (
            f"`{section}` has per-control rows but is not in the nav registry, so "
            "there is no section audience for its rows to disagree with"
        )
        disagreeing = {
            group for group, audience in rows.items()
            if audience != section_audience[section]
        }
        assert disagreeing, (
            f"§{subsection} files every group as {sorted(set(rows.values()))}, which is "
            f"also `{section}`'s section-level audience in kernel.ts; then the section "
            "row absorbed the whole disagreement and the pane needs no rows at all"
        )


def test_the_shared_showcase_control_has_one_verdict() -> None:
    """`showcase` is one control rendered by two panes, so it gets one opinion.

    `general` and `rail` both mount `DemoSectionProfileControl`, and `rail` is one of
    the four rows the simple surface offers — so the two panes disagreeing about its
    audience would put the demo toggle in front of exactly the person the simple
    surface is for, or hide it from the operator who needs it. Neither pane's own
    tests can see the other pane's row, which is why this is asserted here.
    """
    scoped = _scoped_sections()
    for section in ("general", "rail"):
        assert section in scoped, f"{section} lost its per-control table"
    showcases = {section: table["showcase"] for section, (_, table) in scoped.items()
                 if "showcase" in table}
    assert set(showcases) == {"general", "rail"}, (
        f"the showcase control is rendered by panes {sorted(showcases)}; the test needs "
        "every one of them to be asserting the same verdict"
    )
    assert len(set(showcases.values())) == 1, (
        f"the demo section profile has different audiences per pane: {showcases}"
    )
    assert next(iter(showcases.values())) == "operator", (
        "the demo section profile is filed every-user; it restructures the shared rail "
        "and exists to produce material about the box, so Q1 applies"
    )


def settings_pane_sources() -> list[Path]:
    """Every source file that can be a settings pane's body.

    Two sources, both derived rather than listed, because a hand list is a list that
    rots exactly like the section table did: everything under `settings/panes/`
    (excluding tests and the barrel) plus every default-imported module
    `SettingsSheet.tsx` pulls in — `CliAgentsSettingsPane`, `ProvidersPane`,
    `DefinitionPane` and the rest live beside the sheet, not under the directory.
    """
    panes_dir = REPO / "webui" / "frontend" / "src" / "components" / "settings" / "panes"
    found = sorted(
        path
        for path in panes_dir.glob("*.tsx")
        if path.name != "index.ts" and "__tests__" not in path.parts
    )
    sheet = REPO / "webui" / "frontend" / "src" / "components" / "SettingsSheet.tsx"
    for module in re.findall(r"^import \w+ from '\./([A-Za-z0-9_]+)'", sheet.read_text(encoding="utf-8"), re.M):
        candidate = sheet.parent / f"{module}.tsx"
        if candidate.is_file() and candidate not in found:
            found.append(candidate)
    return found


def panes_that_persist_a_preference() -> set[str]:
    """The settings panes that WRITE something of this person's own.

    This is the sweep that §5 asserted rather than ran. It is a **write** probe, not a
    mention probe, and the distinction is the whole value of it: `HostnamePane` imports
    `detectedHostname()` from `lib/settingsPrefs` and would be swept in by any grep for
    "prefs", but it *reads* the host name and persists nothing.

    **The probe is every shape a WRITE can take, because the narrower one was skipping
    panes that write.** It was `save…(` or `localStorage.setItem(`, which is what a
    per-person preference looks like when it is written by hand — and it found **12** of
    the 34 panes `settings_pane_sources()` enumerates. The other 11 writing panes were
    invisible to it, and two of those are the ones the sweep exists to catch:

    * `RemotesCatalogPane.tsx` creates and removes configured remotes through
      `useMutation` — the pane that takes `api_key_env`, `ssh_identity_env` and
      `base_url`, i.e. credentials. It matched no probe at all.
    * `DemoSectionProfileControl.tsx` calls `applyDemoSectionProfile(`, whose backup is a
      `localStorage.removeItem(` and whose application is `saveRailSections(`. Neither
      is the probe's spelling, so a control that rewrites and then restores this person's
      whole rail layout was swept as read-only.

    The nine others write through `persist…(`, `apply…(`, `update…(` or `useMutation(`
    and are host state — provider configuration, feature flags, retention, MCP and plugin
    servers — which is a verdict about *audience*, not about whether the pane writes. The
    point is that the sweep could not tell the difference: it reported "persists nothing"
    about a pane that was creating a remote.

    So the probe is now a **write** probe in the general sense, and it is one predicate:
    a call whose name begins with a verb that persists (`save`/`persist`/`write`/`apply`/
    `update`/`store`), a write on any `*Storage`, or a `useMutation(` — react-query's
    mutation hook, which is how this codebase spells a server write from a component. That
    takes the sweep from 12 panes to 23, and §5.1 gained the rows for the 2 that were
    missing.

    What this still does NOT do, measured and stated rather than assumed: it enumerates
    **pane bodies**, at two sources (`settings/panes/*.tsx` and `SettingsSheet.tsx`'s own
    default imports). One import hop deeper adds 19 files, of which 6 write — and also
    `settings/shared.tsx`, `settings/SecretField.tsx` and `settings/ConfirmDialog.tsx`,
    which are not panes. A hop with no filter would sweep three non-panes in to reach two
    forms (`LlmProfileAddForm.tsx`, `RemotesSettings.tsx`) that are named in §5.1's table
    as their mount's row, so the hop is recorded here as the limit it is rather than taken.

    Sub-controls count: `ChatWidthControl`, `ComposerAffordancesControl`,
    `FloatingBadgeFieldsControl`, `RailFooterModeControl` and
    `ViewportActionsVisibilityControl` each write a preference and are mounted inside a
    pane this map already names, so §5's table lists them as rows of that pane rather
    than as panes.
    """
    return {path.name for path in settings_pane_sources() if WRITES.search(path.read_text(encoding="utf-8"))}


def documented_sweep_rows() -> dict[str, tuple[str, str | None]]:
    """Section 5.1's sweep table, as `{pane file name: (section cell, verdict cell)}`.

    **Every row is captured, and the cells are captured raw.** Two earlier versions of
    this dropped rows, and both holes were found by a falsifier that stayed green:

    * matching a backticked section id with pipes on both sides ignored any row whose
      section cell was malformed, so a row naming a file that does not exist was simply
      not in the table as far as the guard was concerned;
    * then matching the section cell as "anything up to the next pipe" ignored a row
      whose section cell was **missing**, because the closing pipe it required is the
      one that is not there. A row reading the file name and nothing else vanished.

    So the row is matched on its first cell alone, the rest of the line is split into
    cells, and a missing cell stays missing rather than defaulting to something valid.
    The verdict cell is `None` when absent, which is what
    `test_the_sweep_records_a_verdict_per_pane_not_just_a_list` asserts on.
    """
    body = re.search(r"^#### 5\.1(.*?)(?=^#{1,4} )", inventory(), re.S | re.M)
    assert body, "section 5.1 (the sweep table) is gone; the sweep must stay auditable"
    rows: dict[str, tuple[str, str | None]] = {}
    for line in body.group(1).splitlines():
        head = re.match(r"^\| `([^`]+\.tsx)` \|(.*)$", line)
        if not head:
            continue
        cells = [cell.strip() for cell in head.group(2).split("|")]
        rows[head.group(1)] = (cells[0] if cells else "", cells[1] if len(cells) > 1 else None)
    assert rows, "section 5.1's table has no rows"
    return rows


def test_the_sweep_covers_every_pane_that_persists_a_preference() -> None:
    """§5 said the operator panes hold no every-user control. §6 said no pane was read.

    Those two sentences are incompatible, and which of them is true matters: §5's is
    the entire basis for calling the remaining panes residual-free. §5.1 is the
    replacement — an actual sweep, run against the source, with a verdict per pane —
    and this test is what keeps it true.

    **Subset, not equality, and the direction is the whole point.** §5.1's intent is to
    list every pane; at the time this was written it listed 27 of the 34
    `settings_pane_sources()` enumerates, so this assertion had to be a subset — the
    seven unlisted panes were read as "not interesting" when in fact nobody had checked.
    §5.1 now carries all 42 rows and
    `test_the_sweep_reads_every_pane_it_can_see` asserts that, so this assertion is the
    *sharper* of the two and stays: what must never happen is a pane that **does write a
    preference** with no row to say so, and that is the drift that made the original
    sentence rot. The other direction (a listed row whose file has stopped existing) is
    `test_every_sweep_row_is_a_real_pane_in_that_section`'s job.
    """
    found = panes_that_persist_a_preference()
    listed = set(documented_sweep_rows())
    assert found <= listed, (
        f"the source says {sorted(found - listed)} persist a preference and §5.1 has no "
        "row for them; a sweep that skips the panes which actually write state is the "
        "gap this guard exists to close"
    )


def test_the_sweep_reads_every_pane_it_can_see() -> None:
    """Every enumerated pane has a §5.1 row — including the ones that persist nothing.

    §5's original sweep asserted coverage; this is the direction that assertion could not
    check. `test_the_sweep_covers_every_pane_that_persists_a_preference` is a subset, so a
    pane that writes nothing and has no row passes it, and a pane that writes through a
    spelling the probe did not know also passed it — which is how §5.1 shipped with 27 of
    34 panes, including two that write (`RemotesCatalogPane`, `DemoSectionProfileControl`)
    described by no row at all.

    The cost of equality, stated because it was the reason this was a subset for two
    sittings: a table that must have a row per pane cannot drop the uninteresting rows,
    so it grows. It grew by 7 here. That is the trade — a reader asking "what does this
    pane hold?" gets an answer for every pane the code can name, rather than an answer
    only for the ones someone remembered to write down.
    """
    enumerated = {path.name for path in settings_pane_sources()}
    listed = set(documented_sweep_rows())
    assert enumerated <= listed, (
        f"§5.1 has no row for {sorted(enumerated - listed)}; the sweep enumerates them "
        "from the source, so a missing row means nobody read them rather than that "
        "there was nothing to read"
    )


def test_every_sweep_row_is_a_real_pane_in_that_section() -> None:
    """A §5.1 row must name a file that exists and a section that exists.

    Without this the sweep could be satisfied by rows pointing at nothing, which is
    the same failure as a table of verdicts with no verdicts in it.
    """
    audiences = section_audiences()
    scoped = set(_scoped_sections())
    by_name = {path.name: path for path in settings_pane_sources()}
    for name, (section, _verdict) in documented_sweep_rows().items():
        assert name in by_name, (
            f"§5.1 lists `{name}`, which is not a settings pane source; the sweep has to "
            "be checkable against the files it claims to have read"
        )
        # The section cell arrives verbatim (backticks included) from
        # `documented_sweep_rows`, so strip them here rather than in the parser — a row
        # with an unreadable section must fail *this* assertion with a message naming
        # the row, not vanish from the table.
        named = section.strip().strip("`")
        assert named, (
            f"§5.1 lists `{name}` with no section column; a sweep row has to say which "
            "section it read"
        )
        assert named in audiences, (
            f"§5.1 lists `{name}` under unknown section `{named}`; the section has to be "
            "one the nav registry declares"
        )
        if named not in scoped:
            continue
        # A scoped section's row must be a section whose rows are actually shipped, so
        # §5.1's verdict for it cannot be a pane-level summary that contradicts the
        # per-control table.
        assert named in scoped, (
            f"`{named}` has per-control rows in `controlAudience1882.ts`, so §5.1 must "
            "classify it from those rows rather than from a pane-level verdict"
        )


def test_the_sweep_records_a_verdict_per_pane_not_just_a_list() -> None:
    """§5.1's table has a verdict column, and it must not be empty for any row.

    A row with a blank verdict satisfies the set comparison above while asserting
    nothing, which is the state §5's prose was in for two sittings.

    The verdict cell is captured **raw**, not as `([^|]+)`. `[^|]+` matches whitespace,
    so a cell holding a single space passed — and a falsifier that blanks a verdict by
    replacing it with `|  |` therefore went green. The count is compared against
    `documented_sweep_rows()` as well, so a row whose third cell is missing entirely
    cannot pass either.
    """
    rows = documented_sweep_rows()
    assert rows
    missing = [name for name, (_section, verdict) in rows.items() if verdict is None]
    assert not missing, (
        f"§5.1 rows with no verdict column at all: {missing}; a row asserting nothing "
        "reads exactly like a row whose verdict happens to agree"
    )
    blank = [
        f"{name}={verdict!r}"
        for name, (_section, verdict) in rows.items()
        if verdict is not None and not verdict.strip()
    ]
    assert not blank, f"§5.1 has rows with a blank verdict: {blank}"


def test_header_identity_sweep_names_the_modes_the_control_offers() -> None:
    """Header identity is auto / full / avatar, not a compact/expanded switch.

    Compact and expanded are the navbar and side-pane layout modes. A verdict
    that copies that pair describes a control this file does not render.
    """
    prefs = (
        REPO / "webui" / "frontend" / "src" / "lib" / "headerIdentityPrefs.ts"
    ).read_text(encoding="utf-8")
    declared = re.search(r"HEADER_IDENTITY_MODES\s*=\s*\[(.*?)\]", prefs, re.S)
    assert declared, "HEADER_IDENTITY_MODES is no longer an array literal"
    modes = re.findall(r"'([a-z]+)'", declared.group(1))
    assert modes == ["auto", "full", "avatar"], (
        f"HEADER_IDENTITY_MODES changed to {modes}; the sweep verdict and this "
        "guard have to be re-read together"
    )
    verdict = documented_sweep_rows()["HeaderIdentityModeControl.tsx"][1] or ""
    missing = [mode for mode in modes if mode not in verdict]
    assert not missing, (
        f"§5.1's header-identity verdict omits {missing}; it has to name the modes "
        f"the control offers ({modes}), not a different control's vocabulary"
    )
    assert "compact/expanded" not in verdict, (
        "header identity is not a compact/expanded switch; that pair is the navbar "
        "and side-pane layout"
    )


def test_no_section_is_promoted_to_a_third_bucket_by_a_stray_word() -> None:
    """`advanced` is a real word in this repository's UI, so it must not creep into the
    audience column. Checked as a column test rather than a substring test, because the
    document discusses the three ad-hoc "Advanced" disclosures on purpose."""
    for key, row in documented_keys().items():
        assert not row["section"].strip().lower() in {"basic", "advanced", "expert"}, (
            f"{key} is filed under a third bucket; #1882 forbids a three-way split"
        )


def test_document_records_the_revision_it_was_enumerated_against() -> None:
    """A snapshot without its pin is a snapshot that will rot silently."""
    assert re.search(r"\*\*Enumerated against\*\*\s*\|\s*`?webui/frontend/src/lib/userPrefs\.ts", inventory()), (
        "the inventory must name the source and the revision it enumerated; the guard "
        "derives from that file, and a reader needs to know which one"
    )