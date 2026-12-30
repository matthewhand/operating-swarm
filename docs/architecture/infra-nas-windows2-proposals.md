# Infrastructure Safety Proposals: NAS Backup Review (#2428) and Windows Volume C-to-E Migration (#2429)

**Status:** Read-Only Safety Audit & Reversible Runbook Specification
**Related Tickets:** [#2428](https://github.com/matthewhand/open-swarm-private/issues/2428), [#2429](https://github.com/matthewhand/open-swarm-private/issues/2429)

> [!IMPORTANT]
> Per `AGENTS.md`, this document contains zero private IP addresses, hostnames, credentials, or deployment-specific paths. All host values are represented via environment placeholders (`$NAS_BACKUP_ROOT`, `<SOURCE_VOLUME>`, `<TARGET_VOLUME>`). No live production mutation is performed without explicit operator authorization.

## Contents

- [1. NAS Backup Permission, Atomicity, and Consistency Review (#2428)](#1-nas-backup-permission-atomicity-and-consistency-review-2428)
- [2. Reference Safe NAS Backup Pattern](#2-reference-safe-nas-backup-pattern)
- [3. Windows Reversible C-to-E Storage Migration Proposal (#2429)](#3-windows-reversible-c-to-e-storage-migration-proposal-2429)
- [4. Phased Copy-Verify-Cutover-Rollback Runbook (#2429)](#4-phased-copy-verify-cutover-rollback-runbook-2429)

---

## 1. NAS Backup Permission, Atomicity, and Consistency Review (#2428)

Auditing typical shell/cron backup scripts reveals five recurring failure classes enforced by [`NasBackupPlanAuditor`](../../src/swarm/core/infra_safety_audit.py):

| Failure Class | Risk | Required Remediation |
| --- | --- | --- |
| **1. Raw `cp`/`tar` of live SQLite databases** | Copying `*.sqlite3` while WAL writers are active produces corrupt snapshots with mismatched `-wal`/`-shm` frames | Use `sqlite3 "$DB_PATH" ".backup '$STAGE_DIR/db.sqlite3'"` or `VACUUM INTO` before archiving |
| **2. Permissive `umask` / `chmod` on archives** | Default `umask 022` creates `0644` archives readable by any local or NFS/SMB user | Enforce `umask 077` (`0600` files, `0700` directories); never use `chmod 777` or `chmod 755` on secret-bearing backups |
| **3. In-place archive write on network mount** | Network drop or full disk mid-stream leaves a truncated `.tar.gz` at the canonical backup path | Write to `$NAS_BACKUP_ROOT/.staging/backup.tmp.$$`, `sync`, verify integrity, then `mv -f` atomically to final name |
| **4. Pruning old generations before new archive verification** | If the new backup fails after old backups were deleted, zero valid backups remain | Verify `gzip -t` / `tar -tzf` and `sha256sum` on the new archive **before** rotating out expired generations |
| **5. Overlapping cron invocations** | Slow network transfer causes next cron run to collide with active write | Wrap entry in `flock --nonblock "$LOCK_FILE"` |

---

## 2. Reference Safe NAS Backup Pattern

```sh
#!/usr/bin/env sh
set -eu
umask 077

: "${NAS_BACKUP_ROOT:?NAS_BACKUP_ROOT must be set in gitignored environment}"
: "${APP_DATA_DIR:?APP_DATA_DIR must be set in gitignored environment}"

LOCK_FILE="${NAS_BACKUP_ROOT}/.backup.lock"
STAGE_DIR="${NAS_BACKUP_ROOT}/.staging/run.$$"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FINAL_ARCHIVE="${NAS_BACKUP_ROOT}/backup-${TIMESTAMP}.tar.gz"

cleanup() {
    rm -rf "${STAGE_DIR}"
}
trap cleanup EXIT INT TERM

exec 9>"${LOCK_FILE}"
flock --nonblock 9

mkdir -p "${STAGE_DIR}"

# 1. Consistent SQLite online backup snapshot
if [ -f "${APP_DATA_DIR}/db.sqlite3" ]; then
    sqlite3 "${APP_DATA_DIR}/db.sqlite3" ".backup '${STAGE_DIR}/db.sqlite3'"
    sqlite3 "${STAGE_DIR}/db.sqlite3" "PRAGMA integrity_check;" | grep -qx "ok"
fi

# 2. Stage archive to temporary path with restrictive permissions
tar -czf "${STAGE_DIR}/payload.tar.gz" -C "${STAGE_DIR}" db.sqlite3
tar -tzf "${STAGE_DIR}/payload.tar.gz" >/dev/null
sha256sum "${STAGE_DIR}/payload.tar.gz" > "${STAGE_DIR}/payload.tar.gz.sha256"

# 3. Atomic rename into final destination before any retention pruning
mv -f "${STAGE_DIR}/payload.tar.gz" "${FINAL_ARCHIVE}"
mv -f "${STAGE_DIR}/payload.tar.gz.sha256" "${FINAL_ARCHIVE}.sha256"
```

---

## 3. Windows Reversible C-to-E Storage Migration Proposal (#2429)

### Read-Only Discovery Checklist (Phase 0 — No Mutation)

1. **Volume Capacity & Filesystem Check:**
   - Verify both `C:` and `E:` are healthy NTFS volumes and `E:` has $\ge 1.25\times$ the size of the candidate directory (`PhysicalCockpitValidator` / `WindowsVolumeMigrationPlanner`).
2. **Candidate Classification:**
   - **Eligible for `E:` migration:** Large model weight caches (`OLLAMA_MODELS`, `HF_HOME`, `TORCH_HOME`), container/WSL virtual disks (`ext4.vhdx` via `wsl --export`/`--import`), and disposable build/pip/uv caches.
   - **Forbidden to move from `C:`:** `C:\Windows`, `C:\Program Files`, `C:\Program Files (x86)`, `C:\ProgramData\Microsoft`, active pagefile/boot config, or running service binaries without vendor-supported path overrides.
3. **Open Handle & Service Dependency Audit:**
   - Identify every Windows Service or background worker holding open handles under the source directory before scheduling cutover.

---

## 4. Phased Copy-Verify-Cutover-Rollback Runbook (#2429)

1. **Phase 1 — Quiesce & Pre-Copy:**
   - Stop the owning service (`Stop-Service <ServiceName>`) and confirm zero open file locks.
2. **Phase 2 — Non-Destructive Copy:**
   - Copy payload to `E:\<TargetDir>` preserving attributes and avoiding junction loops (`robocopy "<SourceDir>" "<TargetDir>" /E /COPY:DAT /DCOPY:DAT /XJ /R:1 /W:1`).
3. **Phase 3 — Deterministic Verification Gate:**
   - Compare file count, total byte size, and SHA-256 manifest between `<SourceDir>` and `<TargetDir>`. Abort immediately if any mismatch is detected.
4. **Phase 4 — Reversible Cutover (Zero Deletion):**
   - Rename `<SourceDir>` to `<SourceDir>.rollback_<YYYYMMDD>` on `C:`. **Do not delete `<SourceDir>.rollback_<YYYYMMDD>` during cutover.**
   - Either set the application's explicit environment variable (`OLLAMA_MODELS=E:\...`) or create an NTFS directory junction (`New-Item -ItemType Junction -Path "<SourceDir>" -Target "<TargetDir>"`).
   - Start the service and run a read-only smoke probe.
5. **Phase 5 — Instant Rollback (If Smoke Fails):**
   - Stop service -> remove junction (`cmd /c rmdir "<SourceDir>"`, which removes only the reparse point without deleting target files) -> rename `<SourceDir>.rollback_<YYYYMMDD>` back to `<SourceDir>` -> start service.
6. **Phase 6 — Post-Soak Reclamation:**
   - Reclaim `<SourceDir>.rollback_<YYYYMMDD>` on `C:` only after the soak period passes and the operator explicitly authorizes cleanup.
