"""Concurrency proof for #2559: three ~3s children overlap; parent resumes.

Wall time must be about 3s, not about 9s. Start timestamps overlap. The
parent receives every result. Timings are written for the PR.
"""

from __future__ import annotations

import json
import time
from pathlib import Path

import pytest

from swarm.core.spawn_subagents import (
    SpawnSubagentsContext,
    delayed_stub_runner,
    reset_registry,
)

@pytest.fixture(autouse=True)
def _clean_registry():
    reset_registry()
    yield
    reset_registry()


@pytest.mark.asyncio
async def test_three_stub_children_overlap_and_parent_resumes(tmp_path: Path):
    delay_s = 3.0
    woke: list[list[dict]] = []

    async def wake(_parent, results):
        woke.append(results)

    ctx = SpawnSubagentsContext(
        parent_id="support",
        caller_role="primary",
        runner=delayed_stub_runner(delay_s),
        wake=wake,
    )
    items = [
        {"name": "Research", "prompt": "Survey the API surface."},
        {"name": "Critique", "prompt": "Find the holes in the plan."},
        {"name": "Summary", "prompt": "Write the operator brief."},
    ]
    wall_start = time.perf_counter()
    spawned = await ctx.spawn_subagents(items)
    assert spawned["ok"] is True
    assert len(spawned["ids"]) == 3
    spawn_return_s = time.perf_counter() - wall_start
    assert spawn_return_s < 0.5, "spawn_subagents must return ids immediately"

    waited = await ctx.wait_subagents()
    wall_s = time.perf_counter() - wall_start
    children = waited["children"]
    assert len(children) == 3
    assert {child["name"] for child in children} == {"Research", "Critique", "Summary"}
    assert all(child["status"] == "completed" for child in children)
    assert all(child["result"] for child in children)
    assert woke, "parent must be woken with the three results"
    assert len(woke[-1]) == 3

    starts = [float(child["started_at"]) for child in children]
    finishes = [float(child["finished_at"]) for child in children]
    start_spread = max(starts) - min(starts)
    durations = [fin - start for start, fin in zip(starts, finishes)]
    assert start_spread < 0.75, f"starts must overlap, spread={start_spread:.3f}s"
    assert all(d >= 2.7 for d in durations), durations
    assert wall_s < 5.0, f"wall {wall_s:.3f}s looks serial (expected ~3s, not ~9s)"
    assert wall_s >= 2.7

    payload = {
        "delay_s": delay_s,
        "wall_s": round(wall_s, 3),
        "spawn_return_s": round(spawn_return_s, 4),
        "start_spread_s": round(start_spread, 4),
        "child_durations_s": [round(d, 3) for d in durations],
        "starts": starts,
        "finishes": finishes,
        "ids": [child["id"] for child in children],
        "results": [child["result"] for child in children],
        "parent_resumed": bool(woke),
        "wake_calls": len(woke),
        "results_in_last_wake": len(woke[-1]),
    }
    proof_path = tmp_path / "fanout-concurrency-2559.json"
    proof_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    assert proof_path.exists()
    print(f"FANOUT_CONCURRENCY_PROOF {json.dumps(payload)}")
