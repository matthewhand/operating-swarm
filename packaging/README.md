# `packaging/` — separately published distributions

Publishable distributions that are built from their own directory rather than
from the repository root. One is here:
[`open-swarm-alias/`](./open-swarm-alias/).

The product wheel is not one of them. It is built from the root
`pyproject.toml`, where `[tool.hatch.build.targets.wheel]` lists
`packages = ["src/swarm"]`. Everything in this directory is a distribution with
its own build context and its own publish decision.

| Directory | Distribution | What it is |
|---|---|---|
| [`open-swarm-alias/`](./open-swarm-alias/) | `open-swarm` on PyPI | A deprecation alias. It depends on `os-core` and ships nothing of its own. |

## `open-swarm-alias/`

| Path | Role |
|---|---|
| [`pyproject.toml`](./open-swarm-alias/pyproject.toml) | hatchling build; project `open-swarm`, requires Python 3.12+, MIT, classified `Development Status :: 7 - Inactive`, single dependency `os-core`. |
| [`README.md`](./open-swarm-alias/README.md) | The rename banner that ships as the distribution's long description. |

Two details in the manifest are load-bearing and easy to undo by accident:

- **No `[project.scripts]`.** Console scripts belong to `os-core`. Adding one
  here would put a second, quieter copy of the CLI on the path.
- **`bypass-selection = true` on the wheel target.** The package has no modules
  to collect; without that flag the build has nothing to put in the wheel.

## What asserts on it

`tests/unit/test_req888_open_swarm_pypi_alias.py` reads both files and asserts
the name, a version above the last real release, the inactive classifier, the
`os-core` dependency, the absence of any console script, and that the README
stays a banner rather than a product description. A wording change to the
banner or a dependency bump is a change to what a test claims about the
published package — run it and say so.

Publishing is an operator action, and the stub is not uploaded until `os-core` is
on PyPI. The historical release is not yanked; existing pins still resolve.

## Not to be confused with `scripts/packaging/`

[`scripts/packaging/`](../scripts/packaging/) holds PyInstaller build helpers for
frozen executables — a bulk build script a `Makefile` target calls, and a
runtime hook consumed by the frozen build spec. Both directories are named
"packaging" and neither is a distributable artefact. The test for that
directory is documented in `scripts/README.md`.

## Adding a distribution

One directory per publishable distribution, with its own manifest, its own
README, and a test that states what the published package must and must not
contain. Never add a second home for the product wheel here: the root
`pyproject.toml` is what builds `os-core`, and a copy beside it will drift.