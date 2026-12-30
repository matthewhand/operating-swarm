"""REQ-865: Responsive navbar element prioritization (#255)."""

import re

from pathlib import Path

from helpers.source_surface import chat_surface

REPO_ROOT = Path(__file__).resolve().parents[2]
INDEX_CSS = REPO_ROOT / "webui" / "frontend" / "src" / "index.css"


def test_index_css_fades_identity_label_and_protects_controls():
    css = INDEX_CSS.read_text(encoding="utf-8")
    assert ".os-navbar-identity-label" in css
    assert "mask-image: linear-gradient(to right, black calc(100% - 1.5rem), transparent 100%)" in css
    assert "-webkit-mask-image: linear-gradient(to right, black calc(100% - 1.5rem), transparent 100%)" in css
    assert "overflow: hidden;" in css
    assert ".os-chat-header__controls" in css
    assert "flex-wrap: nowrap;" in css
    assert "flex-shrink: 0;" in css


def test_chat_page_navbar_priority_classes():
    # #1055: shared chat surface — the header markup lives in ChatHeader now.
    tsx = chat_surface()
    # #445: the header clips nothing. Its `overflow: hidden` (class and CSS rule)
    # cropped the routing flyout — an absolutely-positioned child of the picker
    # inside this header — to its first row. The REQ-865 width behaviour is
    # asserted above, on the label that owns the title, and still holds.
    # #1130: the className is a template literal now (mobile scroll-to-hide
    # appends `os-chat-header--hidden` conditionally), so the pin matches the
    # header element carrying the REQ-865 gap classes rather than one exact
    # attribute string.
    #
    # The gap classes are read off the `<header>` TAG, not off an attribute
    # string that happens to start with `className`. A tag also carries a `ref`
    # now — the band's measured cluster extent is published from one — and a
    # locator anchored to `className` being the FIRST attribute reports "the REQ-865
    # navbar classes are gone" for a header that still carries them. The claim is
    # about the classes on the tag, so that is what is matched.
    header_tag = re.search(r"<header\b[^>]*>", tsx)
    assert header_tag, "ChatHeader.tsx no longer opens a <header> element"
    header_attrs = header_tag.group(0)
    assert "os-chat-header" in header_attrs, header_attrs
    assert "gap-1.5" in header_attrs and "sm:gap-3" in header_attrs, (
        f"the header tag lost the REQ-865 gap classes: {header_attrs}"
    )
    assert "os-chat-header overflow-hidden" not in tsx
    assert "os-chat-header__identity" in tsx
    assert "os-navbar-identity-label" in tsx
    assert "os-chat-header__controls" in tsx
    # The current control set is capability-dependent. The real viewport and
    # control bounds are exercised by e2e/phone-header-composer-320.spec.ts.
