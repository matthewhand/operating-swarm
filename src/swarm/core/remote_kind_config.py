"""Presentation and configuration ownership for remote kinds."""

REMOTE_KIND_LABELS: dict[str, str] = {
    "hermes": "Hermes",
    "anythingllm": "AnythingLLM",
    "openwebui": "Open WebUI",
    "flowise": "Flowise",
    "n8n": "n8n",
    "omb": "OpenMousBot",
    "rakazo": "Rakazo",
    "herdr": "Herdr",
    "swarm": "Swarm",
    "trueforge": "TrueForge",
    "octop": "Tencent Octop",
    "openmuse": "OpenMuse",
    "paperclip": "Paperclip",
    "orca": "Orca",
    "openrig": "OpenRig",
}

SCOPED_CONFIG_KINDS = frozenset({"openrig"})

OPENRIG_DEFAULT_PROFILE = {
    "title": "OpenRig",
    "host_label": "Scoped native queue",
    "base_url": "",
    "ui_url": "",
    "notes": "Server-managed OpenRig MCP connection; use owner-scoped native queue operations.",
}
