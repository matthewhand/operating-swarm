"""Source-only unified job lifecycle prototype (#2598).

This manager is not currently wired into production ChatJob, mailbox, delegation,
routine or composer execution. Cooperating processes on one local filesystem now
serialize read-modify-write state with an OS advisory flock and refresh their durable
records before each operation. This is NOT a distributed lease, cross-host guarantee,
or exactly-once external side-effect protocol. Do not present this prototype as
end-to-end crash-safe tool execution.

Preserves the existing live lifecycle facilities (ChatJob, DelegationRecord) and
offers a canonical job/receipt projection plus explicitly refused target kinds.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import stat
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional, Tuple

try:
    import fcntl
except ImportError:  # Windows uses LockFileEx instead of fcntl.flock.
    fcntl = None

_WINDOWS_LOCK_ENABLED = os.name == "nt"


def _windows_job_acl() -> bool:
    """True when a persisted job file needs the Win32 owner-only DACL."""
    return os.name == "nt"


def _restrict_persisted_job_file(path: Path) -> None:
    """Keep a durable job JSON file readable only by its owner.

    ``mkstemp`` is mode 0o600 on POSIX and the directory's inherited DACL on
    Windows. The lock file already refuses a DACL that grants anyone else;
    the JSON record holds the job payload and has to meet the same bar.
    """
    if _windows_job_acl():
        from swarm.tui.session_auth import restrict_file_to_owner

        restrict_file_to_owner(path)
        return
    os.chmod(path, 0o600)


logger = logging.getLogger(__name__)

# Valid job and target kinds
JobKind = Literal["chat", "delegation", "mailbox", "routine", "send"]
TargetKind = Literal["api", "cli", "team", "remote"]
JobState = Literal["queued", "running", "interrupted", "delivered", "error", "cancelled"]

SUPPORTED_TARGET_KINDS = frozenset({"api", "cli"})
REFUSED_TARGET_KINDS = {
    "team": "A team roster fans out across multiple members; background execution cannot be owned by a single background turn.",
    "remote": "A remote harness owns its own execution lifecycle on a remote host; background work requires a local API or CLI seat.",
}

# Policy bounds
DEFAULT_LEASE_SECONDS = 60.0
DEFAULT_MAX_ATTEMPTS = 3
MAX_QUEUE_DEPTH_PER_AGENT = 100
DEFAULT_JOB_TTL_SECONDS = 86400.0  # 24 hours

_HANDLE_RE = re.compile(r"^ujob_[A-Za-z0-9_\-]{8,64}$")
ENV_JOBS_DIR = "SWARM_JOBS_DIR"


@dataclass
class JobReceipt:
    """Canonical receipt exposing the truthful terminal state and execution provenance."""

    job_id: str
    owner_principal: str
    agent_id: str
    conversation_id: str
    request_id: str
    idempotency_fingerprint: str
    job_kind: str
    target_kind: str
    state: JobState
    attempt: int
    max_attempts: int
    cancel_requested: bool
    is_durable: bool
    output_text: str = ""
    error: str = ""
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)
    started_at: Optional[float] = None
    finished_at: Optional[float] = None
    provenance: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


class UnifiedJob:
    """Internal canonical job model."""

    def __init__(
        self,
        job_id: str,
        owner_principal: str,
        agent_id: str,
        conversation_id: str,
        request_id: str,
        idempotency_fingerprint: str,
        job_kind: JobKind,
        target_kind: TargetKind,
        state: JobState = "queued",
        attempt: int = 0,
        max_attempts: int = DEFAULT_MAX_ATTEMPTS,
        lease_expires_at: float = 0.0,
        worker_id: str = "",
        cancel_requested: bool = False,
        is_durable: bool = True,
        payload: Optional[Dict[str, Any]] = None,
        output_text: str = "",
        error: str = "",
        created_at: Optional[float] = None,
        updated_at: Optional[float] = None,
        started_at: Optional[float] = None,
        finished_at: Optional[float] = None,
        provenance: Optional[Dict[str, Any]] = None,
    ):
        self.job_id = job_id
        self.owner_principal = owner_principal
        self.agent_id = agent_id
        self.conversation_id = conversation_id
        self.request_id = request_id
        self.idempotency_fingerprint = idempotency_fingerprint
        self.job_kind = job_kind
        self.target_kind = target_kind
        self.state: JobState = state
        self.attempt = attempt
        self.max_attempts = max_attempts
        self.lease_expires_at = lease_expires_at
        self.worker_id = worker_id
        self.cancel_requested = cancel_requested
        self.is_durable = is_durable
        self.payload = payload or {}
        self.output_text = output_text
        self.error = error
        now = time.time()
        self.created_at = created_at or now
        self.updated_at = updated_at or now
        self.started_at = started_at
        self.finished_at = finished_at
        self.provenance = provenance or {}

    def to_receipt(self) -> JobReceipt:
        return JobReceipt(
            job_id=self.job_id,
            owner_principal=self.owner_principal,
            agent_id=self.agent_id,
            conversation_id=self.conversation_id,
            request_id=self.request_id,
            idempotency_fingerprint=self.idempotency_fingerprint,
            job_kind=self.job_kind,
            target_kind=self.target_kind,
            state=self.state,
            attempt=self.attempt,
            max_attempts=self.max_attempts,
            cancel_requested=self.cancel_requested,
            is_durable=self.is_durable,
            output_text=self.output_text,
            error=self.error,
            created_at=self.created_at,
            updated_at=self.updated_at,
            started_at=self.started_at,
            finished_at=self.finished_at,
            provenance=dict(self.provenance),
        )

    def to_dict(self) -> Dict[str, Any]:
        return {
            "job_id": self.job_id,
            "owner_principal": self.owner_principal,
            "agent_id": self.agent_id,
            "conversation_id": self.conversation_id,
            "request_id": self.request_id,
            "idempotency_fingerprint": self.idempotency_fingerprint,
            "job_kind": self.job_kind,
            "target_kind": self.target_kind,
            "state": self.state,
            "attempt": self.attempt,
            "max_attempts": self.max_attempts,
            "lease_expires_at": self.lease_expires_at,
            "worker_id": self.worker_id,
            "cancel_requested": self.cancel_requested,
            "is_durable": self.is_durable,
            "payload": self.payload,
            "output_text": self.output_text,
            "error": self.error,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "provenance": self.provenance,
        }

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> UnifiedJob:
        return cls(
            job_id=data["job_id"],
            owner_principal=data["owner_principal"],
            agent_id=data["agent_id"],
            conversation_id=data["conversation_id"],
            request_id=data["request_id"],
            idempotency_fingerprint=data["idempotency_fingerprint"],
            job_kind=data["job_kind"],
            target_kind=data["target_kind"],
            state=data.get("state", "queued"),
            attempt=data.get("attempt", 0),
            max_attempts=data.get("max_attempts", DEFAULT_MAX_ATTEMPTS),
            lease_expires_at=data.get("lease_expires_at", 0.0),
            worker_id=data.get("worker_id", ""),
            cancel_requested=data.get("cancel_requested", False),
            is_durable=data.get("is_durable", True),
            payload=data.get("payload", {}),
            output_text=data.get("output_text", ""),
            error=data.get("error", ""),
            created_at=data.get("created_at"),
            updated_at=data.get("updated_at"),
            started_at=data.get("started_at"),
            finished_at=data.get("finished_at"),
            provenance=data.get("provenance"),
        )


def compute_fingerprint(payload: Dict[str, Any]) -> str:
    """Canonical SHA-256 fingerprint for deduplication."""
    serialized = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


class UnifiedJobManager:
    """Thread-safe lifecycle engine for durable and in-memory agent jobs."""

    def __init__(self, storage_dir: Optional[Path] = None, enable_persistence: bool = True):
        self._lock = threading.RLock()
        self.enable_persistence = enable_persistence
        if storage_dir:
            self.storage_dir = Path(storage_dir)
        else:
            env_val = os.environ.get(ENV_JOBS_DIR)
            if env_val:
                self.storage_dir = Path(env_val)
            else:
                self.storage_dir = Path(tempfile.gettempdir()) / "swarm_unified_jobs"

        if self.enable_persistence:
            self.storage_dir.mkdir(parents=True, exist_ok=True)

        self._jobs: Dict[str, UnifiedJob] = {}
        self._fingerprints: Dict[str, str] = {}  # fingerprint -> job_id
        self._agent_queues: Dict[str, List[str]] = {}  # agent_id -> list of job_ids

        if self.enable_persistence:
            with self._storage_guard():
                pass

    @contextmanager
    def _storage_guard(self):
        """Hold thread and local-host OS file locks, then refresh durable state.

        Never unlink the lockfile: unlinking would split the lock domain.
        Uses ``fcntl.flock`` on POSIX and ``kernel32.LockFileEx`` on Windows.
        This does not make external side effects exactly-once and cannot be
        treated as a distributed-filesystem lease.
        """
        with self._lock:
            if not self.enable_persistence:
                yield
                return
            if os.name == "nt":
                if not _WINDOWS_LOCK_ENABLED:
                    raise RuntimeError("Local flock coordination unavailable on this platform")
                with self._windows_storage_lock():
                    self._load_persisted_jobs()
                    yield
                return
            if (fcntl is None or not all(hasattr(os, flag) for flag in
                                           ("O_CLOEXEC", "O_NOFOLLOW", "O_DIRECTORY"))):
                raise RuntimeError("Local flock coordination unavailable on this platform")
            if self.storage_dir.is_symlink():
                raise RuntimeError("Refusing a symlink job storage directory")
            fd = os.open(self.storage_dir / ".unified-jobs.lock",
                         os.O_RDWR | os.O_CREAT | os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
            try:
                st = os.fstat(fd)
                if (not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or
                        st.st_uid != os.getuid() or st.st_mode & 0o022):
                    raise RuntimeError("Unsafe job storage lock ownership or mode")
                fcntl.flock(fd, fcntl.LOCK_EX)
                self._load_persisted_jobs()
                yield
            finally:
                os.close(fd)

    @contextmanager
    def _windows_storage_lock(self):
        """Cross-process exclusive lock using Win32 ``LockFileEx`` on a non-link file.

        Opens or creates the lockfile with a protected owner-only SDDL and
        ``OPEN_ALWAYS`` + full sharing so racing processes never hit a
        creation-time ACL window or ``ERROR_SHARING_VIOLATION``.
        """
        import ctypes
        from ctypes import wintypes

        from swarm.tui.session_auth import (
            _WIN32_FILE_ATTRIBUTE_DIRECTORY,
            _WIN32_FILE_ATTRIBUTE_NORMAL,
            _WIN32_FILE_ATTRIBUTE_REPARSE_POINT,
            _WIN32_FILE_FLAG_OPEN_REPARSE_POINT,
            _WIN32_FILE_SHARE_DELETE,
            _WIN32_FILE_SHARE_READ,
            _WIN32_FILE_SHARE_WRITE,
            _WIN32_FILE_TYPE_DISK,
            _WIN32_GENERIC_READ,
            _WIN32_GENERIC_WRITE,
            _WIN32_OWNER_SECURITY_INFORMATION,
            _WIN32_DACL_SECURITY_INFORMATION,
            _WIN32_READ_CONTROL,
            _WIN32_SE_FILE_OBJECT,
            _win32_apis,
            _windows_current_user_sid,
            _windows_dacl_grants_non_owner,
            _windows_owner_sd,
        )

        if self.storage_dir.is_symlink():
            raise RuntimeError("Refusing a symlink job storage directory")
        lock_path = self.storage_dir / ".unified-jobs.lock"

        kernel32, advapi32, _ctypes = _win32_apis()

        class _SecurityAttributes(ctypes.Structure):
            _fields_ = [
                ("nLength", wintypes.DWORD),
                ("lpSecurityDescriptor", ctypes.c_void_p),
                ("bInheritHandle", wintypes.BOOL),
            ]

        class _ByHandleFileInfo(ctypes.Structure):
            _fields_ = [
                ("dwFileAttributes", wintypes.DWORD),
                ("ftCreationTime", wintypes.FILETIME),
                ("ftLastAccessTime", wintypes.FILETIME),
                ("ftLastWriteTime", wintypes.FILETIME),
                ("dwVolumeSerialNumber", wintypes.DWORD),
                ("nFileSizeHigh", wintypes.DWORD),
                ("nFileSizeLow", wintypes.DWORD),
                ("nNumberOfLinks", wintypes.DWORD),
                ("nFileIndexHigh", wintypes.DWORD),
                ("nFileIndexLow", wintypes.DWORD),
            ]

        class _Overlapped(ctypes.Structure):
            _fields_ = [
                ("Internal", ctypes.c_size_t),
                ("InternalHigh", ctypes.c_size_t),
                ("Offset", wintypes.DWORD),
                ("OffsetHigh", wintypes.DWORD),
                ("hEvent", wintypes.HANDLE),
            ]

        kernel32.LockFileEx.argtypes = [
            wintypes.HANDLE,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.DWORD,
            ctypes.POINTER(_Overlapped),
        ]
        kernel32.LockFileEx.restype = wintypes.BOOL
        kernel32.UnlockFileEx.argtypes = [
            wintypes.HANDLE,
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.DWORD,
            ctypes.POINTER(_Overlapped),
        ]
        kernel32.UnlockFileEx.restype = wintypes.BOOL

        open_always = 4
        lockfile_exclusive_lock = 0x00000002
        invalid_handle = ctypes.c_void_p(-1).value
        user_sid = _windows_current_user_sid()
        owner_sd = _windows_owner_sd(user_sid)
        try:
            sa = _SecurityAttributes(
                nLength=ctypes.sizeof(_SecurityAttributes),
                lpSecurityDescriptor=owner_sd.value,
                bInheritHandle=False,
            )
            handle = kernel32.CreateFileW(
                str(lock_path),
                _WIN32_GENERIC_READ | _WIN32_GENERIC_WRITE | _WIN32_READ_CONTROL,
                _WIN32_FILE_SHARE_READ | _WIN32_FILE_SHARE_WRITE | _WIN32_FILE_SHARE_DELETE,
                ctypes.byref(sa),
                open_always,
                _WIN32_FILE_ATTRIBUTE_NORMAL | _WIN32_FILE_FLAG_OPEN_REPARSE_POINT,
                None,
            )
        finally:
            kernel32.LocalFree(owner_sd)
        if not handle or handle == invalid_handle:
            raise RuntimeError("Unsafe job storage lock ownership or mode")
        try:
            if kernel32.GetFileType(handle) != _WIN32_FILE_TYPE_DISK:
                raise RuntimeError("Unsafe job storage lock file")
            info = _ByHandleFileInfo()
            if not kernel32.GetFileInformationByHandle(handle, ctypes.byref(info)):
                raise RuntimeError("Unsafe job storage lock file")
            if info.dwFileAttributes & (
                _WIN32_FILE_ATTRIBUTE_REPARSE_POINT | _WIN32_FILE_ATTRIBUTE_DIRECTORY
            ):
                raise RuntimeError("Unsafe job storage lock file")
            if info.nNumberOfLinks != 1:
                raise RuntimeError("Unsafe job storage lock ownership or mode")

            owner_ptr = ctypes.c_void_p()
            dacl_ptr = ctypes.c_void_p()
            sd = ctypes.c_void_p()
            status = advapi32.GetSecurityInfo(
                handle,
                _WIN32_SE_FILE_OBJECT,
                _WIN32_OWNER_SECURITY_INFORMATION | _WIN32_DACL_SECURITY_INFORMATION,
                ctypes.byref(owner_ptr),
                None,
                ctypes.byref(dacl_ptr),
                None,
                ctypes.byref(sd),
            )
            if status != 0 or not sd.value:
                raise RuntimeError("Unsafe job storage lock ownership or mode")
            try:
                user_buf = ctypes.create_string_buffer(user_sid)
                if not owner_ptr.value or not advapi32.EqualSid(owner_ptr, user_buf):
                    raise RuntimeError("Unsafe job storage lock ownership or mode")
                if _windows_dacl_grants_non_owner(sd, user_sid):
                    raise RuntimeError("Unsafe job storage lock ownership or mode")
            finally:
                kernel32.LocalFree(sd)

            overlapped = _Overlapped()
            if not kernel32.LockFileEx(
                handle, lockfile_exclusive_lock, 0, 1, 0, ctypes.byref(overlapped)
            ):
                raise OSError(ctypes.get_last_error(), "LockFileEx failed")
            try:
                yield
            finally:
                kernel32.UnlockFileEx(handle, 0, 1, 0, ctypes.byref(overlapped))
        finally:
            kernel32.CloseHandle(handle)

    def _load_persisted_jobs(self) -> None:
        """Refresh durable records under the guard; corruption fails closed."""
        if not self.storage_dir.is_dir():
            raise RuntimeError("Job storage directory is missing")
        persisted: Dict[str, UnifiedJob] = {}
        for file_path in sorted(self.storage_dir.glob("ujob_*.json")):
            if file_path.is_symlink() or not file_path.is_file():
                raise RuntimeError("Unsafe persisted job file")
            with open(file_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            job = UnifiedJob.from_dict(data)
            if (job.job_id != file_path.stem or not _HANDLE_RE.fullmatch(job.job_id)
                    or not job.is_durable):
                raise RuntimeError("Invalid durable job identity")
            persisted[job.job_id] = job
        local = {job_id: job for job_id, job in self._jobs.items()
                 if not job.is_durable}
        jobs = {**local, **persisted}
        fingerprints: Dict[str, str] = {}
        queues: Dict[str, List[str]] = {}
        for job in jobs.values():
            existing = fingerprints.get(job.idempotency_fingerprint)
            if existing is not None and existing != job.job_id:
                raise RuntimeError("Conflicting idempotency fingerprints")
            fingerprints[job.idempotency_fingerprint] = job.job_id
            if job.state in ("queued", "running", "interrupted"):
                queues.setdefault(job.agent_id, []).append(job.job_id)
        self._jobs = jobs
        self._fingerprints = fingerprints
        self._agent_queues = queues

    def _persist_job(self, job: UnifiedJob) -> None:
        """Save durable state before returning success, using unique temp files.

        Failures propagate: an unpersisted lease/result must not be reported
        as durable. Subsequent guarded operations reload disk state.
        """
        if not self.enable_persistence or not job.is_durable:
            return
        target = self.storage_dir / f"{job.job_id}.json"
        fd, temp = tempfile.mkstemp(prefix=".ujob_", suffix=".json.tmp",
                                    dir=self.storage_dir)
        try:
            _restrict_persisted_job_file(Path(temp))
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(job.to_dict(), f, indent=2)
                f.flush()
                os.fsync(f.fileno())
            os.replace(temp, target)
            _restrict_persisted_job_file(target)
            if hasattr(os, "O_DIRECTORY"):
                directory_fd = os.open(self.storage_dir, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(directory_fd)
                finally:
                    os.close(directory_fd)
        finally:
            if os.path.lexists(temp):
                os.unlink(temp)

    def enqueue_job(
        self,
        owner_principal: str,
        agent_id: str,
        conversation_id: str,
        request_id: str,
        job_kind: JobKind,
        target_kind: TargetKind,
        payload: Dict[str, Any],
        max_attempts: int = DEFAULT_MAX_ATTEMPTS,
        is_durable: bool = True,
    ) -> Tuple[JobReceipt, bool]:
        """Enqueue a job.

        Returns (JobReceipt, is_new).
        If idempotency fingerprint matches an existing active or terminal job, returns the existing job.
        Refuses unsupported target kinds fail-closed.
        """
        # Validate target kind
        if target_kind in REFUSED_TARGET_KINDS:
            raise ValueError(REFUSED_TARGET_KINDS[target_kind])
        if target_kind not in SUPPORTED_TARGET_KINDS:
            raise ValueError(f"Unsupported target kind: {target_kind}")

        fingerprint = compute_fingerprint(
            {
                "agent_id": agent_id,
                "conversation_id": conversation_id,
                "job_kind": job_kind,
                "payload": payload,
            }
        )

        with self._storage_guard():
            # Check deduplication
            if fingerprint in self._fingerprints:
                existing_id = self._fingerprints[fingerprint]
                existing_job = self._jobs.get(existing_id)
                if existing_job:
                    # Authorization check
                    if existing_job.owner_principal != owner_principal:
                        raise PermissionError("Access denied: fingerprint owned by another principal")
                    return existing_job.to_receipt(), False

            # Check backpressure
            agent_queue = self._agent_queues.setdefault(agent_id, [])
            active_count = sum(
                1
                for jid in agent_queue
                if self._jobs.get(jid) and self._jobs[jid].state in ("queued", "running")
            )
            if active_count >= MAX_QUEUE_DEPTH_PER_AGENT:
                raise BufferError(f"Backpressure: agent {agent_id} queue limit ({MAX_QUEUE_DEPTH_PER_AGENT}) reached")

            job_id = f"ujob_{uuid.uuid4().hex[:16]}"
            job = UnifiedJob(
                job_id=job_id,
                owner_principal=owner_principal,
                agent_id=agent_id,
                conversation_id=conversation_id,
                request_id=request_id,
                idempotency_fingerprint=fingerprint,
                job_kind=job_kind,
                target_kind=target_kind,
                state="queued",
                attempt=0,
                max_attempts=max_attempts,
                is_durable=is_durable,
                payload=payload,
                provenance={
                    "created_at": time.time(),
                    "host_pid": os.getpid(),
                    "source": "unified_job_manager",
                },
            )

            self._jobs[job_id] = job
            self._fingerprints[fingerprint] = job_id
            agent_queue.append(job_id)
            self._persist_job(job)

            logger.info("Enqueued %s job %s for agent %s (principal %s)", job_kind, job_id, agent_id, owner_principal)
            return job.to_receipt(), True

    def acquire_lease(
        self,
        worker_id: str,
        agent_id: Optional[str] = None,
        lease_seconds: float = DEFAULT_LEASE_SECONDS,
    ) -> Optional[UnifiedJob]:
        """Acquire a lease on the next available queued or interrupted job."""
        if not worker_id or not math.isfinite(lease_seconds) or lease_seconds <= 0:
            raise ValueError("Worker identity and a positive finite lease are required")
        now = time.time()
        with self._storage_guard():
            candidates: List[UnifiedJob] = []
            for job in self._jobs.values():
                if agent_id and job.agent_id != agent_id:
                    continue
                if job.state in ("queued", "interrupted"):
                    candidates.append(job)

            # Oldest first
            candidates.sort(key=lambda j: j.created_at)

            for job in candidates:
                if job.cancel_requested:
                    job.state = "cancelled"
                    job.finished_at = now
                    job.updated_at = now
                    self._persist_job(job)
                    continue

                if job.attempt >= job.max_attempts:
                    job.state = "error"
                    job.error = f"Max execution attempts ({job.max_attempts}) reached"
                    job.finished_at = now
                    job.updated_at = now
                    self._persist_job(job)
                    continue

                # Acquire lease
                job.state = "running"
                job.attempt += 1
                job.worker_id = worker_id
                job.lease_expires_at = now + lease_seconds
                if not job.started_at:
                    job.started_at = now
                job.updated_at = now
                job.provenance["last_worker_id"] = worker_id
                job.provenance["last_leased_at"] = now
                self._persist_job(job)

                logger.info("Worker %s acquired lease on job %s (attempt %d/%d)", worker_id, job.job_id, job.attempt, job.max_attempts)
                return job

        return None

    def renew_lease(
        self,
        job_id: str,
        worker_id: str,
        additional_seconds: float = DEFAULT_LEASE_SECONDS,
    ) -> bool:
        """Renew lease for a running job. Must match current worker."""
        now = time.time()
        with self._storage_guard():
            job = self._jobs.get(job_id)
            if not job or job.state != "running" or not worker_id or job.worker_id != worker_id:
                return False
            # A lease cannot be revived after expiry, even by its former worker.
            if (job.cancel_requested or now >= job.lease_expires_at or
                    not math.isfinite(additional_seconds) or additional_seconds <= 0):
                return False
            job.lease_expires_at = job.lease_expires_at + additional_seconds
            job.updated_at = now
            self._persist_job(job)
            return True

    def publish_result(
        self,
        job_id: str,
        worker_id: str,
        output_text: str = "",
        error: str = "",
        metadata: Optional[Dict[str, Any]] = None,
    ) -> JobReceipt:
        """Publish terminal result. Enforces at-most-once delivery and worker ownership."""
        now = time.time()
        with self._storage_guard():
            job = self._jobs.get(job_id)
            if not job:
                raise KeyError(f"Job {job_id} not found")

            # Validate worker identity before returning even a terminal receipt:
            # terminal output is private, and idempotence is only for its owner.
            if not worker_id or job.worker_id != worker_id:
                raise PermissionError("Worker does not own this job lease")
            if job.state in ("delivered", "error", "cancelled"):
                return job.to_receipt()
            # A queued, interrupted or expired lease has no publication authority.
            if job.state != "running" or now >= job.lease_expires_at:
                raise PermissionError("Worker lease is not active")

            if job.cancel_requested:
                job.state = "cancelled"
                job.error = "Cancelled by user request"
            elif error:
                job.state = "error"
                job.error = error
            else:
                job.state = "delivered"
                job.output_text = output_text

            job.finished_at = now
            job.updated_at = now
            if metadata:
                job.provenance["result_metadata"] = metadata
            self._persist_job(job)

            # Remove from agent queue
            queue = self._agent_queues.get(job.agent_id, [])
            if job.job_id in queue:
                queue.remove(job.job_id)

            logger.info("Job %s published terminal state %s by worker %s", job_id, job.state, worker_id)
            return job.to_receipt()

    def cancel_job(self, job_id: str, requesting_principal: str) -> JobReceipt:
        """Request cancellation of a job. Enforces owner authorization."""
        now = time.time()
        with self._storage_guard():
            job = self._jobs.get(job_id)
            if not job:
                raise KeyError(f"Job {job_id} not found")

            if job.owner_principal != requesting_principal:
                raise PermissionError(f"Access denied: principal {requesting_principal} does not own job {job_id}")

            # Terminal receipts are immutable, including their cancellation flag.
            if job.state in ("delivered", "error", "cancelled"):
                return job.to_receipt()
            job.cancel_requested = True
            job.updated_at = now

            # If queued or interrupted, cancel immediately
            if job.state in ("queued", "interrupted"):
                job.state = "cancelled"
                job.finished_at = now
                queue = self._agent_queues.get(job.agent_id, [])
                if job.job_id in queue:
                    queue.remove(job.job_id)

            self._persist_job(job)
            return job.to_receipt()

    def get_job_receipt(self, job_id: str, requesting_principal: str) -> JobReceipt:
        """Get job receipt with owner authorization check."""
        with self._storage_guard():
            job = self._jobs.get(job_id)
            if not job:
                raise KeyError(f"Job {job_id} not found")

            if job.owner_principal != requesting_principal:
                raise PermissionError(f"Access denied: principal {requesting_principal} does not own job {job_id}")

            return job.to_receipt()

    def sweep_leases(self) -> List[JobReceipt]:
        """Sweep expired leases and transition to interrupted or error.

        Crash recovery without infinite retries:
        - If attempt < max_attempts: state -> 'interrupted' (ready for re-enqueue).
        - If attempt >= max_attempts: state -> 'error' (crash detected, retry capped).
        """
        now = time.time()
        recovered: List[JobReceipt] = []

        with self._storage_guard():
            for job in list(self._jobs.values()):
                if job.state == "running" and job.lease_expires_at < now:
                    logger.warning("Job %s lease expired (worker %s); initiating crash recovery", job.job_id, job.worker_id)
                    if job.cancel_requested:
                        job.state = "cancelled"
                        job.finished_at = now
                    elif job.attempt < job.max_attempts:
                        job.state = "interrupted"
                        job.worker_id = ""
                    else:
                        job.state = "error"
                        job.error = f"Lease expired after {job.attempt} attempts (worker crash detected)"
                        job.finished_at = now
                        queue = self._agent_queues.get(job.agent_id, [])
                        if job.job_id in queue:
                            queue.remove(job.job_id)

                    job.updated_at = now
                    self._persist_job(job)
                    recovered.append(job.to_receipt())

        return recovered

    def list_agent_jobs(
        self,
        agent_id: str,
        requesting_principal: str,
        states: Optional[List[JobState]] = None,
    ) -> List[JobReceipt]:
        """List jobs for an agent, filtered by owner and optional states."""
        with self._storage_guard():
            results: List[JobReceipt] = []
            for job in self._jobs.values():
                if job.agent_id == agent_id and job.owner_principal == requesting_principal:
                    if not states or job.state in states:
                        results.append(job.to_receipt())
            return sorted(results, key=lambda r: r.created_at)

    def reset(self) -> None:
        """Reset in-memory state and clear storage directory (tests only)."""
        with self._storage_guard():
            self._jobs.clear()
            self._fingerprints.clear()
            self._agent_queues.clear()
            if self.enable_persistence and self.storage_dir.exists():
                for f in self.storage_dir.glob("*.json*"):
                    try:
                        f.unlink()
                    except OSError:
                        pass


# Singleton access
_instance: Optional[UnifiedJobManager] = None
_instance_lock = threading.Lock()


def get_unified_job_manager() -> UnifiedJobManager:
    global _instance
    if _instance is None:
        with _instance_lock:
            if _instance is None:
                _instance = UnifiedJobManager()
    return _instance


def set_unified_job_manager(manager: Optional[UnifiedJobManager]) -> None:
    global _instance
    with _instance_lock:
        _instance = manager
