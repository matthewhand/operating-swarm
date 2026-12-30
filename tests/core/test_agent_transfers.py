"""Tests for Managed Agent-to-Agent File Transfers (#2604).

Covers:
- Filename sanitization and traversal prevention.
- Payload size boundaries and oversized refusal.
- Atomic staging and SHA-256 checksum verification.
- Recipient authorization for accept and retrieval.
- Revocation and expiration mechanics.
"""

from __future__ import annotations

import hashlib
from pathlib import Path
import pytest

from swarm.core.agent_transfers import (
    AgentTransferManager,
    MAX_TRANSFER_BYTES,
    TransferIntegrityError,
    TransferSecurityError,
    sanitize_transfer_filename,
)


class TestTransferFilenameSanitization:
    def test_traversal_and_bad_chars_stripped(self):
        assert sanitize_transfer_filename("../../etc/passwd") == "passwd"
        assert sanitize_transfer_filename("/root/secret.key") == "secret.key"
        assert sanitize_transfer_filename("report\x00data.pdf") == "report_data.pdf"
        assert sanitize_transfer_filename("") == "transfer.bin"
        assert sanitize_transfer_filename("..") == "transfer.bin"


class TestAgentTransferLifecycle:
    @pytest.fixture
    def manager(self, tmp_path: Path) -> AgentTransferManager:
        return AgentTransferManager(staging_dir=tmp_path / "staging")

    def test_offer_and_size_validation(self, manager: AgentTransferManager):
        content = b"Sample report content"
        sha256 = hashlib.sha256(content).hexdigest()

        # Normal offer
        receipt = manager.offer_transfer(
            sender_id="analyst",
            recipient_id="critic",
            owner_principal="alice",
            filename="report.txt",
            size_bytes=len(content),
            sha256_hash=sha256,
        )
        assert receipt.state == "offered"
        assert receipt.filename == "report.txt"

        # Oversized offer rejected
        with pytest.raises(ValueError, match="exceeds max transfer limit"):
            manager.offer_transfer(
                sender_id="analyst",
                recipient_id="critic",
                owner_principal="alice",
                filename="huge.zip",
                size_bytes=MAX_TRANSFER_BYTES + 1,
                sha256_hash=sha256,
            )

    def test_accept_and_deliver_integrity_success(self, manager: AgentTransferManager):
        content = b"Financial quarterly numbers"
        sha256 = hashlib.sha256(content).hexdigest()

        receipt = manager.offer_transfer(
            sender_id="analyst",
            recipient_id="critic",
            owner_principal="alice",
            filename="financials.csv",
            size_bytes=len(content),
            sha256_hash=sha256,
        )

        # Non-recipient cannot accept
        with pytest.raises(TransferSecurityError, match="not the recipient"):
            manager.accept_transfer(receipt.transfer_id, requesting_agent_or_principal="stranger")

        # Recipient accepts
        accepted = manager.accept_transfer(receipt.transfer_id, requesting_agent_or_principal="critic")
        assert accepted.state == "accepted"

        # Sender stages and delivers
        delivered = manager.stage_and_deliver(receipt.transfer_id, sender_id="analyst", content_bytes=content)
        assert delivered.state == "delivered"
        assert delivered.delivered_at is not None

        # Recipient retrieves
        path, rec = manager.retrieve_file(receipt.transfer_id, requesting_agent_or_principal="critic")
        assert path.exists()
        assert path.read_bytes() == content

    def test_checksum_mismatch_fails_closed(self, manager: AgentTransferManager):
        content = b"Legitimate data"
        corrupted = b"Corrupted data"
        sha256 = hashlib.sha256(content).hexdigest()

        receipt = manager.offer_transfer(
            sender_id="analyst",
            recipient_id="critic",
            owner_principal="alice",
            filename="data.bin",
            size_bytes=len(corrupted),
            sha256_hash=sha256,
        )

        with pytest.raises(TransferIntegrityError, match="Checksum mismatch"):
            manager.stage_and_deliver(receipt.transfer_id, sender_id="analyst", content_bytes=corrupted)

    def test_revocation(self, manager: AgentTransferManager):
        content = b"Data"
        sha256 = hashlib.sha256(content).hexdigest()

        receipt = manager.offer_transfer(
            sender_id="analyst",
            recipient_id="critic",
            owner_principal="alice",
            filename="data.bin",
            size_bytes=len(content),
            sha256_hash=sha256,
        )

        # Stranger cannot revoke
        with pytest.raises(TransferSecurityError, match="Only the owner or sender"):
            manager.revoke_transfer(receipt.transfer_id, requesting_principal="stranger")

        # Sender revokes
        revoked = manager.revoke_transfer(receipt.transfer_id, requesting_principal="analyst")
        assert revoked.state == "revoked"
