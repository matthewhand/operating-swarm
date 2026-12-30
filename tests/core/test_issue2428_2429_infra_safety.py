"""Focused verification tests for #2428 (NAS backup safety) and #2429 (Windows C-to-E migration)."""

from __future__ import annotations

from swarm.core.infra_safety_audit import (
    BackupPlanSpec,
    NasBackupPlanAuditor,
    WindowsMigrationPlanSpec,
    WindowsVolumeMigrationPlanner,
)


def test_nas_backup_auditor_flags_unsafe_permissions_raw_sqlite_and_non_atomic_prune() -> None:
    unsafe = BackupPlanSpec(
        umask="022",
        uses_flock=False,
        has_sqlite_databases=True,
        sqlite_strategy="raw_cp",
        stages_to_temp_before_rename=False,
        verifies_archive_integrity=False,
        prunes_old_before_new_verified=True,
        archive_file_mode=0o644,
    )
    report_bad = NasBackupPlanAuditor.evaluate(unsafe)
    assert report_bad.safe is False
    assert "PERMISSIVE_UMASK_MUST_BE_077" in report_bad.findings
    assert "ARCHIVE_READABLE_BY_GROUP_OR_OTHER" in report_bad.findings
    assert "MISSING_FLOCK_CONCURRENCY_GUARD" in report_bad.findings
    assert "UNSAFE_LIVE_SQLITE_COPY_USE_ONLINE_BACKUP_OR_VACUUM_INTO" in report_bad.findings
    assert "NON_ATOMIC_IN_PLACE_ARCHIVE_WRITE" in report_bad.findings
    assert "DESTRUCTIVE_RETENTION_PRUNE_BEFORE_NEW_BACKUP_VERIFIED" in report_bad.findings

    safe = BackupPlanSpec(
        umask="077",
        uses_flock=True,
        has_sqlite_databases=True,
        sqlite_strategy="online_backup",
        stages_to_temp_before_rename=True,
        verifies_archive_integrity=True,
        prunes_old_before_new_verified=False,
        archive_file_mode=0o600,
    )
    report_ok = NasBackupPlanAuditor.evaluate(safe)
    assert report_ok.safe is True
    assert report_ok.findings == ()


def test_windows_c_to_e_migration_planner_enforces_headroom_quiesce_and_reversibility() -> None:
    # Forbidden system path + active lock + destructive cutover -> rejected
    bad_plan = WindowsMigrationPlanSpec(
        source_path=r"C:\Windows\System32\models",
        target_path=r"E:\models",
        payload_bytes=100 * 1024**3,
        target_free_bytes=110 * 1024**3,  # < 125 GiB required headroom
        active_locking_processes=("ollama.exe",),
        uses_copy_verify_before_cutover=False,
        preserves_rollback_rename=False,
        deletes_source_during_cutover=True,
    )
    bad_report = WindowsVolumeMigrationPlanner.evaluate(bad_plan)
    assert bad_report.eligible is False
    assert "FORBIDDEN_OS_OR_SYSTEM_PATH" in bad_report.findings
    assert "INSUFFICIENT_TARGET_VOLUME_FREE_SPACE_25PCT_HEADROOM_REQUIRED" in bad_report.findings
    assert "ACTIVE_PROCESS_LOCKS_PRESENT_QUIESCE_FIRST" in bad_report.findings
    assert "MISSING_HASH_AND_COUNT_VERIFICATION_BEFORE_CUTOVER" in bad_report.findings
    assert "NON_REVERSIBLE_CUTOVER_MUST_PRESERVE_ROLLBACK_RENAME" in bad_report.findings

    # Quiesced model cache with >=25% headroom and rollback rename -> eligible
    good_plan = WindowsMigrationPlanSpec(
        source_path=r"C:\Users\operator\.ollama\models",
        target_path=r"E:\ai_caches\ollama_models",
        payload_bytes=80 * 1024**3,
        target_free_bytes=200 * 1024**3,
        active_locking_processes=(),
        uses_copy_verify_before_cutover=True,
        preserves_rollback_rename=True,
        deletes_source_during_cutover=False,
    )
    good_report = WindowsVolumeMigrationPlanner.evaluate(good_plan)
    assert good_report.eligible is True
    assert good_report.findings == ()
