"""Terminal states on a saved team answer. No live controls or prompt data."""

from typing import Any


def _label(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip()) and len(value) <= 256


def team_run_receipt(row: dict[str, Any]) -> dict[str, Any] | None:
    """Project a complete snapshot or omit it, including on old transcripts."""
    data = row.get("team_run")
    if row.get("role") != "assistant" or not isinstance(data, dict):
        return None
    batch, roster, legs = (data.get(key) for key in ("batch_id", "roster_id", "legs"))
    if not _label(batch) or not _label(roster) or not isinstance(legs, list) or not legs:
        return None
    seen = set()
    ordered = []
    for leg in legs:
        if not isinstance(leg, dict):
            return None
        ident, label, status = (leg.get(key) for key in ("id", "label", "status"))
        if not _label(ident) or ident in seen or not _label(label):
            return None
        if status not in ("done", "error", "cancelled"):
            return None
        seen.add(ident)
        ordered.append({"id": ident, "label": label, "status": status})
    return {"batch_id": batch, "roster_id": roster, "legs": ordered}
