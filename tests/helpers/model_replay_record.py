"""Explicit local-only model replay recording configuration."""
from pathlib import Path
from urllib.parse import urlsplit
import psutil

def read_recording_config():
    path = Path(".env.test.local")
    if not path.is_file():
        raise SystemExit("Missing .env.test.local; no recording performed.")
    values = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        name, sep, value = line.partition("=")
        if not sep or name not in {"SWARM_TEST_MODEL_BASE", "SWARM_TEST_MODEL_ID"} or name in values:
            raise SystemExit("Invalid test-only recording configuration.")
        values[name] = value.strip()
    base = values.get("SWARM_TEST_MODEL_BASE", "")
    model = values.get("SWARM_TEST_MODEL_ID", "")
    parsed = urlsplit(base)
    if (parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or not parsed.port
            or parsed.username or parsed.password or parsed.query or parsed.fragment
            or parsed.path not in {"", "/"} or not model):
        raise SystemExit("Recording requires a direct numeric loopback HTTP model endpoint and model ID.")
    # This is not a general proxy/alias recording path. Require the bound
    # local listener itself to be a llama-server process, with no redirects.
    try:
        direct = [c for c in psutil.net_connections(kind="tcp")
                  if c.status == psutil.CONN_LISTEN and c.laddr
                  and c.laddr.ip == parsed.hostname and c.laddr.port == parsed.port and c.pid]
        names = {psutil.Process(c.pid).name() for c in direct}
    except (psutil.Error, OSError):
        raise SystemExit("Could not verify direct local model listener.") from None
    if names != {"llama-server"}:
        raise SystemExit("Configured listener is not a verified llama-server process.")
    return base.rstrip("/"), model
