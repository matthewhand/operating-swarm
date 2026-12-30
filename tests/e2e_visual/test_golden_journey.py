"""Golden-journey visual assertions (computed styles, not just HTTP 200s).

Each test pins down a real regression class that previously shipped green:

- ``test_landing_page_is_styled``      -> Tailwind v4 emitted a 2kB CSS file
- ``test_blueprint_cards_have_borders``-> DaisyUI 5 removed ``card-bordered``
- ``test_teams_navbar_has_no_zero_text_links`` -> white-box navbar links
- ``test_chat_websocket_connects``     -> ASGI/daphne wiring
- ``test_dark_mode_toggle``            -> theme CSS actually compiled in

Run locally with::

    cd webui/frontend && npm ci && npm run build && cd ../..
    uv run playwright install chromium
    RUN_E2E_VISUAL=1 uv run pytest tests/e2e_visual -q
"""

from __future__ import annotations

import pytest

pytestmark = pytest.mark.e2e_visual

TRANSPARENT = ("rgba(0, 0, 0, 0)", "transparent")

# The empty-CSS guard: the healthy bundle is ~100kB; the Tailwind v4
# misconfiguration shipped ~2kB. Anything under this is utilities-free.
MIN_CSS_BYTES = 50_000


def _computed(locator, prop: str) -> str:
    return locator.evaluate(f"el => getComputedStyle(el)['{prop}']")


def test_landing_page_is_styled(page, live_server_url):
    # #1029: the SPA polls continuously (context usage / rate limit / unread
    # watermarks), so the network never goes idle — wait for a mounted marker
    # instead of networkidle, and only then measure computed styles.
    page.goto(live_server_url + "/", wait_until="domcontentloaded")
    providers = page.get_by_test_id("fleet-dashboard")
    providers.get_by_role("heading", name="Providers", exact=True).wait_for(
        state="visible", timeout=15_000
    )
    assert _computed(providers, "backgroundColor") not in TRANSPARENT

    # Browser-default rendering means the stylesheet never applied.
    font = _computed(page.locator("body"), "fontFamily")
    assert "times" not in font.lower() and font.lower() != "serif", (
        f"body font-family is the browser serif default ({font!r}); "
        "the built CSS is not applying"
    )

    # Providers is the bare landing page. Exercise its visible handoff to
    # the composer, keeping both surfaces in the same authenticated browser.
    btn = providers.get_by_role("link", name="Open chat", exact=True)
    btn.wait_for(state="visible", timeout=10_000)
    pad = _computed(btn, "paddingLeft")
    assert pad not in ("0px", "0"), (
        f"Open chat padding-left is {pad!r}; landing control styles "
        "are missing from the bundle"
    )

    btn.click()
    page.wait_for_url(live_server_url + "/chat*")
    # Regular DaisyUI buttons have padding. Square controls have none by design.
    ordinary = page.locator(
        "button.btn:not(.btn-square):not(.btn-circle):visible"
    ).first
    ordinary.wait_for(state="visible", timeout=10_000)
    assert _computed(ordinary, "paddingLeft") not in ("0px", "0")
    composer = page.locator(".os-composer").first
    composer.wait_for(state="visible", timeout=10_000)
    bg = _computed(composer, "backgroundColor")
    assert bg not in TRANSPARENT, (
        ".os-composer has a transparent background; theme / DaisyUI "
        "tokens are missing from the bundle"
    )

    # The empty-CSS guard: fetch every stylesheet the page links and demand
    # a real utilities bundle, not a 2kB stub.
    hrefs = page.eval_on_selector_all(
        "link[rel='stylesheet']", "els => els.map(el => el.href)"
    )
    assert hrefs, "landing page links no stylesheets at all"
    sizes = {}
    for href in hrefs:
        resp = page.request.get(href)
        assert resp.ok, f"built CSS {href} returned HTTP {resp.status}"
        sizes[href] = len(resp.body())
    assert max(sizes.values()) > MIN_CSS_BYTES, (
        f"largest linked stylesheet is only {max(sizes.values())} bytes "
        f"(need > {MIN_CSS_BYTES}); Tailwind emitted an empty bundle. {sizes}"
    )


def test_login_with_throwaway_superuser(browser, live_server_url, auth_state):
    """Form login succeeded (asserted inside the auth_state fixture) and the
    persisted session actually authenticates a fresh context."""
    context = browser.new_context(storage_state=str(auth_state))
    page = context.new_page()
    try:
        page.goto(live_server_url + "/teams/", wait_until="domcontentloaded")
        assert "login" not in page.url, (
            "stored session was bounced back to the login page"
        )
    finally:
        context.close()


def test_chat_websocket_connects(page, live_server_url):
    """Composer enables only after ws.onopen (REQ-8: healthy WS is silent;
    do not wait on a standing Connected badge)."""
    page.goto(live_server_url + "/chat", wait_until="domcontentloaded")
    page.get_by_label("Connection status").wait_for(state="attached", timeout=20_000)
    page.locator('[aria-label="Chat message"]:not([disabled])').wait_for(
        state="visible", timeout=20_000
    )


def test_blueprint_cards_have_borders(page, live_server_url):
    """The card-bordered guard: DaisyUI 5 renamed ``card-bordered`` to
    ``card-border``; with the stale class the cards rendered borderless."""
    # #1029: marker wait, not networkidle (SPA polling keeps the wire busy).
    page.goto(live_server_url + "/blueprints", wait_until="domcontentloaded")
    cards = page.locator(".card")
    cards.first.wait_for(state="visible", timeout=10_000)
    widths = []
    for i in range(cards.count()):
        w = _computed(cards.nth(i), "borderTopWidth")
        widths.append(w)
        if w.endswith("px") and float(w[:-2]) >= 1:
            return
    pytest.fail(
        f"no .card on /blueprints has a computed border-top-width >= 1px "
        f"(got {widths}); the bordered-card styling regressed"
    )


def test_teams_navbar_has_no_zero_text_links(page, live_server_url):
    """The white-box guard: every visible navbar link on the Django-rendered
    /teams/ page must carry text, not render as an empty box."""
    page.goto(live_server_url + "/teams/", wait_until="domcontentloaded")
    assert "login" not in page.url, "/teams/ redirected to login despite auth"
    links = page.locator("nav a")
    count = links.count()
    assert count >= 3, f"expected a populated navbar on /teams/, found {count} links"
    empty = []
    for i in range(count):
        link = links.nth(i)
        if not link.is_visible():
            continue
        # A link is only an "empty box" when it has neither visible text nor
        # an accessible name (icon-only brand links carry aria-label).
        has_text = bool(link.inner_text().strip())
        has_label = bool(
            (link.get_attribute("aria-label") or "").strip()
        )
        if not has_text and not has_label:
            empty.append(link.evaluate("el => el.outerHTML"))
    assert not empty, f"navbar has zero-text nav links: {empty}"


def test_dark_mode_toggle(page, live_server_url):
    """A manual theme switches the actual shell background and persists."""
    from playwright.sync_api import expect

    # System mode follows the device and hides the manual switch. Choose a
    # manual preference in Settings first, just as an operator would.
    page.emulate_media(color_scheme="light")
    page.goto(live_server_url + "/chat?settings=general", wait_until="domcontentloaded")
    preference = page.get_by_role("combobox", name="Theme", exact=True)
    preference.select_option("light")
    page.wait_for_function("localStorage.getItem('swarm_theme') === 'light'")

    page.goto(live_server_url + "/chat", wait_until="domcontentloaded")
    themed = page.locator(".os-app-viewport[data-theme]").first
    expect(themed).to_have_attribute("data-theme", "light")
    bg_before = _computed(themed, "backgroundColor")
    page.get_by_role("button", name="Switch to dark theme", exact=True).click()
    expect(themed).to_have_attribute("data-theme", "dark")
    expect(themed).not_to_have_css("background-color", bg_before)
    page.reload(wait_until="domcontentloaded")
    expect(themed).to_have_attribute("data-theme", "dark")
    expect(themed).not_to_have_css("background-color", bg_before)
