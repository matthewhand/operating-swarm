from datetime import datetime, timedelta, timezone

from swarm.core.context_idle_compaction import (
    CROSS_PROVIDER_NOTICE, PROVIDER_PRESETS, cache_notice, defaults, evaluate, normalize,
)


NOW = datetime(2026, 10, 16, 12, tzinfo=timezone.utc)
CHAT = {"upstream_provider": "openai", "model": "gpt-5.6",
        "prefix_signature": "stable", "cache_scope": "same-account"}


def decision(**changes):
    params = dict(
        settings=defaults(), chat_route=CHAT, compact_route=CHAT,
        used_tokens=51, context_window=100,
        last_activity_at=NOW - timedelta(minutes=25),
        last_cache_at=NOW - timedelta(minutes=25), now=NOW,
    )
    params.update(changes)
    return evaluate(**params)


def test_defaults_are_per_provider_and_separate_from_send_trigger():
    data = defaults()
    assert data["enabled"] and data["threshold_pct"] == 50
    assert data["providers"]["openai"] == {"enabled": True, "idle_minutes": 25}
    assert data["providers"]["anthropic"]["enabled"] is False
    assert data["providers"]["anthropic_1h"]["idle_minutes"] == 50
    assert PROVIDER_PRESETS["google"]["cache_ttl_minutes"] is None


def test_normalize_bounded_and_unknown_vendor_ignored():
    raw = {"threshold_pct": 120, "allow_without_cache": True,
           "providers": {"openai": {"idle_minutes": 9999, "enabled": False},
                         "evil": {"idle_minutes": 1}}}
    p = normalize(raw)
    assert p["threshold_pct"] == 99
    assert p["allow_without_cache"] is True
    assert p["providers"]["openai"] == {"enabled": False, "idle_minutes": 1440}
    assert "evil" not in p["providers"]


def test_cross_provider_cannot_share_cache():
    status, notice = cache_notice(CHAT, {**CHAT, "upstream_provider": "anthropic"})
    assert status == "cross_provider"
    assert notice == CROSS_PROVIDER_NOTICE
    assert decision(compact_route={**CHAT, "upstream_provider": "anthropic"}).reason == "cache_unverified"


def test_same_vendor_different_model_and_prefix_not_verified():
    assert cache_notice(CHAT, {**CHAT, "model": "gpt-5.6-mini"})[0] == "different_model"
    assert cache_notice(CHAT, {**CHAT, "prefix_signature": "different"})[0] == "unverified_prefix"
    assert cache_notice(CHAT, {**CHAT, "cache_scope": "different"})[0] == "unverified_scope"


def test_success_never_claims_observed_hit():
    result = decision()
    assert result.eligible and result.reason == "eligible"
    assert "may be available" in result.notice


def test_fifty_percent_is_not_over_fifty():
    assert decision(used_tokens=50).reason == "below_threshold"
    assert decision(used_tokens=51).eligible


def test_idle_boundary():
    assert decision(last_activity_at=NOW - timedelta(minutes=24, seconds=59)).reason == "not_idle"
    assert decision(last_activity_at=NOW - timedelta(minutes=25)).eligible


def test_cache_expiry_is_not_derived_from_user_idle():
    assert decision(last_cache_at=NOW - timedelta(minutes=30)).reason == "cache_expired_or_unsafe"
    assert decision(last_cache_at=NOW - timedelta(minutes=29, seconds=5)).reason == "cache_expired_or_unsafe"
    assert decision(last_cache_at=NOW - timedelta(minutes=26)).eligible
    assert decision(last_cache_at=None).reason == "cache_timestamp_unknown"


def test_short_and_unknown_cache_require_explicit_override():
    anth = {**CHAT, "upstream_provider": "anthropic"}
    assert not decision(chat_route=anth, compact_route=anth).eligible
    settings = defaults()
    settings["allow_without_cache"] = True
    settings["providers"]["anthropic"]["enabled"] = True
    assert decision(settings=settings, chat_route=anth, compact_route=anth).eligible
    gem = {**CHAT, "upstream_provider": "google"}
    settings["providers"]["google"]["enabled"] = True
    assert decision(settings=settings, chat_route=gem, compact_route=gem).eligible


def test_cross_provider_opt_in_can_save_future_context():
    settings = defaults()
    settings["allow_without_cache"] = True
    assert decision(settings=settings, compact_route={**CHAT, "upstream_provider": "anthropic"}).reason == "uncached_opt_in"


def test_busy_or_attempted_and_unknown_window_fail_closed():
    assert decision(busy=True).reason == "active_turn_or_approval"
    assert decision(previously_attempted=True).reason == "already_attempted"
    assert decision(context_window=None).reason == "unknown_usage"
    assert decision(settings={"enabled": False}).reason == "disabled"


def test_model_override_is_bounded_and_applied():
    settings = defaults()
    settings["models"] = {"gpt-5.6": {"enabled": False, "idle_minutes": 1}}
    assert decision(settings=settings).reason == "provider_disabled"
    settings["models"]["gpt-5.6"] = {"enabled": True, "idle_minutes": 35}
    assert decision(settings=settings).reason == "not_idle"


def test_openai_legacy_cache_not_assumed():
    old = {**CHAT, "model": "gpt-4o"}
    assert decision(chat_route=old, compact_route=old).reason == "openai_cache_lifetime_unknown"


def test_anthropic_hourly_is_opt_in():
    paid = {**CHAT, "upstream_provider": "anthropic", "cache_retention": "1h"}
    setting = defaults()
    assert decision(settings=setting, chat_route=paid, compact_route=paid).reason == "provider_disabled"
    setting["providers"]["anthropic_1h"]["enabled"] = True
    assert decision(settings=setting, chat_route=paid, compact_route=paid,
                    last_activity_at=NOW-timedelta(minutes=50),
                    last_cache_at=NOW-timedelta(minutes=50)).eligible
