"""Offline retention inventory. There is deliberately no mutation mode."""
import argparse
import json
import os
import subprocess
import time
from functools import lru_cache

HELD = {
    "main", "HEAD", "fix/release-readiness-4-5",
    "fix/fleet-herdr-badge-review-remediation-20261030",
    "recovery/getzep-ce-guarded-adapter", "fleet-herdr-acceptance-2639",
}
PREFIXES = ("refs/heads/", "refs/remotes/origin/")


def git(*args):
    return subprocess.check_output(
        ["git", "--no-optional-locks", *args], text=True, errors="surrogateescape",
        env={**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_NO_REPLACE_OBJECTS": "1",
             "GIT_TERMINAL_PROMPT": "0", "GIT_LITERAL_PATHSPECS": "1"},
    ).rstrip("\n")


def compare(base, tip):
    """A patch match is advisory. A squash can also share final blobs and modes."""
    try:
        fork = git("merge-base", base, tip)
        if fork == tip:
            return "ancestor"
        paths = git("diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", fork, tip).split("\0")[:-1]
        if paths and len(paths) <= 256 and not git(
            "diff", "--no-ext-diff", "--no-renames", "--name-only", base, tip, "--", *paths
        ):
            return "same_changed_paths"
        if git("rev-list", "--merges", "--max-count=1", f"{base}..{tip}"):
            return "unique_or_unverified"
        patches = git("cherry", base, tip).splitlines()
        if patches and all(line.startswith("- ") for line in patches):
            return "patch_equivalent"
        return "unique_or_unverified"
    except (subprocess.CalledProcessError, OSError):
        return "unknown"


def inventory(days, now):
    base = git("rev-parse", "--verify", "refs/remotes/origin/main^{commit}")
    shallow = git("rev-parse", "--is-shallow-repository") != "false"
    dirty = bool(git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"))
    checked = {s[7:] for s in git("worktree", "list", "--porcelain", "-z").split("\0")
               if s.startswith("branch ")}
    lines = git("for-each-ref", "--format=%(refname) %(objectname) %(committerdate:unix)",
                *PREFIXES, "refs/recovery", "refs/recovered", "refs/archive", "refs/pr",
                "refs/pull", "refs/pr-skeptic", "refs/tmp", "refs/tags/archive").splitlines()
    refs = {line.split()[0]: line.split()[1] for line in lines}
    classify = lru_cache(None)(compare)
    rows = []
    for line in lines:
        ref, sha, *stamp = line.split()
        name = next((ref[len(p):] for p in PREFIXES if ref.startswith(p)), "")
        protected = (not name or name in HELD or
                     name.startswith(("archive/", "recovered/", "recovery/")) or
                     name.rsplit("/", 1)[-1] in HELD)
        expiry = int(stamp[0]) + days * 86400 if stamp else None
        reasons = [label for condition, label in (
            (protected, "protected"), (dirty, "dirty_checkout"),
            (shallow, "incomplete_history"), (ref in checked, "checked_out"),
            (not expiry or now < expiry, "retention_window"),
            (refs.get("refs/remotes/origin/" + name) != sha, "push_unverified"),
        ) if condition]
        match = "not_evaluated" if shallow or protected else classify(base, sha)
        if match != "ancestor":
            reasons.append("history_not_merged")
        rows.append(dict(ref=ref, sha=sha, expires_epoch=expiry, reasons=reasons,
                         equivalence=match, delete_allowed=False,
                         disposition="retain" if reasons else "review_only"))
    return dict(schema=1, dry_run=True, base=base, as_of_epoch=now, retention_days=days,
                refs=rows, limitation="Local origin snapshot only. Age uses commit time, not ref creation.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--days", type=int, default=90)
    args = parser.parse_args()
    if args.days < 1:
        parser.error("retention must be positive")
    print(json.dumps(inventory(args.days, int(time.time())), sort_keys=True, indent=2))
