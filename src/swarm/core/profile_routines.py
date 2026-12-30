"""Owner-bound interval routines that enqueue through the durable chat worker."""

from __future__ import annotations

import re
from datetime import UTC, timedelta
from uuid import NAMESPACE_URL, uuid4, uuid5

from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.exceptions import APIException, NotFound, ValidationError

from swarm.core import routines
from swarm.core.agent_kind import resolve_chat_blueprint_id
from swarm.core.chat_jobs import Conflict, _job_scheduled_event, cli_route_for_seat, owned_conversation, start_job
from swarm.core.kind_bases import ApiKindBase
from swarm.core.runtime_instruction import normalize_runtime_instruction
from swarm.core.schedule_triggers import next_cron, normalize_schedule_timezone, parse_dt, schedule_zoneinfo, to_iso

from swarm.models import ChatJob

STORE_KEY = "profile_schedules"


def schedule_capable(agent):
    from swarm.views.utils import get_available_blueprints_sync

    row = get_available_blueprints_sync().get(resolve_chat_blueprint_id(agent)) or {}
    cls = row.get("class_type")
    return (isinstance(cls, type) and issubclass(cls, ApiKindBase)
            and bool(getattr(cls, "scheduled_job_hook", False)) and not cli_route_for_seat(agent))


def _owned(user, agent, conversation):
    from swarm.core.room_routing import conversation_has_room

    if not schedule_capable(agent) or not user.is_authenticated:
        raise NotFound("Scheduled inference is unavailable for this seat.")
    chat = owned_conversation(user, conversation, agent)
    if conversation_has_room(chat.pk):
        raise NotFound("Scheduled routines require an owned agent conversation.")
    return str(chat.pk)


def _public(row):
    return {key: value for key, value in row.items() if key != "owner"}


def _schedule(data, original):
    kind = data.get("kind", original.get("kind", "interval"))
    if kind == "interval":
        interval = data.get("interval_minutes", original.get("interval_minutes"))
        if type(interval) is not int or not 15 <= interval <= 43_200:
            raise ValidationError("Choose an interval from 15 to 43,200 minutes.")
        return {"kind": kind, "interval_minutes": interval}
    if kind == "daily":
        wall_time = data.get("wall_time", original.get("wall_time"))
        if not isinstance(wall_time, str) or not re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", wall_time):
            raise ValidationError("Choose a daily time.")
        try:
            zone = normalize_schedule_timezone(data.get("timezone", original.get("timezone")))
        except ValueError as exc:
            raise ValidationError(str(exc)) from exc
        if not zone:
            raise ValidationError("Choose an IANA time zone.")
        return {"kind": kind, "wall_time": wall_time, "timezone": zone}
    if kind == "github_pr_merged":
        try:
            repo = routines.normalize_owner_repo(data.get("owner_repo", original.get("owner_repo")))
        except ValueError as exc:
            raise ValidationError(str(exc)) from exc
        if not repo:
            raise ValidationError("Enter the GitHub repository as owner/repo.")
        return {"kind": kind, "owner_repo": repo}
    raise ValidationError("Choose a supported trigger.")


def repository_operator(user):
    return user.is_authenticated and (user.is_staff or user.is_superuser)


def _next_run(row, moment, *, previous=None):
    kind = row.get("kind", "interval")
    if kind == "interval":
        return to_iso(moment + timedelta(minutes=row["interval_minutes"]))
    if kind == "daily":
        zone = schedule_zoneinfo(row["timezone"])
        hour, minute = row["wall_time"].split(":")
        expression = f"{int(minute)} {int(hour)} * * *"
        due = next_cron(expression, moment, tz=row["timezone"])
        if due and (due.astimezone(UTC) <= moment.astimezone(UTC)
                    or (previous and due.date() == previous.astimezone(zone).date())):
            due = next_cron(expression, due.astimezone(UTC), tz=row["timezone"])
        return to_iso(due.astimezone(UTC)) if due else None
    return None


def list_schedules(user, agent, conversation):
    chat = _owned(user, agent, conversation)
    return [_public(row) for row in routines._read_store().get(STORE_KEY, {}).values()
            if row.get("owner") == user.pk and row.get("agent") == agent and row.get("conversation") == chat]


def save_schedule(user, agent, conversation, data, routine_id=None):
    chat = _owned(user, agent, conversation)
    allowed = {"name", "instruction", "kind", "interval_minutes", "wall_time", "timezone", "owner_repo", "enabled"}
    if not isinstance(data, dict) or set(data) - allowed:
        raise ValidationError("Invalid routine fields.")

    def edit(store):
        rows = store.setdefault(STORE_KEY, {})
        row = rows.get(routine_id) if routine_id else None
        if routine_id and (not row or row.get("owner") != user.pk or row.get("agent") != agent
                           or row.get("conversation") != chat):
            raise NotFound("Routine not found.")
        original = row or {}
        name = data.get("name", original.get("name"))
        if not isinstance(name, str) or not name.strip() or len(name) > 120:
            raise ValidationError("Provide a routine name up to 120 characters.")
        try:
            instruction = normalize_runtime_instruction(data.get("instruction", original.get("instruction")))
        except ValueError as exc:
            raise ValidationError(str(exc)) from exc
        if not instruction:
            raise ValidationError("Provide a guided instruction.")
        schedule = _schedule(data, original)
        enabled = data.get("enabled", original.get("enabled", False))
        if type(enabled) is not bool:
            raise ValidationError("Enabled must be a boolean.")
        if enabled and schedule["kind"] == "github_pr_merged":
            if not repository_operator(user):
                raise NotFound("Repository routines require an operator.")
            if not routines.github_webhook_secret():
                raise ValidationError("The instance GitHub webhook must be configured first.")
        if any(key != routine_id and row.get("owner") == user.pk and row.get("agent") == agent
               and row.get("conversation") == chat and row["name"].casefold() == name.strip().casefold()
               and row["instruction"] == instruction and _schedule({}, row) == schedule
               for key, row in rows.items()):
            raise Conflict("This routine is already saved in this conversation.")
        next_run = original.get("next_run")
        if not enabled:
            next_run = None
        elif not next_run or schedule != _schedule({}, original):
            next_run = _next_run(schedule, timezone.now(), previous=parse_dt(original.get("last_scheduled_for")))
        key = routine_id or uuid4().hex
        fields = {"kind", "interval_minutes", "wall_time", "timezone", "owner_repo"}
        rows[key] = {**{k: v for k, v in original.items() if k not in fields}, **schedule,
                     "id": key, "owner": user.pk, "agent": agent, "conversation": chat,
                     "name": name.strip(), "instruction": instruction,
                     "enabled": enabled, "next_run": next_run, "last_error": ""}
        return _public(rows[key]), True

    return routines._mutate_store(edit)


def tick(now=None):
    moment = now or timezone.now()
    # No disk lock or DB work when there is nothing due.
    snapshot = routines._read_store().get(STORE_KEY, {})
    if not any(row.get("enabled") and row.get("next_run")
               and (parse_dt(row["next_run"]) or moment) <= moment for row in snapshot.values()):
        return []

    def dispatch(store):
        accepted = []
        dirty = False
        for row in store.get(STORE_KEY, {}).values():
            if not row.get("enabled"):
                continue
            due = parse_dt(row.get("next_run"))
            if not due or due > moment:
                continue
            job_id, _ = _enqueue(row, due, to_iso(due))
            if job_id:
                accepted.append(job_id)
            row["last_scheduled_for"] = to_iso(due)
            row["next_run"] = _next_run(row, moment, previous=due) if row["enabled"] else None
            dirty = True
        return accepted, dirty

    return routines._mutate_store(dispatch)

def _enqueue(row, due, occurrence, *, label=None):
    user = get_user_model().objects.filter(pk=row["owner"], is_active=True).first()
    if user is None or (label and not repository_operator(user)):
        row.update(enabled=False, next_run=None, last_error="Routine owner is unavailable.")
        return None, False
    request_id = uuid5(NAMESPACE_URL, f"oswarm:routine:{row['id']}:{occurrence}")
    try:
        _owned(user, row["agent"], row["conversation"])
        event_type = "routine.github_pr_merged" if label else "routine.scheduled"
        job = ChatJob.objects.filter(owner=user, request_id=request_id).first()
        newly_queued = job is None
        if job is not None:
            persisted = _job_scheduled_event(job) or {}
            if (job.conversation_id != row["conversation"] or job.model != row["agent"]
                    or persisted.get("type") != event_type or persisted.get("routine_id") != row["id"]
                    or persisted.get("occurrence", persisted.get("scheduled_for")) != occurrence):
                raise Conflict("A job already used this occurrence's request ID.")
        else:
            event = {"type": event_type, "routine_id": row["id"], "routine_name": row["name"],
                     "scheduled_for": to_iso(due), "occurrence": occurrence}
            if label:
                event["label"] = label
            job = start_job(user, {
                "request_id": str(request_id), "conversation_id": row["conversation"],
                "agent_id": row["agent"], "model": row["agent"], "input": row["instruction"],
            }, scheduled_event=event)
        previous = parse_dt(row.get("last_job_at"))
        if newly_queued or not row.get("last_job") or (previous and job.created_at >= previous):
            row.update(last_job=str(job.pk), last_job_at=to_iso(job.created_at), last_error="")
        return str(job.pk), newly_queued
    except NotFound:
        row.update(enabled=False, next_run=None, last_error="The original agent or conversation is unavailable.")
    except APIException:
        row["last_skipped_at"] = to_iso(due)
        row["last_error"] = "This occurrence was skipped. Check the conversation and provider limits."
    return None, False


def deliver_signed_github_merge(payload, event_header):
    """Match owner routines only after the existing webhook signature check."""
    pull = payload.get("pull_request")
    if (str(event_header or "").lower() != "pull_request" or payload.get("action") != "closed"
            or not isinstance(pull, dict) or pull.get("merged") is not True):
        return 0
    number = pull.get("number", payload.get("number"))
    if type(number) is not int or number <= 0:
        return 0
    repo = routines.parse_github_merge_event(payload)["owner_repo"]
    if not repo:
        return 0
    occurrence = f"github:merge:{repo.casefold()}#{number}"
    label = f"GitHub pull request {repo}#{number} merged."
    moment = parse_dt(pull.get("merged_at")) or timezone.now()

    def dispatch(store):
        count = 0
        dirty = False
        for row in store.get(STORE_KEY, {}).values():
            if (not row.get("enabled") or row.get("kind") != "github_pr_merged"
                    or row.get("owner_repo", "").casefold() != repo.casefold()
                    or occurrence in row.get("recent_merges", [])):
                continue
            _, newly_queued = _enqueue(row, moment, occurrence, label=label)
            count += int(newly_queued)
            row["recent_merges"] = [*row.get("recent_merges", [])[-99:], occurrence]
            dirty = True
        return count, dirty

    return routines._mutate_store(dispatch)
