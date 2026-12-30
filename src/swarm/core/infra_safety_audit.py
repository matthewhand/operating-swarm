"""Infrastructure safety auditors for NAS backups (#2428) and Windows C-to-E migrations (#2429).

Provides deterministic, read-only validation of backup scripts/plans and
volume migration plans without touching live hosts or committing deployment
topology.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class BackupPlanSpec:
    """Declarative representation of a NAS backup script/cron configuration (#2428)."""

    umask: str
    uses_flock: bool
    has_sqlite_databases: bool
    sqlite_strategy: str  # "online_backup" | "vacuum_into" | "raw_cp" | "none"
    stages_to_temp_before_rename: bool
    verifies_archive_integrity: bool
    prunes_old_before_new_verified: bool
    archive_file_mode: int = 0o600


@dataclass(frozen=True)
class BackupAuditReport:
    """Structured safety report for a NAS backup specification (#2428)."""

    safe: bool
    findings: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "safe": self.safe,
            "findings": list(self.findings),
        }


class NasBackupPlanAuditor:
    """Audits NAS backup plans for permission, atomicity, and SQLite consistency (#2428)."""

    @staticmethod
    def evaluate(spec: BackupPlanSpec) -> BackupAuditReport:
        findings: list[str] = []

        if spec.umask not in ("077", "0077"):
            findings.append("PERMISSIVE_UMASK_MUST_BE_077")

        if (spec.archive_file_mode & 0o077) != 0:
            findings.append("ARCHIVE_READABLE_BY_GROUP_OR_OTHER")

        if not spec.uses_flock:
            findings.append("MISSING_FLOCK_CONCURRENCY_GUARD")

        if spec.has_sqlite_databases and spec.sqlite_strategy not in ("online_backup", "vacuum_into"):
            findings.append("UNSAFE_LIVE_SQLITE_COPY_USE_ONLINE_BACKUP_OR_VACUUM_INTO")

        if not spec.stages_to_temp_before_rename:
            findings.append("NON_ATOMIC_IN_PLACE_ARCHIVE_WRITE")

        if not spec.verifies_archive_integrity:
            findings.append("MISSING_ARCHIVE_INTEGRITY_VERIFICATION")

        if spec.prunes_old_before_new_verified:
            findings.append("DESTRUCTIVE_RETENTION_PRUNE_BEFORE_NEW_BACKUP_VERIFIED")

        return BackupAuditReport(safe=(len(findings) == 0), findings=tuple(findings))


# ----------------------------------------------------------------------
# #2429: Windows Volume C-to-E Reversible Migration Validator
# ----------------------------------------------------------------------


FORBIDDEN_WINDOWS_SOURCE_PREFIXES: tuple[str, ...] = (
    "c:\\windows",
    "c:\\program files",
    "c:\\program files (x86)",
    "c:\\programdata\\microsoft",
    "c:\\system volume information",
)


@dataclass(frozen=True)
class WindowsMigrationPlanSpec:
    """Declarative representation of a C-to-E directory migration plan (#2429)."""

    source_path: str
    target_path: str
    payload_bytes: int
    target_free_bytes: int
    active_locking_processes: tuple[str, ...] = ()
    uses_copy_verify_before_cutover: bool = True
    preserves_rollback_rename: bool = True
    deletes_source_during_cutover: bool = False


@dataclass(frozen=True)
class WindowsMigrationAuditReport:
    """Structured safety report for a Windows C-to-E migration plan (#2429)."""

    eligible: bool
    required_free_bytes: int
    findings: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "eligible": self.eligible,
            "required_free_bytes": self.required_free_bytes,
            "findings": list(self.findings),
        }


class WindowsVolumeMigrationPlanner:
    """Validates Windows C-to-E storage migration plans for safety and reversibility (#2429)."""

    @staticmethod
    def evaluate(spec: WindowsMigrationPlanSpec) -> WindowsMigrationAuditReport:
        findings: list[str] = []
        norm_src = spec.source_path.strip().replace("/", "\\").lower().rstrip("\\")
        norm_dst = spec.target_path.strip().replace("/", "\\").lower().rstrip("\\")

        if not norm_src.startswith("c:\\"):
            findings.append("SOURCE_MUST_BE_ON_C_VOLUME")
        if not norm_dst.startswith("e:\\"):
            findings.append("TARGET_MUST_BE_ON_E_VOLUME")

        for prefix in FORBIDDEN_WINDOWS_SOURCE_PREFIXES:
            if norm_src == prefix or norm_src.startswith(prefix + "\\"):
                findings.append("FORBIDDEN_OS_OR_SYSTEM_PATH")
                break

        required_free = int(spec.payload_bytes * 1.25)
        if spec.payload_bytes <= 0:
            findings.append("INVALID_PAYLOAD_BYTES")
        elif spec.target_free_bytes < required_free:
            findings.append("INSUFFICIENT_TARGET_VOLUME_FREE_SPACE_25PCT_HEADROOM_REQUIRED")

        if spec.active_locking_processes:
            findings.append("ACTIVE_PROCESS_LOCKS_PRESENT_QUIESCE_FIRST")

        if not spec.uses_copy_verify_before_cutover:
            findings.append("MISSING_HASH_AND_COUNT_VERIFICATION_BEFORE_CUTOVER")

        if not spec.preserves_rollback_rename or spec.deletes_source_during_cutover:
            findings.append("NON_REVERSIBLE_CUTOVER_MUST_PRESERVE_ROLLBACK_RENAME")

        return WindowsMigrationAuditReport(
            eligible=(len(findings) == 0),
            required_free_bytes=required_free,
            findings=tuple(findings),
        )
