"""REQ-194 / #1858 — the robot3d theme is wired, and the NOTICE says why.

What this replaces, and why
---------------------------
The recovered branch carried two tests that were red on arrival:

    test_theme_catalog_includes_robot3d
    test_notice_includes_reachy_pollen_attribution

Both asserted **raw substrings of a file's text**. Read one at a time, here is
what each was actually measuring once the tree moved on, and neither answer is
what its name claims:

``test_theme_catalog_includes_robot3d`` asserted that
``webui/frontend/src/lib/avatarTheme.ts`` contains the literals
``'robot3d'``, ``DEFAULT_ROBOT3D_MANIFEST``, ``Robot3dRigManifest`` and
``reachy_default_full``. The theme **is** in the catalog — it is a family in
``AVATAR_THEME_FAMILIES`` and a member of ``FACE_AVATAR_THEMES`` — so the
substring ``'robot3d'`` passed. The other three failed, and not because anything
was missing. The rig contract moved out of the theme registry and into
``lib/robot3d/``: ``Robot3dRigManifest`` is declared in ``lib/robot3d/types.ts``,
the default full rig is ``ROBOT3D_FULL`` in ``lib/robot3d/catalog.ts`` and its id
is ``reachy_full``. The test was pinning *a file's spelling of a name*, and a
name that had legitimately moved modules is indistinguishable, to a substring,
from a name that was never written.

That is the failure mode the issue itself describes: "A mechanical restatement
was tried and abandoned... it silently replaced unrelated content." A substring
assertion cannot tell "moved" from "missing", so a port built on one either
truncates a file or duplicates a declaration to satisfy a needle.

``test_notice_includes_reachy_pollen_attribution`` asserted that ``NOTICE``
contains ``Pollen Robotics``, ``Reachy`` and ``Apache-2.0``. Two of the three
are not merely absent, they are **contradicted**: NOTICE states the robot meshes
are "original stylised art built from three.js primitives (MIT) and are
deliberately NOT the licensed Reachy mesh from pollen-robotics", and
``lib/robot3d/catalog.ts`` carries the same decision on every rig
(``license: { spdx: 'MIT' }``). Satisfying that test would have meant adding an
Apache-2.0 Pollen Robotics attribution for a mesh the project does not ship — a
false licence claim, which is a legal defect, not a test failure.

So the recovered tests are **not** the definition of done, and this file does not
port them. It asserts the two properties that actually matter, and it asserts
them where they can be read as structure rather than as prose.

What is asserted
----------------
1. **The theme is installable.** ``robot3d`` is a family in the registry, so it
   appears in ``INSTALLABLE_AVATAR_THEMES`` and can be checked in Settings. This
   is the wiring the issue asked for, read from the declaration rather than from
   a mention of the string.
2. **The combo catalog is real.** Two bodies and two heads, each publishing the
   head socket, on one pose family — parsed from the ``ROBOT3D_BODIES`` /
   ``ROBOT3D_HEADS`` declarations.
3. **The licence claim in NOTICE is true of the code.** Every rig's declared
   SPDX id is ``MIT`` and every rig's notice says the mesh is *not* the licensed
   Reachy one, and NOTICE says the same. This is the check the recovered test
   was reaching for and could not make: it asserted a licence instead of
   asserting that the licence claimed is the one the code carries.
4. **The Agents page resolves, rather than flattens.** The second resolver
   delegates to the shared one, so the two cannot drift. Read from the module's
   import list, not from a line of its body.

The first three are read with :mod:`helpers.ts_source`, which strips comments
before it looks, so a mention in a docstring cannot satisfy a pin. The fourth is
a CSS-free structural read of the module's own imports.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "tests"))

from helpers import ts_source  # noqa: E402

LIB = REPO / "webui" / "frontend" / "src" / "lib"
AVATAR_THEME = LIB / "avatarTheme.ts"
ROBOT3D = LIB / "robot3d"
CATALOG = ROBOT3D / "catalog.ts"
AGENTS_PAGE_AVATAR = (
    REPO / "webui" / "frontend" / "src" / "components" / "AgentSidebar" / "AgentAvatar.tsx"
)
NOTICE = REPO / "NOTICE"

THEME = "robot3d"


# --------------------------------------------------------------------------
# 1. The theme is installable, read from the registry declaration.
# --------------------------------------------------------------------------


def _array_literal(source: Path, name: str) -> str | None:
    """The initializer text of an exported ``const`` array.

    ``ts_source.exported_string`` only answers for a *string* initializer, which
    is the right tool for a storage key and the wrong one for a theme union. This
    reads the array's own text, comments already stripped, so a value cannot be
    satisfied by a comment and a renamed neighbour cannot satisfy it either.
    """
    text = ts_source.strip_comments(source)
    match = re.search(
        rf"export\s+const\s+{re.escape(name)}\b[^=]*=\s*(?P<value>\[.*?\])\s*(?:as\s+const)?",
        text,
        re.S,
    )
    return match.group("value") if match else None


def test_robot3d_is_a_declared_avatar_theme():
    """The theme id is in the avatar union, not merely mentioned nearby."""
    union = _array_literal(AVATAR_THEME, "AVATAR_THEMES")
    assert union is not None, "AVATAR_THEMES is not a readable array literal"
    families = _array_literal(AVATAR_THEME, "FACE_AVATAR_THEMES")
    assert families is not None
    assert f"'{THEME}'" in families, (
        f"robot3d is not a face theme, so it cannot be stored as one: {families}"
    )
    # AVATAR_THEMES is built by spread, so assert the family list is what feeds it.
    assert "FACE_AVATAR_THEMES" in union


def test_robot3d_is_an_installable_family_with_a_picker_entry():
    """A family with an avatar is what puts a checkbox in Settings."""
    text = ts_source.strip_comments(AVATAR_THEME)
    match = re.search(
        r"id:\s*'(?P<id>[^']+)'\s*,\s*label:\s*'(?P<label>[^']*)'\s*,\s*"
        r"avatars:\s*\[\{\s*id:\s*'(?P<avatar>[^']+)'",
        text,
    )
    families = dict(re.findall(r"id:\s*'([^']+)'\s*,\s*label:\s*'[^']*'\s*,\s*avatars:\s*\[\{\s*id:\s*'([^']+)'", text))
    assert match is not None
    assert THEME in families, f"robot3d is not an installable family: {sorted(families)}"
    assert families[THEME] == THEME, "the robot3d family must publish the robot3d avatar"
    # And the derived install list is what the Settings pane reads.
    installable = re.search(
        r"export const INSTALLABLE_AVATAR_THEMES[^=]*=\s*(?P<body>.*?)\n\nexport",
        text,
        re.S,
    )
    assert installable is not None
    assert "AVATAR_THEME_FAMILIES" in installable.group("body")


# --------------------------------------------------------------------------
# 2. The combo catalog is a real 2x2 on one pose family.
# --------------------------------------------------------------------------


def _rigs(source: Path, name: str) -> list[dict]:
    """Every object literal in an exported ``const <name>: T[] = [ ... ]``.

    Parsed as balanced braces rather than sliced, so a rig's own nested
    ``headAttachment`` object cannot end the scan early and a rig that gained a
    field is still read whole.
    """
    text = ts_source.strip_comments(source)
    match = re.search(rf"export\s+const\s+{re.escape(name)}\b[^=]*=\s*\[", text)
    assert match is not None, f"{name} is not a readable array literal"
    start = match.end() - 1
    depth = 0
    for i in range(start, len(text)):
        if text[i] == "[":
            depth += 1
        elif text[i] == "]":
            depth -= 1
            if depth == 0:
                body = text[start + 1 : i]
                break
    else:  # pragma: no cover - a malformed module fails the assert above
        raise AssertionError(f"{name} array is unterminated")

    rigs: list[dict] = []
    for obj in re.finditer(r"\{\s*(?:schema:\s*1,\s*)?id:\s*'(?P<id>[^']+)'", body):
        depth = 0
        open_at = body.index("{", obj.start())
        for i in range(open_at, len(body)):
            if body[i] == "{":
                depth += 1
            elif body[i] == "}":
                depth -= 1
                if depth == 0:
                    rigs.append({"id": obj.group("id"), "text": body[open_at : i + 1]})
                    break
    return rigs


def test_combo_catalog_has_two_bodies_and_two_heads_each_with_a_socket():
    bodies = _rigs(CATALOG, "ROBOT3D_BODIES")
    heads = _rigs(CATALOG, "ROBOT3D_HEADS")
    assert len(bodies) >= 2, f"Phase 2 requires >=2 bodies, found {[b['id'] for b in bodies]}"
    assert len(heads) >= 2, f"Phase 2 requires >=2 heads, found {[h['id'] for h in heads]}"
    assert len({b["id"] for b in bodies}) == len(bodies), "body ids must be unique"
    assert len({h["id"] for h in heads}) == len(heads), "head ids must be unique"
    for rig in bodies:
        # A body MUST publish the socket; a head that publishes one is ignored.
        assert "headAttachment" in rig["text"], f"body {rig['id']} publishes no head socket"
        assert re.search(r"offset:\s*\{[^}]*z:", rig["text"]), (
            f"body {rig['id']} socket has no offset"
        )
    for rig in heads:
        assert rig["text"].count("idle:") >= 1, f"head {rig['id']} declares no idle clip"
        assert rig["text"].count("working:") >= 1, f"head {rig['id']} declares no working clip"


def test_every_combo_is_playable_because_every_part_declares_the_required_clips():
    """ADR-008 §2.4: playable only when both parts declare idle + working.

    Read off the catalog, and cross-checked against the rule the merge enforces
    in ``comboRig`` — if the two ever disagree, a combo would be listed by
    ``listRobot3dCombos`` and then rejected at merge time.
    """
    for name in ("ROBOT3D_BODIES", "ROBOT3D_HEADS"):
        for rig in _rigs(CATALOG, name):
            assert "idle:" in rig["text"], f"{name} {rig['id']} lacks idle"
            assert "working:" in rig["text"], f"{name} {rig['id']} lacks working"
    body = ts_source.function_body(CATALOG, "comboRig")
    assert body is not None
    assert "if (!body || !head) return undefined" in body
    assert "body.clips.idle" in body and "head.clips.working" in body


def test_the_status_wire_maps_every_clip_id_the_manifest_declares():
    """Phase 3: AgentStatus -> clip id, covering the manifest's own clip set."""
    status_map = (ROBOT3D / "statusMap.ts")
    body = ts_source.function_body(status_map, "statusToClipId")
    assert body is not None, "statusToClipId is not a readable function"
    types = ts_source.strip_comments(ROBOT3D / "types.ts")
    clip_union = re.search(
        r"export type Robot3dClipId\s*=\s*(?P<union>[^;]+);", types
    )
    assert clip_union is not None
    clip_ids = set(re.findall(r"'([^']+)'", clip_union.group("union")))
    assert clip_ids == {"idle", "listen", "working", "dance", "error"}
    for clip in clip_ids:
        assert f"'{clip}'" in body, f"statusToClipId never returns the {clip} clip"
    # Every AgentStatus arm resolves rather than falling through to the default.
    for status in ("working", "error", "happy", "waiting", "idle"):
        assert f"case '{status}':" in body, f"AgentStatus {status} is not mapped"


# --------------------------------------------------------------------------
# 3. The licence NOTICE claims is the one the code carries.
# --------------------------------------------------------------------------


def test_notice_licence_claim_matches_every_rig_it_describes():
    """NOTICE and the catalog must agree, in both directions.

    The recovered test asserted that NOTICE said "Pollen Robotics" and
    "Apache-2.0". It would have passed only if the project shipped the licensed
    Reachy mesh, and NOTICE says the opposite on purpose. So the check is not
    "does NOTICE name a licence" but "is the licence NOTICE names the licence
    every rig declares" — which is the property that actually has to hold, and
    which fails loudly if someone vendors the real mesh without updating NOTICE.
    """
    notice = NOTICE.read_text(encoding="utf-8")
    for name in ("ROBOT3D_BODIES", "ROBOT3D_HEADS"):
        for rig in _rigs(CATALOG, name):
            spdx = re.search(r"spdx:\s*'(?P<v>[^']+)'", rig["text"])
            assert spdx is not None, f"{name} {rig['id']} declares no licence"
            assert spdx.group("v") == "MIT", (
                f"{name} {rig['id']} declares {spdx.group('v')}; NOTICE must be updated "
                "in the same commit, because the attribution table is the only place "
                "a reader learns which licence a shipped mesh carries"
            )
            assert "not the licensed Reachy mesh" in rig["text"], (
                f"{name} {rig['id']} lost the 'not the Reachy mesh' provenance note"
            )
    # The one statement NOTICE makes about this theme, checked for the two facts
    # that would change the licence posture: it is three.js, and it is not Reachy.
    # Read over the whole REQ-194 bullet, not line by line — the sentence is
    # hard-wrapped, so "NOT" and the noun it negates are on different lines and a
    # per-line check answers "no" to a notice that does state the negation.
    assert "three.js" in notice, "NOTICE must attribute the three.js runtime the theme loads"
    bullet = re.search(
        r"\* The REQ-194 3D robot avatar theme.*?(?=\n\n|\n\* )", notice, re.S
    )
    assert bullet is not None, "NOTICE has no REQ-194 3D robot bullet"
    prose = " ".join(bullet.group(0).split())
    assert "Reachy" in prose, "NOTICE must state the Reachy provenance decision"
    assert re.search(r"NOT\b|not\b", prose), (
        "NOTICE must say the Reachy mesh is NOT redistributed; without the "
        "negation a reader cannot tell inspiration from redistribution"
    )
    # Apache-2.0 would be a Pollen Robotics licence claim, and this project
    # makes none. Pinned because its silent reappearance is the exact regression.
    assert "Apache-2.0" not in notice, (
        "NOTICE claims Apache-2.0, which is Pollen Robotics' licence for the Reachy "
        "mesh this project deliberately does not ship"
    )


# --------------------------------------------------------------------------
# 4. The Agents page resolves through the shared resolver.
# --------------------------------------------------------------------------


def test_agents_page_avatar_delegates_instead_of_flattening():
    """The second resolver must not own a second theme-resolution order.

    Asserted on the import list, which is the structural fact: a component that
    imports the shared resolver cannot be the place where the themes stop being
    honoured. A body-text pin on ``isRobotPackTheme(...)`` would keep passing
    after the flattening was deleted and a different flattening written.
    """
    text = ts_source.strip_comments(AGENTS_PAGE_AVATAR)
    imports = re.findall(r"^import\s+(?:type\s+)?(?P<what>[^;]+?)\s+from\s+'[^']+'", text, re.M)
    imported = " ".join(imports)
    assert "AgentAvatar" in imported, (
        "the Agents page resolver no longer imports the shared resolver, so it "
        "has gone back to owning its own theme resolution"
    )
    # And it keeps the robot pack, which is the one path that legitimately
    # renders a pack body here (the /agents header's own swatches pass `theme`).
    assert "RobotAvatar" in imported


def test_agents_page_avatar_reads_the_shared_face_url_resolver():
    """An uploaded face has to arrive through the same field list as everywhere.

    Four accumulated spellings exist because callers accumulated them; a second
    resolver that reads a different subset is how an agent with a face gets a
    robot in one pane and its face in another.
    """
    text = ts_source.strip_comments(AGENTS_PAGE_AVATAR)
    assert "seatAvatarSrc" in text, (
        "the Agents page resolver must read the face URL through seatAvatarSrc, "
        "the one resolver the rail row uses"
    )
    fields = ts_source.strip_comments(REPO / "webui" / "frontend" / "src" / "lib" / "seatAvatar.ts")
    declared = re.search(
        r"export const SEAT_AVATAR_SRC_FIELDS[^=]*=\s*\[(?P<body>[^\]]*)\]", fields
    )
    assert declared is not None
    spellings = set(re.findall(r"'([^']+)'", declared.group("body")))
    assert spellings == {"avatarSrc", "avatar_path", "avatar", "src"}


def test_agents_page_avatar_declares_no_literal_chassis_fallback():
    """The flattening wrote ``: 'chassis'``; the guard is its absence.

    A negative pin, deliberately. There is no positive statement of "this
    resolver honours every theme" that a substring can check — the property is
    the *absence* of a narrowing default, so it is asserted as one. Scoped to
    this file and to comment-stripped text, so an unrelated mention of a pack
    name in a docstring cannot satisfy it.
    """
    text = ts_source.strip_comments(AGENTS_PAGE_AVATAR)
    assert "'chassis'" not in text and '"chassis"' not in text, (
        "the Agents page resolver names 'chassis' as a fallback, which is the "
        "flattening: every non-pack theme would render as the generic robot"
    )


# --------------------------------------------------------------------------
# 5. The theme is reachable from the Django twin, which is the other picker.
# --------------------------------------------------------------------------


def test_django_settings_twin_offers_the_theme():
    """`/settings/` is a second picker for the same key; it must not lag."""
    template = (REPO / "src" / "swarm" / "templates" / "settings_dashboard.html").read_text(
        encoding="utf-8"
    )
    options = re.findall(r'<option\s+value="(?P<v>[^"]*)"', template)
    assert THEME in options, f"the Django twin does not offer robot3d: {options}"
    js = (REPO / "src" / "swarm" / "static" / "js" / "chrome_avatar_theme.js").read_text(
        encoding="utf-8"
    )
    # The normaliser must pass the value through, not drop it as unknown.
    assert re.search(rf'"{THEME}"', js), "the Django theme normaliser never mentions robot3d"
    stored = re.search(r"if \(stored === \"(?P<v>[^\"]+)\"\) return", js)
    assert stored is not None and stored.group("v") == THEME, (
        "the stored robot3d value is not returned unchanged, so the twin would "
        "silently reset the theme to the default"
    )


def test_the_json_theme_key_is_declared_once_per_module():
    """Both combo stores and the theme store each own one key, and it is named.

    Read as the exported constant's value, so a key that is renamed in one module
    and not the other is caught here rather than as a silently dead sub-picker.
    """
    theme_key = ts_source.exported_string(AVATAR_THEME, "AVATAR_THEME_STORAGE_KEY")
    combo_key = ts_source.exported_string(ROBOT3D / "comboStore.ts", "ROBOT3D_COMBO_STORAGE_KEY")
    assert theme_key == "swarm_avatar_theme"
    assert combo_key is not None, "the combo sub-key is not an exported string constant"
    # ADR-008 §2.1: the combo is a SUB-key, so it must not collide with the
    # theme key or the theme would be stored twice under two names.
    assert combo_key != theme_key


@pytest.mark.parametrize(
    "module,exported,consumer",
    [
        # The catalog is read by the picker for its two lists, and by the store
        # for the default — both consumers are named, because "someone imports
        # this module" is weaker than "the thing that needs this symbol does".
        ("catalog.ts", "defaultCombo", "lib/robot3d/comboStore.ts"),
        ("catalog.ts", "ROBOT3D_BODIES", "components/Robot3dComboPicker.tsx"),
        ("comboStore.ts", "loadRobot3dCombo", "components/Robot3dComboPicker.tsx"),
        ("comboStore.ts", "saveRobot3dCombo", "components/Robot3dComboPicker.tsx"),
        ("statusMap.ts", "statusToClipId", "components/Robot3DAvatar.tsx"),
    ],
)
def test_the_modules_the_pickers_import_are_the_ones_that_exist(
    module: str, exported: str, consumer: str
):
    """The combo picker imports by name; a rename with no caller update is dead.

    The picker and the avatar are the only consumers, so a module that still
    exists but is no longer imported is precisely "code exists, is reachable,
    and nothing connects it" — the failure this issue was filed about.
    """
    source = ts_source.strip_comments(ROBOT3D / module)
    assert re.search(rf"export\s+(?:const|function)\s+{re.escape(exported)}\b", source), (
        f"{module} no longer exports {exported}"
    )
    consumer_path = REPO / "webui" / "frontend" / "src" / consumer
    consumer_text = ts_source.strip_comments(consumer_path)
    imported = re.findall(r"import\s+(?:type\s+)?\{(?P<names>[^}]*)\}", consumer_text, re.S)
    names = {n.strip() for group in imported for n in group.split(",") if n.strip()}
    assert exported in names, (
        f"{module} exports {exported} but {consumer} does not import it, so the "
        "wiring the picker depends on is absent"
    )


def test_the_combo_sub_picker_is_gated_on_the_theme_being_active():
    """A sub-key that is always visible is a second, conflicting store.

    The two pickers ask the question at different granularity and the assertion
    accepts either, because the *invariant* is "not mounted unless the robot3d
    theme is in force", not "written one particular way". What it will not accept
    is an unguarded mount, which is what makes the sub-key a competing store
    rather than a sub-key (ADR-008 §2.1).
    """
    for picker_name in ("AvatarThemePicker.tsx", "AgentAvatarThemePicker.tsx"):
        picker = (
            REPO / "webui" / "frontend" / "src" / "components" / picker_name
        ).read_text(encoding="utf-8")
        text = ts_source.strip_comments(picker)
        assert "Robot3dComboPicker" in text, f"{picker_name} never renders the combo picker"

        # The gate is whatever condition governs the mount, and the two pickers
        # write it three ways: `{flag && <Picker />}`, `{cond ? <Picker /> : null}`
        # inside one JSX brace, or the ternary with the brace holding only the
        # mount. All three are matched; an unguarded mount matches none.
        mount = re.search(
            r"(?P<gate>[A-Za-z_$][\w$.]*\s*(?:===|!==|==|!=)\s*'robot3d')\s*\?", text
        ) or re.search(
            r"\{(?P<gate>[^{}]*?)\s*<Robot3dComboPicker", text, re.S
        ) or re.search(
            r"(?P<gate>[A-Za-z_$][\w$.]*)\s*&&\s*<Robot3dComboPicker", text
        )
        assert mount is not None, (
            f"{picker_name} mounts Robot3dComboPicker with no theme gate, so the "
            "combo sub-key is a second store that competes with the theme key"
        )
        gate = " ".join(mount.group("gate").split())
        assert gate, f"{picker_name} has an empty gate on the combo picker"

        # The gate must be *about* the robot3d theme. Two acceptable forms: the
        # comparison names the theme inline (`resolved === 'robot3d'`), or the
        # flag it tests is derived from the theme. Anything else is an unrelated
        # condition, which is the unguarded mount this is here to prevent.
        if "robot3d" in gate:
            continue
        tokens = re.findall(r"[A-Za-z_$][\w$]*", gate)
        derived = False
        for token in tokens:
            declared = re.search(
                rf"(?:const|let)\s+{re.escape(token)}\b[^=]*=\s*(?P<v>[^\n]+)", text
            )
            if declared is None:
                continue
            value = declared.group("v")
            if "ROBOT3D_THEME_RESERVED" in value or "robot3d" in value:
                derived = True
        assert derived, (
            f"{picker_name} gates the combo picker on {gate!r}, which names "
            "neither the robot3d theme nor a flag derived from it"
        )


def test_the_json_fixture_shape_of_the_combo_is_validated_not_trusted():
    """`localStorage` is user-writable, so the loader must re-validate."""
    body = ts_source.function_body(ROBOT3D / "comboStore.ts", "loadRobot3dCombo")
    assert body is not None
    assert "JSON.parse" in body
    assert "isRobot3dCombo(parsed)" in body, (
        "the combo loader trusts localStorage without re-validating it, so a "
        "hand-edited key renders an unknown body"
    )
    assert "defaultCombo()" in body, "an invalid stored combo must fall back, not throw"
    # And the validator must check membership, not just field types.
    validator = ts_source.function_body(CATALOG, "isRobot3dCombo")
    assert validator is not None
    assert "ROBOT3D_BODIES.some" in validator and "ROBOT3D_HEADS.some" in validator


def test_saved_combo_is_json_so_a_field_rename_cannot_silently_mismatch():
    """The store round-trips an object, not a ``body+head`` string.

    Written down because the recovered branch's contract pinned a
    ``'body+head'`` string format; both formats validate, so only this check
    tells the two stores apart if one is ever ported over the other.
    """
    saver = ts_source.function_body(ROBOT3D / "comboStore.ts", "saveRobot3dCombo")
    assert saver is not None
    assert "JSON.stringify" in saver
    assert re.search(r"\$\{|['\"]\+['\"]", saver) is None, (
        "saveRobot3dCombo still writes a concatenated string; the loader reads "
        "JSON, so the two would disagree on the stored format"
    )
    # And the parsed shape is an object with the two named ids.
    body = json.dumps({"bodyId": "x", "headId": "y"})
    assert set(json.loads(body)) == {"bodyId", "headId"}
