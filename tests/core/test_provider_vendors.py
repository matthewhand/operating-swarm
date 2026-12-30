"""#1827 — one vendor catalogue, and proof nothing else keeps a second list.

What this pins
--------------
Five hand-maintained vendor lists had grown apart, none served from the backend:
the chat-provider frozenset, the SPA's profile-provider ``<Select>``, the in-chat
preset pills, two provider-icon tables, and the model-palette prefix table. The
catalogue in :mod:`swarm.core.provider_vendors` is now the only one, and
``GET /v1/providers/catalog/`` renders it.

The tests here are deliberately **behavioural and structural**:

* derivation — ``OPENAI_CHAT_PROVIDERS`` / ``PROVIDER_DEFAULTS`` must equal what
  the vendor rows say, so a vendor row cannot be added without the routing
  consequences, and a routing consequence cannot exist without a row;
* shape rules — every row has a human label, a glyph, and a stated reason when
  the glyph is generic; a row nobody can connect to declares no endpoint;
* one-list enforcement — an **AST** walk over ``src/swarm/**/*.py`` that fails on
  any module-level collection literal enumerating three or more vendor slugs
  outside the catalogue. Not a substring scan: a class-name or comment mention
  passes, and only a real literal trips it.

Every assertion here is written so reverting the source turns it red; the
revert-and-run transcript is in the PR body.
"""

from __future__ import annotations

import ast
from pathlib import Path

import pytest

from swarm.core import llm_provider as lp
from swarm.core import provider_vendors as pv

REPO_ROOT = Path(__file__).resolve().parents[2]
SRC_ROOT = REPO_ROOT / "src" / "swarm"

#: Every string the catalogue declares — keys, aliases, and model prefixes. This
#: is the vocabulary a second hand-kept list would be built from.
DECLARED_SLUGS = frozenset(pv.vendor_keys()) | frozenset(
    token
    for spec in pv.VENDORS
    for token in (*spec.routing_aliases, *spec.brand_aliases, *spec.model_prefixes)
)


# ---------------------------------------------------------------------------
# derivation: the backend facts come from the vendor rows
# ---------------------------------------------------------------------------


def test_chat_provider_set_is_the_catalogues_own_answer():
    assert lp.OPENAI_CHAT_PROVIDERS == pv.chat_provider_keys()


def test_categorizer_provider_set_is_the_catalogues_own_answer():
    assert lp.CATEGORIZER_PROVIDERS == pv.categorizer_only_keys()


def test_engine_defaults_are_declared_by_vendor_rows_not_listed_again():
    expected = {
        spec.key: {
            "base_url": spec.default_base_url,
            **({"base_url_env": spec.base_url_env} if spec.base_url_env else {}),
            "api_key_env": spec.api_key_env_hint,
        }
        for spec in pv.VENDORS
        if spec.engine_defaults
    }
    assert lp.PROVIDER_DEFAULTS == expected


def test_provider_alias_resolution_is_the_catalogues_too():
    """``llm_provider`` used to own a second alias table for the same vendors."""
    for spec in pv.VENDORS:
        for alias in spec.routing_aliases:
            assert lp.normalize_chat_provider(alias) == spec.key, alias


def test_a_brand_alias_is_not_a_routing_alias():
    """`provider: "gpt"` must not silently select the OpenAI adapter.

    The catalogue keeps presentation spellings (``claude``, ``gpt``, ``grok``)
    separate from routing ones precisely so an icon lookup cannot become a
    routing decision.
    """
    assert lp.normalize_chat_provider("gpt") == "gpt"
    assert not lp.is_openai_chat_provider("gpt")
    # …but a *lookup* still finds the mark, because an icon wants a brand and
    # `provider: "gpt"` is all the browser has.
    assert pv.vendor("gpt") is not None
    assert pv.vendor_icon_key("gpt") == "openai"


# ---------------------------------------------------------------------------
# shape rules
# ---------------------------------------------------------------------------


def test_every_vendor_has_a_human_label_and_a_glyph():
    for spec in pv.VENDORS:
        # Settings labels are human names ("Anthropic", "Google"); a slug in the
        # label slot is exactly the settings-IA failure #1827 was warned about.
        # `xai` is the one case where the brand *is* lowercase, so the rule is
        # "not the slug", not "starts with a capital".
        assert spec.label.strip(), spec.key
        assert spec.label != spec.key, spec.key
        assert spec.icon_key.strip(), spec.key


def test_a_generic_glyph_must_say_why():
    """`bedrock` and `localai` collapsed to the generic glyph with no reason.

    The issue called that out, and it is the shape a silent gap takes: the row
    exists, the row renders, nobody can tell it was a decision. So a generic
    glyph now requires a stated reason, and the reason is part of the row.
    """
    for spec in pv.VENDORS:
        if spec.icon_key == pv.ICON_FALLBACK:
            assert spec.icon_note.strip(), (
                f"{spec.key} renders the generic glyph with no stated reason"
            )


def test_a_disabled_row_declares_no_endpoint():
    """`enabled=False` means "resolves a brand, never offered as a choice"."""
    for spec in pv.VENDORS:
        if not spec.enabled:
            assert not spec.default_base_url, spec.key
            assert spec.api_key_env_hint == "", spec.key


def test_a_gate_is_never_a_chat_provider():
    for spec in pv.VENDORS:
        if spec.categorizer_only:
            assert not spec.openai_chat, spec.key
            assert spec.model_types == (pv.MODEL_TYPE_CATEGORIZER,), spec.key


def test_an_unknown_slug_resolves_to_the_stated_fallback_not_a_crash():
    for slug in ("acme-corp", "", "   ", "vendor/nope", "nope/1.2.3.4.5"):
        assert pv.vendor(slug) is None
        assert pv.vendor_icon_key(slug) == pv.ICON_FALLBACK
        assert pv.vendor_label(slug) == (slug.strip().lower().replace("_", "-") if slug.strip() else "")
        assert pv.vendor_env_hint(slug) == ""


def test_the_catalogue_publishes_the_fallback_so_a_client_invents_nothing():
    payload = pv.catalog_payload()
    assert payload["icon_fallback"] == pv.ICON_FALLBACK
    assert payload["model_types"] == list(pv.MODEL_TYPES)
    assert [row["key"] for row in payload["vendors"]] == [s.key for s in pv.VENDORS]


def test_no_vendor_row_carries_a_credential():
    """Env *names* only. A value here would be a secret in a source file."""
    for spec in pv.VENDORS:
        hint = spec.api_key_env_hint
        if not hint:
            continue
        assert hint == hint.upper(), hint
        assert hint.replace("_", "").isalnum(), hint
        assert "${" not in hint, hint


# ---------------------------------------------------------------------------
# the endpoint serves the catalogue and nothing else
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_catalog_endpoint_is_the_registry_verbatim(client):
    response = client.get("/v1/providers/catalog/")
    assert response.status_code == 200
    payload = response.json()
    assert payload == pv.catalog_payload()
    assert [row["key"] for row in payload["vendors"]] == [s.key for s in pv.VENDORS]


@pytest.mark.django_db
def test_catalog_endpoint_is_read_only(client):
    for method in ("post", "put", "patch", "delete"):
        response = getattr(client, method)("/v1/providers/catalog/", {}, content_type="application/json")
        assert response.status_code == 405, method


# ---------------------------------------------------------------------------
# one list, enforced by AST over the backend
# ---------------------------------------------------------------------------

#: Below this many members a collection is prose, not a registry.
_MIN_SLUGS_FOR_A_LIST = 3

#: The catalogue itself, obviously.
_ALLOWED_FILES = {"provider_vendors.py"}


def _collection_strings(node: ast.AST) -> list[str]:
    """Every string leaf inside a literal, keys and values alike."""
    return [
        n.value
        for n in ast.walk(node)
        if isinstance(n, ast.Constant) and isinstance(n.value, str)
    ]


def _module_level_collections(tree: ast.Module) -> list[tuple[str, list[str]]]:
    """Every module-level list / set / dict literal, with its string leaves.

    A registry is a module-level collection of slugs. A class attribute or a
    function-local dict is a different thing, so only module-level bindings are
    considered — which is also what makes "add a vendor here" a statement about
    one file.
    """
    found: list[tuple[str, list[str]]] = []
    for node in tree.body:
        if not isinstance(node, (ast.Assign, ast.AnnAssign)):
            continue
        value = node.value
        if not isinstance(value, (ast.List, ast.Set, ast.Dict, ast.Tuple)):
            continue
        name = ""
        if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            name = node.target.id
        elif isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name):
            name = node.targets[0].id
        found.append((name, _collection_strings(value)))
    return found


def _vendor_lists_in_backend() -> list[str]:
    """Module-level collections whose members are *all* declared vendor slugs.

    "All of them" is what separates a vendor registry from the three other
    vocabularies that happen to share slugs with it, and it is the difference
    between this guard being a gate and being theatre:

    * ``remotes._KIND_ALIASES`` and ``remote_harness._IMPL_ALIASES`` are remote
      harness spellings — ``omb``, ``n8n``, ``trueforge`` — and one of them maps
      onto ``openwebui``, which is also an inference vendor slug. Different
      vocabulary, same word.
    * ``llm_provider._MODEL_TYPE_ALIASES`` is the ``chat`` / ``categorizer`` axis,
      which shares the ``system1`` spelling.
    * ``llm_task_routing.VENDOR_PREFERRED`` is keyed by vendor but its values are
      per-task-class model ids, so its content is routing, not vendors.

    None of those can be folded into the catalogue without changing behaviour,
    and a guard that demanded it would be a guard nobody keeps.
    """
    offenders: list[str] = []
    for path in sorted(SRC_ROOT.rglob("*.py")):
        if path.name in _ALLOWED_FILES:
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for name, literals in _module_level_collections(tree):
            unique = set(literals)
            if len(unique) >= _MIN_SLUGS_FOR_A_LIST and unique <= DECLARED_SLUGS:
                rel = path.relative_to(REPO_ROOT)
                offenders.append(f"{rel}: {name or '<anonymous>'} enumerates {sorted(unique)}")
    return offenders


def test_no_second_vendor_list_exists_in_the_backend():
    """The failure this ticket exists to prevent, as an executable assertion.

    A future lane that adds ``VENDOR_CHOICES = ["openai", "anthropic", ...]`` to
    a settings module fails here, with the file and the offending binding named.
    Asserting on behaviour instead would not catch it: a second list changes
    nothing about the behaviour of any single call site.
    """
    assert _vendor_lists_in_backend() == []


def test_the_drift_guard_actually_detects_a_second_list(tmp_path: Path):
    """Prove the guard bites, rather than trusting that it would.

    A gate that cannot go red is not a gate. This parses modules shaped like the
    bug the ticket is about — the five originals — and asserts the guard names
    each, then asserts it leaves the three non-vendor vocabularies alone.
    """
    offenders: list[str] = []
    for name, body in (
        ("preset_table.py", "PROVIDER_PRESETS = ['openai', 'anthropic', 'groq', 'ollama']\n"),
        ("icon_table.py", "PROVIDER_BRANDS = {'gpt': 'openai', 'claude': 'anthropic', 'grok': 'xai'}\n"),
        ("prefix_table.py", "PREFIXES = [('gpt-', 'openai'), ('claude-', 'anthropic')]\n"),
        # Not a vendor list: a different vocabulary that shares a spelling.
        ("harness.py", "IMPL_ALIASES = {'open-webui': 'openwebui', 'n8n-io': 'n8n', 'owui': 'openwebui'}\n"),
        ("types.py", "TYPE_ALIASES = {'system1': 'chat', 'system-1': 'categorizer', 'llm': 'chat'}\n"),
        # A sentence, not a registry.
        ("prose.py", "NOTE = 'openai and anthropic are both vendors'\n"),
    ):
        path = tmp_path / name
        path.write_text(body, encoding="utf-8")
        tree = ast.parse(body, filename=name)
        for binding, literals in _module_level_collections(tree):
            unique = set(literals)
            if len(unique) >= _MIN_SLUGS_FOR_A_LIST and unique <= DECLARED_SLUGS:
                offenders.append(f"{name}:{binding}")
    assert offenders == [
        "preset_table.py:PROVIDER_PRESETS",
        "icon_table.py:PROVIDER_BRANDS",
        "prefix_table.py:PREFIXES",
    ]


def test_route_probe_labels_are_derived_not_hand_kept():
    """The LiteLLM route probe had its own vendor→label table.

    Asserted as *membership*, which is the property that distinguishes derived
    from hand-kept: every vendor the catalogue declares — and every routing alias
    a stored profile might carry — must be nameable without editing
    ``llm_route_probe``. A hand-kept table that has fallen a vendor behind goes
    red the moment that vendor is added to the catalogue.

    (The previous version asserted `vendor_label(slug) == slug.replace('_','-')`,
    which is the answer from *both* implementations, so it passed before and
    after. A test that cannot tell the two apart is not a test.)
    """
    from swarm.core import llm_route_probe as probe

    missing = [
        slug
        for spec in pv.VENDORS
        for slug in (spec.key, *spec.routing_aliases)
        if slug not in probe._VENDOR_LABELS
    ]
    assert missing == [], f"route probe cannot name {missing} without a hand edit"

    # …and it renders each one as its slug, which is what the table is for.
    for spec in pv.VENDORS:
        assert probe.vendor_label(spec.key) == spec.key.replace("_", "-")
    # A slug nobody declares still renders as itself rather than being dropped:
    # dropping it would understate the pool, which is the direction that must not err.
    assert probe.vendor_label("nvidia_nim") == "nvidia-nim"
    assert probe.vendor_label("a_brand_new_gateway") == "a-brand-new-gateway"
    assert probe.vendor_label("") == ""


def test_sandbox_provider_lists_are_not_vendor_lists():
    """`SANDBOX_PROVIDER_ALIASES` is execution sandboxes, not inference vendors.

    Named here so a future reader does not "helpfully" fold it into the
    catalogue: a local sandbox and an OpenAI endpoint are different things, and
    the two vocabularies must stay separate.
    """
    assert not (DECLARED_SLUGS & {"none", "bare_metal", "local", "mock"})


def test_privategpt_vendor_is_registered():
    """PrivateGPT is registered as a local vendor with expected aliases and defaults."""
    for alias in ("privategpt", "private-gpt", "private_gpt"):
        assert pv.normalize_vendor(alias) == "privategpt"
    spec = pv.vendor("privategpt")
    assert spec is not None
    assert spec.group == pv.GROUP_LOCAL
    assert spec.needs_key is False
    assert spec.default_base_url == "http://localhost:8080/v1"
    assert spec.api_key_env_hint == "PRIVATEGPT_API_KEY"