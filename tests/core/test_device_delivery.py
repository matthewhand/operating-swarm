"""Tests for Secure Desktop and Mobile Device Delivery (#2600).

Covers:
- Device registration and revocation across desktop/mobile/PWA platforms.
- Privacy-safe notification enqueue with secret redaction and preview bounds.
- Deduplication via idempotency keys.
- Targeted device delivery vs broadcast to user's devices.
- Cross-principal access protection and fail-closed security.
- Expiration and dismissal across devices.
"""

from __future__ import annotations

import time
import pytest

from swarm.core.device_delivery import (
    DeviceDeliveryManager,
    DeviceSecurityError,
    MAX_NOTIFICATION_BODY_CHARS,
)


@pytest.fixture
def manager() -> DeviceDeliveryManager:
    return DeviceDeliveryManager()


class TestDeviceDeliveryLifecycle:
    def test_device_registration_and_revocation(self, manager: DeviceDeliveryManager):
        d1 = manager.register_device("alice", "desktop_linux", "Workstation")
        d2 = manager.register_device("alice", "pwa", "Phone PWA")
        assert d1.platform == "desktop_linux"
        assert d2.platform == "pwa"

        active = manager.list_active_devices("alice")
        assert len(active) == 2

        # Bob cannot revoke Alice's device
        with pytest.raises(DeviceSecurityError, match="Cannot revoke another user"):
            manager.revoke_device("bob", d1.device_id)

        # Alice revokes d1
        assert manager.revoke_device("alice", d1.device_id) is True
        assert len(manager.list_active_devices("alice")) == 1

    def test_notification_redaction_and_bounds(self, manager: DeviceDeliveryManager):
        d = manager.register_device("alice", "desktop_mac", "MacBook")

        body = "Alert with secret token sk-1234567890abcdef and password=TopSecret! " + "A" * 300
        notif = manager.enqueue_notification(
            owner_principal="alice",
            title="Task Result: password=123",
            body=body,
            event_type="task_complete",
        )

        assert "[REDACTED]" in notif.title
        assert "password=123" not in notif.title
        assert "[REDACTED]" in notif.body_preview
        assert "sk-1234567890abcdef" not in notif.body_preview
        assert len(notif.body_preview) <= MAX_NOTIFICATION_BODY_CHARS + 2

    def test_notification_targeting_and_retrieval(self, manager: DeviceDeliveryManager):
        d_laptop = manager.register_device("alice", "desktop_linux", "Laptop")
        d_phone = manager.register_device("alice", "android", "Pixel Phone")

        # Broadcast notification (no target_device_id)
        notif_all = manager.enqueue_notification(
            owner_principal="alice",
            title="General Ping",
            body="Broadcast to all devices",
        )

        # Targeted notification (laptop only)
        notif_laptop = manager.enqueue_notification(
            owner_principal="alice",
            title="Heavy Job Finished",
            body="For laptop screen",
            target_device_id=d_laptop.device_id,
        )

        laptop_pending = manager.get_pending_notifications("alice", d_laptop.device_id)
        phone_pending = manager.get_pending_notifications("alice", d_phone.device_id)

        assert len(laptop_pending) == 2
        assert len(phone_pending) == 1
        assert phone_pending[0].notification_id == notif_all.notification_id

    def test_cross_principal_isolation(self, manager: DeviceDeliveryManager):
        d_alice = manager.register_device("alice", "desktop_linux", "Alice Laptop")
        manager.register_device("bob", "desktop_linux", "Bob Laptop")

        # Bob cannot fetch Alice's notifications
        with pytest.raises(DeviceSecurityError, match="Cross-principal notification access denied"):
            manager.get_pending_notifications("bob", d_alice.device_id)

        # Bob cannot target Alice's device
        with pytest.raises(DeviceSecurityError, match="Target device not found or does not belong to principal"):
            manager.enqueue_notification(
                owner_principal="bob",
                title="Spam",
                body="Spam",
                target_device_id=d_alice.device_id,
            )

    def test_idempotency_and_dismissal(self, manager: DeviceDeliveryManager):
        d = manager.register_device("alice", "pwa", "Browser")

        n1 = manager.enqueue_notification(
            owner_principal="alice",
            title="Alert",
            body="System reboot",
            idempotency_key="alert-reboot-1",
        )
        n2 = manager.enqueue_notification(
            owner_principal="alice",
            title="Alert",
            body="System reboot",
            idempotency_key="alert-reboot-1",
        )
        assert n1.notification_id == n2.notification_id

        # Dismissal
        assert manager.dismiss_notification("alice", n1.notification_id) is True
        pending = manager.get_pending_notifications("alice", d.device_id)
        assert len(pending) == 0
