"""Observed phases for durable API jobs without changing the receipt schema."""

from contextlib import contextmanager
from contextvars import ContextVar

from agents import RunHooks
from channels.db import database_sync_to_async
from django.db import transaction
from django.utils import timezone

PHASES_PARAM = "_swarm_job_phases"
_current_job = ContextVar("swarm_durable_job_receipt", default=None)


@contextmanager
def observe_job(job_id):
    token = _current_job.set(job_id)
    try:
        yield
    finally:
        _current_job.reset(token)


def _record(job_id, phase):
    from swarm.models import ChatJob

    with transaction.atomic():
        job = ChatJob.objects.select_for_update().filter(pk=job_id, status="running").first()
        if job is None:
            return
        messages = list(job.messages or [])
        if not messages or not isinstance(messages[-1], dict):
            return
        phases = dict(messages[-1].get(PHASES_PARAM) or {})
        if phase in phases:
            return
        phases[phase] = timezone.now().isoformat()
        messages[-1] = {**messages[-1], PHASES_PARAM: phases}
        job.messages = messages
        job.save(update_fields=["messages"])


def record_worker_start(job_id):
    _record(job_id, "running_at")


def job_phases(messages):
    last = messages[-1] if messages else {}
    return last.get(PHASES_PARAM, {}) if isinstance(last, dict) else {}



class _JobHooks(RunHooks):
    def __init__(self, job_id):
        self.job_id = job_id
        self.observed = set()

    async def _once(self, phase):
        if phase in self.observed:
            return
        self.observed.add(phase)
        try:
            await database_sync_to_async(_record)(self.job_id, phase)
        except BaseException:
            self.observed.discard(phase)
            raise

    async def on_llm_start(self, context, agent, system_prompt, input_items):
        await self._once("inference_started_at")

    async def on_llm_end(self, context, agent, response):
        # A model response acknowledges processing. Local queue/runner
        # transitions cannot tell us that the provider accepted the input.
        await self._once("read_at")


def current_job_id():
    """A ChatJob owns a transient asyncio.run worker; do not detach there."""
    return _current_job.get()


def current_job_hooks():
    job_id = _current_job.get()
    return _JobHooks(job_id) if job_id is not None else None
