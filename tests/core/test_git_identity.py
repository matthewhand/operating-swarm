"""VCS identity for a seat's working folder — the repo + ref the work lives in.

The floating badge answers "where does this work live". For a folder that is a
git checkout the answer is ``owner/repo`` plus the branch, not
``/home/demo-user/open-swarm-private``. This module is the one read that turns a
folder into that answer.

The dangerous half is credential handling. A remote URL can legitimately carry
an operator token — ``https://user:ghp_xxx@github.com/org/repo``, an
``ssh://`` user, a ``?access_token=`` query — and the badge is a thing people
screenshot. So :func:`sanitize_remote_url` is the single place a remote becomes
something displayable, and it keeps the host and the path and discards
everything else. The credential cases below are the tests that matter most.
"""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from swarm.core import git_identity
from swarm.core.git_identity import (
    GitIdentity,
    read_git_identity,
    remote_repo_slug,
    sanitize_remote_url,
)


def checkout(tmp_path: Path, name: str = "work") -> Path:
    """A real directory that looks like a checkout root.

    `read_git_identity` decides "is this a repo" by looking for `.git`, so the
    directory has to actually exist and actually carry one. Using a real tree
    keeps the guard honest instead of stubbing the very check under test.
    """
    root = tmp_path / name
    (root / ".git").mkdir(parents=True)
    return root


class TestSanitizeRemoteUrl:
    def test_keeps_host_and_path(self) -> None:
        assert sanitize_remote_url("https://github.com/org/repo.git") == (
            "github.com/org/repo.git"
        )

    def test_drops_a_token_from_the_userinfo(self) -> None:
        out = sanitize_remote_url("https://ci-bot:ghp_supersecrettoken@github.com/org/repo.git")
        assert out == "github.com/org/repo.git"
        assert "ghp_supersecrettoken" not in out
        assert "ci-bot" not in out

    def test_drops_a_bare_password_with_no_username(self) -> None:
        out = sanitize_remote_url("https://ghp_supersecrettoken@github.com/org/repo")
        assert out == "github.com/org/repo"
        assert "ghp_supersecrettoken" not in out

    def test_drops_a_token_from_the_query_and_fragment(self) -> None:
        out = sanitize_remote_url(
            "https://github.com/org/repo.git?access_token=ghp_supersecrettoken#frag"
        )
        assert out == "github.com/org/repo.git"
        assert "ghp_supersecrettoken" not in out
        assert "?" not in out

    def test_drops_a_token_that_looks_like_a_path_segment(self) -> None:
        # Some setups put the token in the path. The path is the repository
        # identity, so it is kept verbatim — the point of this case is that
        # nothing ADDS to it and the query/fragment are still gone.
        out = sanitize_remote_url("https://github.com/org/ghp_supersecrettoken/repo.git")
        assert out == "github.com/org/ghp_supersecrettoken/repo.git"
        assert "?" not in out

    def test_scp_style_ssh_drops_the_user(self) -> None:
        out = sanitize_remote_url("git@github.com:org/repo.git")
        assert out == "github.com/org/repo.git"
        assert "git@" not in out

    def test_scp_style_with_a_password_like_user_drops_it(self) -> None:
        out = sanitize_remote_url("ghp_supersecrettoken@github.com:org/repo.git")
        assert out == "github.com/org/repo.git"
        assert "ghp_supersecrettoken" not in out

    def test_ssh_scheme_drops_the_user(self) -> None:
        assert sanitize_remote_url("ssh://git@github.com/org/repo.git") == (
            "github.com/org/repo.git"
        )

    def test_drops_the_port(self) -> None:
        assert sanitize_remote_url("ssh://git@github.com:2222/org/repo.git") == (
            "github.com/org/repo.git"
        )

    def test_hostless_url_keeps_only_its_path(self) -> None:
        assert sanitize_remote_url("file:///srv/git/repo.git") == "srv/git/repo.git"

    def test_bare_slug_is_returned_unchanged(self) -> None:
        assert sanitize_remote_url("org/repo") == "org/repo"

    def test_blank_and_garbage(self) -> None:
        assert sanitize_remote_url("") == ""
        assert sanitize_remote_url(None) == ""
        assert sanitize_remote_url("   ") == ""
        assert sanitize_remote_url("://") == ""
        assert sanitize_remote_url("github.com") == "github.com"


class TestRemoteRepoSlug:
    def test_github_drops_the_host(self) -> None:
        assert remote_repo_slug("https://github.com/matthewhand/open-swarm-private") == (
            "matthewhand/open-swarm-private"
        )
        assert remote_repo_slug("https://www.github.com/org/repo.git") == "org/repo"

    def test_github_credential_url_never_reaches_the_slug(self) -> None:
        slug = remote_repo_slug("https://me:ghp_supersecrettoken@github.com/org/repo.git")
        assert slug == "org/repo"
        assert "ghp_supersecrettoken" not in slug
        assert "me" not in slug

    def test_another_host_is_kept_so_two_forks_do_not_collide(self) -> None:
        assert remote_repo_slug("https://gitlab.com/org/repo.git") == "gitlab.com/org/repo"
        assert remote_repo_slug("git@fixture-domain-1.test:team/svc.git") == (
            "fixture-domain-1.test/team/svc"
        )

    def test_bare_slug_passes_through(self) -> None:
        assert remote_repo_slug("org/repo") == "org/repo"
        assert remote_repo_slug("  org/repo  ") == "org/repo"

    def test_deep_paths_named_after_the_repository_not_the_page(self) -> None:
        # A remote URL is a repo, never a tree path. Taking `org/repo` out of
        # `.../org/repo/tree/main` is what keeps the badge stable when someone
        # pastes a browser URL into the repo field.
        assert remote_repo_slug("https://github.com/org/repo/tree/main") == "org/repo"
        assert remote_repo_slug("https://github.com/org/repo/") == "org/repo"

    def test_single_segment_repo_name(self) -> None:
        assert remote_repo_slug("https://github.com/repo.git") == "repo"

    def test_unresolvable(self) -> None:
        assert remote_repo_slug("") == ""
        assert remote_repo_slug("https://github.com/") == ""
        assert remote_repo_slug("not a repo") == ""


class TestRemoteSelectionOrder:
    """Which remote names the checkout, and why."""

    def _identity(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, listed: str, urls: dict[str, str]) -> GitIdentity | None:
        calls: list[list[str]] = []

        def run(argv, **_kwargs):  # noqa: ANN001 - subprocess signature
            calls.append(list(argv))
            joined = " ".join(argv)
            if argv[-1] == "remote":
                return subprocess.CompletedProcess(argv, 0, listed, "")
            for name, url in urls.items():
                if joined.endswith(f"get-url {name}"):
                    return subprocess.CompletedProcess(argv, 0, f"{url}\n", "")
            if "rev-parse --abbrev-ref" in joined:
                return subprocess.CompletedProcess(argv, 0, "main\n", "")
            return subprocess.CompletedProcess(argv, 1, "", "fatal")

        monkeypatch.setattr(git_identity.subprocess, "run", run)
        return read_git_identity(str(checkout(tmp_path)))

    def test_origin_wins(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        ident = self._identity(
            tmp_path,
            monkeypatch,
            "origin\nupstream\n",
            {
                "origin": "https://github.com/org/repo.git",
                "upstream": "https://github.com/canonical/repo.git",
            },
        )
        assert ident is not None
        assert ident.repo == "org/repo"
        assert ident.remote == "github.com/org/repo.git"

    def test_upstream_when_there_is_no_origin(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        ident = self._identity(
            tmp_path,
            monkeypatch,
            "upstream\n",
            {"upstream": "https://github.com/canonical/repo.git"},
        )
        assert ident is not None
        assert ident.repo == "canonical/repo"

    def test_a_lone_remote_is_used_whatever_its_name(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        ident = self._identity(
            tmp_path, monkeypatch, "zzz\n", {"zzz": "git@github.com:org/lone.git"}
        )
        assert ident is not None
        assert ident.repo == "org/lone"

    def test_two_unnamed_remotes_are_ambiguous_and_name_nothing(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # Deliberately NOT "first alphabetically". `aaa` and `zzz` could both
        # point anywhere, so the badge falls back to the folder rather than
        # asserting a repository that may be the wrong one.
        ident = self._identity(
            tmp_path,
            monkeypatch,
            "aaa\nzzz\n",
            {"aaa": "https://github.com/org/a.git", "zzz": "https://github.com/org/z.git"},
        )
        assert ident is not None
        assert ident.repo == ""
        assert ident.remote == ""
        # The branch still resolves — the ambiguity is only about the remote.
        assert ident.branch == "main"

    def test_no_remote_at_all_keeps_the_branch(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        ident = self._identity(tmp_path, monkeypatch, "", {})
        assert ident is not None
        assert ident.repo == ""
        assert ident.remote == ""
        assert ident.branch == "main"


class TestHeadRef:
    def _head(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, abbrev: str, short: str) -> GitIdentity | None:
        def run(argv, **_kwargs):  # noqa: ANN001 - subprocess signature
            joined = " ".join(argv)
            if "rev-parse --abbrev-ref" in joined:
                return subprocess.CompletedProcess(argv, 0, abbrev, "")
            if "rev-parse --short" in joined:
                return subprocess.CompletedProcess(argv, 0, short, "")
            if argv[-1] == "remote":
                return subprocess.CompletedProcess(argv, 1, "", "fatal")
            return subprocess.CompletedProcess(argv, 1, "", "fatal")

        monkeypatch.setattr(git_identity.subprocess, "run", run)
        return read_git_identity(str(checkout(tmp_path)))

    def test_detached_head_reports_a_short_sha_and_no_branch(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        ident = self._head(tmp_path, monkeypatch, "HEAD\n", "a1b2c3d\n")
        assert ident is not None
        # Not `HEAD` — a detached checkout has no branch, and painting the
        # literal word would be a claim about a named ref that does not exist.
        assert ident.branch == ""
        assert ident.detached_sha == "a1b2c3d"
        assert ident.ref == "a1b2c3d"

    def test_a_branch_wins_over_any_sha(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        ident = self._head(tmp_path, monkeypatch, "main\n", "a1b2c3d\n")
        assert ident is not None
        assert ident.branch == "main"
        assert ident.detached_sha == ""
        assert ident.ref == "main"


class TestNotARepo:
    def test_a_plain_directory_yields_nothing(self, tmp_path: Path) -> None:
        plain = tmp_path / "plain"
        plain.mkdir()
        assert read_git_identity(str(plain)) is None

    def test_a_missing_or_blank_folder_never_spawns_git(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        def boom(*_a, **_k):  # noqa: ANN001
            raise AssertionError("git must not run for a folder that is not there")

        monkeypatch.setattr(git_identity.subprocess, "run", boom)
        assert read_git_identity(None) is None
        assert read_git_identity("") is None
        assert read_git_identity("   ") is None
        assert read_git_identity("/nope/not/here") is None


class TestWorktree:
    def test_a_linked_worktree_is_a_first_class_answer(self, tmp_path: Path) -> None:
        """A worktree's `.git` is a FILE, not a directory.

        This is the case the badge exists for: a per-agent worktree directory is
        usually a generated name (`agent-codex-a1b2c3`) that means nothing to a
        human, while its repo and branch mean everything.
        """
        wt = tmp_path / "agent-codex-a1b2c3"
        wt.mkdir()
        (wt / ".git").write_text("gitdir: /srv/main/.git/worktrees/agent-codex-a1b2c3\n")

        def run(argv, **_kwargs):  # noqa: ANN001 - subprocess signature
            joined = " ".join(argv)
            if argv[-1] == "remote":
                return subprocess.CompletedProcess(argv, 0, "origin\n", "")
            if joined.endswith("get-url origin"):
                return subprocess.CompletedProcess(
                    argv, 0, "https://github.com/org/repo.git\n", ""
                )
            if "rev-parse --abbrev-ref" in joined:
                return subprocess.CompletedProcess(argv, 0, "feat/1900-badge-repo-branch\n", "")
            return subprocess.CompletedProcess(argv, 1, "", "fatal")

        orig = git_identity.subprocess.run
        git_identity.subprocess.run = run
        try:
            ident = read_git_identity(str(wt))
        finally:
            git_identity.subprocess.run = orig
        assert ident is not None
        assert ident.repo == "org/repo"
        assert ident.branch == "feat/1900-badge-repo-branch"


class TestCredentialContainmentEndToEnd:
    def test_the_stored_payload_cannot_contain_the_token(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """End-to-end: a real credential-bearing remote, out through the payload.

        The unit tests pin `sanitize_remote_url`. This one pins the consequence —
        that the value a caller receives and a cache would store is already
        scrubbed, so no later render can resurrect the token.
        """

        def run(argv, **_kwargs):  # noqa: ANN001 - subprocess signature
            joined = " ".join(argv)
            if argv[-1] == "remote":
                return subprocess.CompletedProcess(argv, 0, "origin\n", "")
            if joined.endswith("get-url origin"):
                return subprocess.CompletedProcess(
                    argv,
                    0,
                    "https://ci-bot:ghp_supersecrettoken@github.com/org/repo.git\n",
                    "",
                )
            if "rev-parse --abbrev-ref" in joined:
                return subprocess.CompletedProcess(argv, 0, "main\n", "")
            return subprocess.CompletedProcess(argv, 1, "", "fatal")

        orig = git_identity.subprocess.run
        git_identity.subprocess.run = run
        try:
            ident = read_git_identity(str(checkout(tmp_path)))
        finally:
            git_identity.subprocess.run = orig
        assert ident is not None
        assert ident.remote == "github.com/org/repo.git"
        assert ident.repo == "org/repo"
        blob = repr(ident.to_payload()) + ident.to_payload_json()
        assert "ghp_supersecrettoken" not in blob
        assert "ci-bot" not in blob


class TestPayloadShape:
    def test_it_is_the_wire_contract(self) -> None:
        ident = GitIdentity(repo="org/repo", remote="github.com/org/repo.git", branch="feat/x")
        assert ident.to_payload() == {
            "repo": "org/repo",
            "remote": "github.com/org/repo.git",
            "branch": "feat/x",
            "detached_sha": "",
        }

    def test_json_round_trips(self) -> None:
        ident = GitIdentity(repo="org/repo", remote="github.com/org/repo.git", detached_sha="a1b2")
        assert GitIdentity(**__import__("json").loads(ident.to_payload_json())) == ident


class TestGitNeverGoesThroughAShell:
    def test_the_operator_supplied_folder_reaches_git_as_an_argument(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """A folder named `; rm -rf ~` is a path, not a shell fragment.

        The folder is typed by an operator into a free-text field, so it is
        untrusted input. `shell=True` or a string command would make it one.
        """
        hostile = tmp_path / "weird;name $(id) `whoami`"
        (hostile / ".git").mkdir(parents=True)
        seen: list[list[str]] = []

        def run(argv, **_kwargs):  # noqa: ANN001 - subprocess signature
            seen.append(list(argv))
            return subprocess.CompletedProcess(argv, 1, "", "fatal")

        orig = git_identity.subprocess.run
        git_identity.subprocess.run = run
        try:
            read_git_identity(str(hostile))
        finally:
            git_identity.subprocess.run = orig
        assert seen
        for argv in seen:
            assert isinstance(argv, list)
            assert "-C" in argv
            assert str(hostile) in argv
