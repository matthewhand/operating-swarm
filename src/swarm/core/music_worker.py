"""One-shot music worker. Must be explicitly approved; NEVER runs on app startup."""
from __future__ import annotations

from django.utils import timezone

from swarm.core import music_jobs, music_provider
from swarm.models.music_jobs import MusicJob


def run_once(dispatch=None):
    if dispatch is None:
        dispatch = music_provider.generate
    claimed = music_jobs.claim_next()
    if claimed is None:
        return False
    job, token = claimed
    try:
        # Revocation wins before outbound operation.
        current = MusicJob.objects.filter(pk=job.pk, status="generating",
            cancel_requested=False, expires_at__gt=timezone.now()).first()
        if current is None:
            music_jobs.fail_real(job.pk, token, "cancelled")
            return True
        # Validate the operator's current owner-scoped settings version.
        from swarm.models.music_jobs import MusicSettingsRecord
        from swarm.views.music_api import _settings
        row = MusicSettingsRecord.objects.filter(principal=job.owner).first()
        config = _settings(row)
        if (config["version"] != current.settings_version or not any(
            p == current.provider_snapshot for p in config["providers"])):
            music_jobs.fail_real(job.pk, token, "settings_changed")
            return True
        audio = dispatch(current.provider_snapshot, current.prompt)
        music_jobs.save_real_result(job.pk, token, audio)
    except Exception:
        # Never store response data, prompt, token or provider errors in the DB.
        music_jobs.fail_real(job.pk, token, "generation_failed")
    return True
