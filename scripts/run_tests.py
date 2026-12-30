#!/usr/bin/env python3
"""
Run pytest in a stable way across environments:
- Disable auto plugin autoload (blocks problematic global plugins)
- Explicitly enable required plugins, including pytest-env and pytest-timeout

Usage:
  python scripts/run_tests.py [pytest args]
  # or
  ./scripts/run_tests.py -q
"""
import os
import sys


def main() -> int:
    # Only set if not explicitly overridden by user
    os.environ.setdefault("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1")
    # Ensure Django allows async operations during tests without requiring pytest-env
    os.environ.setdefault("DJANGO_ALLOW_ASYNC_UNSAFE", "true")
    # Use in-memory SQLite DB for tests to avoid filesystem pressure
    # and intermittent flush errors in constrained environments.
    os.environ.setdefault("DJANGO_TEST_DB_NAME", ":memory:")

    try:
        import pytest  # noqa: WPS433
    except Exception as exc:  # pragma: no cover
        print(f"Error: pytest not available: {exc}", file=sys.stderr)
        return 1

    # Build plugin list explicitly; allow optional plugins when available
    args = [
        "-p", "django",
        "-p", "asyncio",
        "-p", "pytest_mock",
        "-p", "pytest_env.plugin",
        "-p", "pytest_timeout",
    ]

    # If pytest-cov is installed, enable it so ini addopts like --cov work even with
    # PYTEST_DISABLE_PLUGIN_AUTOLOAD=1.
    try:
        import pytest_cov  # noqa: F401,WPS433

        args.extend(["-p", "pytest_cov"])
    except Exception:
        # Coverage plugin not available; proceed without it.
        pass

    args += sys.argv[1:]
    return int(pytest.main(args))


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
