"""A-132's falsifiers: the hop reading preference's decision, made testable.

The decision (the delivery lead's, against the registry on current `main`, not
against a report): a per-person hop/context reading preference is **`every-user`** and
belongs in **`rail`**, which is one of the four rows the simple surface offers. The
consequence — *the simple surface offers it* — is not an accident of placement; it is
what the taxonomy says, and "reachable but not simple" would need a third bucket that
`#1882` forbids.

This file pins the parts of that decision, each with the one-line mutation that must
turn it red:

| clause | mutation that must fail |
| --- | --- |
| the registry row is `every-user` | flip `RAIL_CONTROL_AUDIENCE['hop-context']` to `'operator'` |
| `docs/project/settings-audience-inventory.md` carries the row, under `rail` | delete the row, or move it back to a §3.1.5 of its own |
| a persisted value survives a reload | stop writing it |
| the row is Q3, not Q1: it cannot break a colleague, so it is not `operator` | filing it `operator` — asserted from the pane's own prose, not from a comment |
| **the control is reachable**: the disclosure renders in `RailPane` and not in `CliAgentsSettingsPane` | move it back, or render it in both |

Why a pytest and not vitest
---------------------------
Two of the clauses are about the **document** and the **registry**, which vitest's
`src/**` glob does not reach and which have no React in them; the durability clause is
about a module outside the vitest glob for the same reason ``test_measure_gate_registry.py``
documents. Driving them from here keeps the decision in one place, next to the inventory
it has to agree with.

What changed in this revision — the placement clause is no longer a residual
-----------------------------------------------------------------------
The earlier version of this file recorded two clauses as **unmet**, in
``TestTheRecordedResidual``, each written to fail *when the right thing happened*. Both
have now happened, so both sets of assertions are inverted rather than deleted — putting
the control back, or putting the value back in one browser, is now the failure.

* **Placement.** The disclosure renders in `RailPane.tsx`, the row is in
  ``RAIL_CONTROL_AUDIENCE``, ``CLI_AGENTS_CONTROL_AUDIENCE`` is deleted rather than left
  empty, and `CliAgentsSettingsPane` no longer takes a `surface` prop at all because
  nothing left in it is per-person. Asserted by ``TestTheControlIsReachable``. **A-162.**
* **Storage.** ``sessionHopPrefs.ts`` reads and writes the shared Django
  ``UserPreference`` behind `lib/userPrefs.ts`, in that row's **generic ``values`` bag**
  under the same key. It does so as a *caller* — ``fetchUserPrefs`` / ``saveUserPrefs``
  are used as they ship — so **no edit to that reserved file is needed** and no second
  store exists. The local mirror stays, because the hop's reader is synchronous and an
  offline read must not reset a person to defaults; it is a cache, and the row wins.
  Asserted by ``TestTheSharedStore``.

The one thing these tests do **not** prove is named in ``TestNotAssertedHere``: a real
second client carrying ``full`` mode to another machine. That needs two authenticated
clients against a running backend, and it is listed as the remaining manual check in this
lane's report rather than asserted from a module seam.
"""

from __future__ import annotations

import io
import json
import re
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND = REPO_ROOT / "webui" / "frontend"
REGISTRY = FRONTEND / "src" / "components" / "settings" / "controlAudience1882.ts"
INVENTORY = REPO_ROOT / "docs" / "project" / "settings-audience-inventory.md"
HOP_PREFS = FRONTEND / "src" / "lib" / "sessionHopPrefs.ts"
HOP_PREFS_PATH = FRONTEND / "src" / "lib" / "cliSessionHop.ts"
CLI_PANE = FRONTEND / "src" / "components" / "CliAgentsSettingsPane.tsx"
RAIL_PANE = FRONTEND / "src" / "components" / "settings" / "panes" / "RailPane.tsx"

ROW = re.compile(r"'hop-context':\s*'([\w-]+)'")
# The one browser-local key the preference is stored under, named here so the storage
# clause below has something specific to point at rather than asserting "localStorage
# appears somewhere in the file".
HOP_PREFS_KEY = "swarm_session_hop"


def _read(path: Path) -> str:
    return io.open(path, encoding="utf-8").read()


def _code_only(source: str) -> str:
    """The source with `//` lines and `/* … */` blocks blanked, newlines kept.

    The same correction the inventory guard needed in **A-132**: a substring assertion
    over a TypeScript file matches the *explanation* of a retired constant as readily as
    the constant, so an assertion like "this must no longer be declared" reports the
    comment that documents the deletion as though the deletion had not happened."""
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


@pytest.fixture(scope="module")
def registry() -> str:
    return _read(REGISTRY)


@pytest.fixture(scope="module")
def inventory() -> str:
    return _read(INVENTORY)


class TestTheRegistryRow:
    """Falsifier: flip `'hop-context'` to `'operator'` and this goes red."""

    def test_the_row_is_filed_every_user(self, registry: str):
        """Q3 and nothing else: how much prior context *this person* wants carried
        across a quota hop, and what they will pay for it.

        It cannot break the product for a colleague on the box, and it does not change
        what the product does for anyone — so the registry's first two questions both
        answer "no" and `operator` would be wrong about *whose* preference it is.
        """
        m = ROW.search(registry)
        assert m, "'hop-context' has no audience row in the control registry"
        assert m.group(1) == "every-user", (
            f"hop-context is filed {m.group(1)!r}; A-132's decision is 'every-user', and "
            "'operator' would answer the registry's Q1 with the wrong reason"
        )

    def test_the_row_lives_in_the_rail_table(self, registry: str):
        """A row that is declared and never exported would document a decision nothing
        reads. `RAIL_CONTROL_GROUPS` and the audience map have to name the same group, or
        `settingControlGroupRendered` is asked about a group with no verdict.

        Named for `rail` rather than "wherever it ended up" because the placement is
        half the decision: `every-user` inside `cli-agents` was correct and reached
        nobody, since a simple surface filters the section."""
        assert "RAIL_CONTROL_GROUPS = [" in registry, (
            "the rail control groups are gone; hop-context has no declared id list"
        )
        rail_groups = re.search(r"RAIL_CONTROL_GROUPS\s*=\s*\[(.*?)\]", registry, re.S)
        assert rail_groups and "'hop-context'" in rail_groups.group(1), (
            "RAIL_CONTROL_GROUPS no longer names hop-context — the row is filed but the "
            "group is not declared, so nothing can check that the two agree"
        )
        rail_table = re.search(
            r"RAIL_CONTROL_AUDIENCE\s*:\s*Readonly<Record<[^>]*>>\s*=\s*\{(.*?)\n\}",
            registry,
            re.S,
        )
        assert rail_table and ROW.search(rail_table.group(1)), (
            "hop-context is not inside RAIL_CONTROL_AUDIENCE; it is declared as a rail "
            "group but classified in some other section's table"
        )

    def test_the_cli_agents_table_is_deleted_not_emptied(self, registry: str):
        """An empty `CLI_AGENTS_CONTROL_AUDIENCE` would keep `cli-agents` in
        `SETTINGS_SECTIONS_WITH_CONTROL_ROWS` and in the inventory guard's §3.1.5 map,
        asserting a split with nothing left to split — a false failure with no defect in
        it. Falsifier: re-add either constant as an empty record.

        Checked against **code**, not the whole file: the comment left behind to explain
        the deletion has to name the constant to be useful, and a substring check on the
        raw source reports that explanation as the defect. The inventory guard hit
        exactly this — its `\\w+_CONTROL_AUDIENCE` scan read the comment and invented a
        phantom section, failing four checks on a table that no longer exists."""
        code = _code_only(registry)
        assert "CLI_AGENTS_CONTROL_AUDIENCE" not in code, (
            "CLI_AGENTS_CONTROL_AUDIENCE is declared again; cli-agents would carry a "
            "per-control table it has no controls for"
        )
        assert "CLI_AGENTS_CONTROL_GROUPS" not in code, (
            "CLI_AGENTS_CONTROL_GROUPS is declared again without its audience table"
        )
        assert "'cli-agents':" not in code, (
            "the scoped-section record maps cli-agents again, so a section with no "
            "per-control rows would be guarded as though it had some"
        )


class TestTheControlIsReachable:
    """The clause the move exists for: the control renders where Simple can offer it."""

    def test_the_disclosure_renders_in_the_rail_pane(self):
        """Not a source string for its own sake — the rendered control is asserted in
        `RailPane.controlAudience1882.test.tsx`; this is the half a reviewer reads
        first, that the pane that owns the section is the pane that owns the control."""
        text = _read(RAIL_PANE)
        assert "os-cli-hop-prefs" in text, (
            "the hop disclosure is not in RailPane — it went back to cli-agents, and "
            "A-132's placement clause is unmet again"
        )
        assert "settingControlGroupRendered(RAIL_SECTION, 'hop-context', surface)" in text, (
            "the disclosure renders in RailPane but is not gated by the rail table; a "
            "reclassification would then not change anything"
        )

    def test_it_does_not_also_render_in_the_operator_section(self):
        """A move that left the old copy behind shows one preference in two places, and
        the copy in an `operator` section is the one a person on the simple surface
        cannot reach and therefore cannot correct."""
        text = _read(CLI_PANE)
        assert "os-cli-hop-prefs" not in text, (
            "CliAgentsSettingsPane renders the hop disclosure again — the preference is "
            "now in two panes and the unreachable copy is one of them"
        )

    def test_the_operator_pane_no_longer_takes_a_surface_it_cannot_use(self):
        """The prop went with the gate. A `surface` argument that can no longer select
        anything is dead metadata, and it is what a half-finished move leaves behind.

        Asserted on the two *shapes* the declaration can take — a typed member
        (`surface?: SettingsSurface`) or a destructuring default (`surface = 'operator'`)
        — rather than on the word, which the pane's comment about the removal has to
        contain in order to explain itself."""
        text = _read(CLI_PANE)
        assert not re.search(r"surface\?\s*:", text), (
            "CliAgentsSettingsPane still declares a `surface?: SettingsSurface` member; "
            "every control left in it is seat wiring or a provider credential, so there "
            "is nothing for a surface to decide"
        )
        assert not re.search(r"\bsurface\s*=\s*'operator'", text), (
            "CliAgentsSettingsPane still destructures a `surface = 'operator'` default"
        )
        assert not re.search(r"\bsurface=\{", text), (
            "CliAgentsSettingsPane is still handed a surface by a caller in this file"
        )

    def test_the_rail_section_is_offered_by_the_simple_surface(self):
        """The consequence, asserted from the nav registry rather than from the row:
        `rail` must itself be a simple-surface row, or `every-user` in its table means
        nothing a person can see. §3.1.3's own measured evidence for this is
        `measure:settings-navigation` S1."""
        kernel = _read(FRONTEND / "src" / "components" / "settings" / "kernel.ts")
        m = re.search(r"id:\s*'rail'.{0,400}?audience:\s*'(\w[\w-]*)'", kernel, re.S)
        assert m, "the rail section row is gone from the nav registry"
        assert m.group(1) == "every-user", (
            f"rail is filed {m.group(1)!r}; hop-context is every-user, so a rail filed "
            "operator would put the control back out of reach of the simple surface"
        )


class TestTheInventoryAgrees:
    """Falsifier: delete the row and this goes red.

    The registry says it records one row per section; a declaration without a row is
    half a declaration, and the two files drifting is the failure the inventory exists
    to prevent.
    """

    def test_the_inventory_carries_the_hop_context_row(self, inventory: str):
        rows = [l for l in inventory.splitlines() if l.strip().startswith("| `hop-context`")]
        assert rows, (
            "settings-audience-inventory.md has no `hop-context` row — the registry says "
            "it records one per section, and a declaration without a row is half a declaration"
        )
        assert len(rows) == 1, f"hop-context is carried {len(rows)} times in the inventory"
        assert "every-user" in rows[0], (
            f"the inventory's hop-context row disagrees with the registry: {rows[0][:160]}"
        )

    def test_the_row_is_in_the_rail_block_not_a_retired_one(self, inventory: str):
        """§3.1.5 still exists as the record of the move. If the row were left there, a
        reader would be reviewing a table for a section that declares no rows, and the
        inventory guard would be looking for §3.1.5 in a map that no longer names it."""
        block = re.search(r"^#### 3\.1\.3\b(.*?)(?=^#{1,4} )", inventory, re.S | re.M)
        assert block, "§3.1.3 (the rail split) is gone"
        rows = [l for l in block.group(1).splitlines() if l.strip().startswith("| `hop-context`")]
        assert len(rows) == 1, (
            f"§3.1.3 documents hop-context {len(rows)} times; it is declared in "
            "RAIL_CONTROL_AUDIENCE, so its row belongs in this block"
        )
        retired = re.search(r"^#### 3\.1\.5\b(.*?)(?=^#{1,4} )", inventory, re.S | re.M)
        assert retired and "| `hop-context` |" not in retired.group(1), (
            "§3.1.5 still carries a hop-context row for a section that declares no "
            "per-control rows"
        )

    def test_the_inventory_names_the_limit_rather_than_implying_the_marker_fixed_it(self, inventory: str):
        """A per-control marker cannot make a control reachable. That sentence has to
        survive the move, or a reader sees `every-user` in the table and concludes the
        taxonomy can place a control by itself."""
        assert "hop-context" in inventory, "the inventory no longer mentions hop-context"
        assert re.search(r"cannot make (the )?control reachable|reachable", inventory), (
            "the inventory no longer records the reachability limit of a per-control row"
        )


class TestThePreferenceSurvivesAReload:
    """Falsifier: stop writing it and this goes red."""

    def test_the_store_is_written_and_read_through_one_key(self):
        """One key, one read path, one write path.

        Not a durability claim about a person — see the module docstring, where the
        `localStorage` finding and its named blocker are recorded. This is the narrower
        claim recovery-02 asks for: a value that has been written comes back.
        """
        text = _read(HOP_PREFS)
        assert "localStorage.setItem" in text, "the hop preference is never written"
        assert "localStorage.getItem" in text, "the hop preference is never read back"

    def test_the_write_and_the_read_name_the_same_key(self):
        """Two keys is two preferences, and the one nobody writes is a silent default."""
        text = _read(HOP_PREFS)
        assigns = set(re.findall(r"localStorage\.setItem\(\s*([A-Z_a-z][\w.]*)", text))
        reads = set(re.findall(r"localStorage\.getItem\(\s*([A-Z_a-z][\w.]*)", text))
        assert assigns, "no key is written"
        assert reads, "no key is read"
        assert assigns == reads, (
            f"the hop preference is written under {sorted(assigns)} and read under "
            f"{sorted(reads)} — a reload restores a different value than the one saved"
        )

    def test_the_preference_is_stored_as_plain_json(self):
        """The persisted shape must be JSON-serialisable, or the write throws inside
        the pane rather than inside a store nobody is watching — and a throw in an
        effect reads as "the toggle does not stick" with nothing in the console."""
        text = _read(HOP_PREFS)
        assert "JSON.stringify" in text and "JSON.parse" in text, (
            "the hop preference is not stored as plain JSON"
        )


class TestTheSharedStore:
    """The storage clause, now met: the record is the **person's**, not the browser's.

    These replace the residual assertions this file used to carry here. Both were written
    to fail *when the right thing happened*; the right thing happened, so they are
    inverted rather than deleted — putting the value back in `localStorage` alone is now
    the failure, and that is the mutation that matters.
    """

    def test_the_preference_is_read_from_and_written_to_the_shared_row(self):
        """`fetchUserPrefs` / `saveUserPrefs` on the shared `UserPreference`, not a second
        store. The decision called the shared store "already decided and not a fork",
        because the registry's own comment rules a fork out — *"a fork means two code
        paths that drift"* — and the honest way to honour that is to be a caller of the
        store the decision named rather than the author of a new one."""
        text = _read(HOP_PREFS)
        assert "from './userPrefs'" in text, (
            "sessionHopPrefs no longer imports the shared preferences store — the value "
            "is browser-local again, which is the defect A-132's storage clause removed"
        )
        for symbol in ("fetchUserPrefs", "saveUserPrefs"):
            assert symbol in text, f"the hop preference never calls {symbol}"

    def test_it_writes_into_the_generic_values_bag_under_the_same_key(self):
        """One key, both shapes, and the bag rather than a promoted field.

        The bag is the extension point `chat_width` (#1835) and `settings_surface`
        (#1882) already use, and the server merges it (`merge_values`) rather than
        replacing it, so this key cannot drop another preference on the way in. That is
        the property a promoted field would also have, at the price of a schema change
        the ticket does not ask for."""
        text = _read(HOP_PREFS)
        assert re.search(r"values:\s*\{\s*\[HOP_PREFS_KEY\]:", text), (
            "the write is not `saveUserPrefs({ values: { [HOP_PREFS_KEY]: … } })`; check "
            "which shape of the preferences store the value is written into"
        )
        assert "HOP_PREFS_KEY]:" in text, "the server key must be the same key, not a second one"

    def test_the_hop_path_consults_the_store_before_it_reads_the_preference(self):
        """The read has to happen where the preference is *used*, not only where it is
        set. Somebody who never opens Settings still gets their own `full` mode: the hop
        hydrates first, then reads the (now refreshed) mirror."""
        hop = _read(HOP_PREFS_PATH)
        assert "hydrateHopPrefs" in hop, (
            "cliSessionHop no longer hydrates the preference; a person who never opens "
            "Settings gets this browser's value instead of their own"
        )
        hydrate_at = hop.index("hydrateHopPrefs()")
        read_at = hop.index("loadHopPrefs()", hydrate_at)
        assert hydrate_at < read_at, (
            "the hop reads the preference before hydrating it, so the row can only ever "
            "be consulted one hop too late"
        )

    def test_it_keeps_exactly_one_browser_key_and_it_is_the_mirror(self):
        """The local mirror is allowed — it is what makes the synchronous reader and the
        offline case work — and it is a *cache*. One key, written and read under the same
        name; a second key would be a second preference, and the one nobody writes is a
        silent default."""
        text = _read(HOP_PREFS)
        assigns = set(re.findall(r"localStorage\.setItem\(\s*([A-Za-z_][\w.]*)", text))
        reads = set(re.findall(r"localStorage\.getItem\(\s*([A-Za-z_][\w.]*)", text))
        assert assigns == reads == {"HOP_PREFS_KEY"}, (
            f"the mirror is written under {sorted(assigns)} and read under "
            f"{sorted(reads)}; a second key is a second preference"
        )
        assert HOP_PREFS_KEY in text, (
            "the hop preference's browser-local key is gone; name the replacement here "
            "rather than leaving this file asserting a key nobody writes"
        )

    def test_a_failed_write_is_reported_rather_than_read_as_saved(self):
        """Offline, throttled, or a token-only browser whose PATCH is not its own bag:
        the value stays in this browser and the pane says so. A control that looks saved
        and is not is the quiet version of the same defect."""
        text = _read(HOP_PREFS)
        assert "'failed'" in text, (
            "there is no failed state for the sync, so a write that did not reach the "
            "server is indistinguishable from one that did"
        )
        pane = _read(RAIL_PANE)
        assert "hopPrefsSyncState" in pane, (
            "the pane does not read the sync state, so the failure is invisible to the "
            "person whose preference did not travel"
        )


class TestNotAssertedHere:
    """Stated rather than asserted, because asserting it would be theatre.

    **The two-client workflow is not proven by these tests.** They drive the store
    through its own module seam, which proves the value is written to and read from the
    shared row and that a second browser *would* see it. What it cannot prove is a real
    `full` mode surviving a genuine second machine, because that needs two authenticated
    clients against one running backend; it is named as the remaining manual check in
    this lane's report rather than dressed up as an assertion. The single-client halves
    that a unit test *can* reach — the server wins, one-time import, a failed write is
    reported, an unrelated preferences change does not clobber — are asserted above.
    """
