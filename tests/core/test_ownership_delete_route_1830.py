"""The ownership report must describe the routes Settings can actually call.

A capability that exists but is not in the machine-readable inventory is a
silent gap of exactly the kind ``_INVENTORY`` was written to prevent: the
report is what an operator (and the Config Doctor) reads to learn what writes
what. So this asserts the advertised delete route *resolves* to a view that can
delete, rather than asserting the inventory contains a string.
"""

from __future__ import annotations

from django.urls import resolve

from swarm.core import config_ownership as own


def _row(key: str) -> dict:
    rows = {row["key"]: row for row in own.inventory()}
    assert key in rows, f"the ownership report no longer lists {key!r}"
    return rows[key]


def test_the_llm_profile_delete_route_is_advertised_and_resolves():
    row = _row("llm")
    advertised = row["delete_api"]
    # ``<profile_id>`` is the path converter's placeholder, not a literal id.
    sample = advertised.replace("<profile_id>", "some-profile")
    match = resolve(sample)
    assert match.url_name == row["delete_api_name"]
    # ``as_view()`` returns a wrapper; the class it wraps is where the method
    # has to exist.
    view_cls = getattr(match.func, "cls", None)
    assert view_cls is not None
    assert hasattr(view_cls, "delete"), (
        "the ownership report advertises a delete route that lands on a view "
        "with no delete method, so the report is describing an API that does "
        "not exist"
    )


def test_a_referenced_profile_is_advertised_as_a_refusal_not_a_silent_write():
    # The dependent guard is a correctness property of the route, so it is
    # declared next to the route rather than left to a reader of the notes.
    assert _row("llm")["delete_refuses_with_dependents"] is True


def test_the_api_payload_reports_the_same_route_the_route_table_serves():
    payload = own.ownership_payload({"llm": {}, "settings": {}})
    rows = {row["key"]: row for row in payload["inventory"]}
    assert rows["llm"]["delete_api_name"] == "llm-profiles-detail"
    assert resolve("/v1/llm-profiles/sample/").url_name == rows["llm"]["delete_api_name"]