"""Install core, or an explicit set of declared Python extras, in the image."""

from __future__ import annotations

import argparse
import subprocess
import sys
import tomllib
from pathlib import Path


def install_target(extras: str, project: dict) -> str:
    """Reject misspelled/empty extra names instead of pip's warning-only fallback."""
    if not extras.strip():
        return "."
    names = [name.strip() for name in extras.split(",")]
    declared = project["project"].get("optional-dependencies", {})
    unknown = [name for name in names if name not in declared]
    if unknown:
        raise ValueError(
            f"Unknown PYTHON_EXTRAS: {', '.join(repr(n) for n in unknown)}"
        )
    return f".[{','.join(dict.fromkeys(names))}]"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--extras", default="")
    args = parser.parse_args()
    project = tomllib.loads(Path("pyproject.toml").read_text(encoding="utf-8"))
    try:
        target = install_target(args.extras, project)
    except ValueError as exc:
        parser.error(str(exc))
    subprocess.run(
        [sys.executable, "-m", "pip", "install", "--no-cache-dir", target],
        check=True,
    )


if __name__ == "__main__":
    main()
