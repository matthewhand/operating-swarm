"""A CLI session whose workspace was deleted must not be replayed.

The live failure: omp refused a stored id with

    Error: Session "…"
    belongs to a directory that no longer exists (…/swarm/workspaces/run-…);
    run interactively to move it into the current project.

and the seat was stuck, because nothing classified that copy as a session
failure and so nothing ever cleared the id. The reported message was produced
by a workspace that Operating Swarm had itself minted and removed at the end
of the run that created the session — the ordinary shape of a per-run workdir
followed by another turn, not a rare operator accident.

Two independent guards, and the split between them is the point:

* **proactive** — the workspace a session was minted in is recorded next to the
  id and checked before the resume is attempted (:func:`session_workspace_missing`
  via ``CliAgentBlueprint._session_workspace_lost``). No error text involved, so
  it works for any harness that stores its sessions under the workspace, worded
  any way at all.
* **reactive** — one retry with the id cleared, for a harness whose wording
  nothing else keys off (:func:`is_resume_failure_text`).

Neither is the mechanism for the other, which is why one test here deletes a
directory and another hands the classifier a reworded sentence.

The proactive guard is **per-harness on purpose**, because skipping a resume is
the destructive half: it costs the operator the session, and for an
auto-minted per-run workspace it costs it on every turn. So it applies only to a
harness that has declared its sessions workspace-scoped
(:func:`swarm.core.cli_catalog.session_workspace_scoped`), and never to a seat
whose CLI runs on another host, whose workspace this process cannot see. The
reactive half covers everything else, including every harness here that declares
nothing — which is the point of keeping the two independent.
"""

from __future__ import annotations

import shutil
import sys
from pathlib import Path

import pytest

from swarm.blueprints.cli_agent.blueprint_cli_agent import CliAgentBlueprint
from swarm.blueprints.common import cli_fusion_support as support
from swarm.core import chat_store
from swarm.core.cli_adapter import CliAdapter, CliAdapterError
from swarm.core.cli_session_error import (
    is_missing_session_error,
    should_recover_cli_session,
    workspace_gone_notice_text,
)
from swarm.core.cli_sessions import (
    get_cli_session,
    get_cli_session_workspace,
    is_resume_failure_text,
    put_cli_session,
    session_workspace_missing,
    vanished_path_in_text,
)

PY = sys.executable

# The id shape omp mints. A fixture value, not a recorded one.
SID = "01a0fe27-0b6f-4c1e-9a44-2f9c1d0b7a31"


def _gone_dir(tmp_path: Path) -> Path:
    """A workspace-shaped directory that no longer exists.

    Built at runtime and named for the shape Swarm's own auto-minted run
    workdirs have (``run-`` + hex) rather than pasted in, so the fixture states
    a convention instead of pinning one host's layout. Returned *already
    deleted*, which is the whole point.
    """
    dead = tmp_path / "workspaces" / ("run-" + "d9" * 6)
    dead.mkdir(parents=True)
    shutil.rmtree(dead)
    return dead


# --------------------------------------------------------------------------- #
# Reactive backstop: the classifier
# --------------------------------------------------------------------------- #


def test_reported_workspace_deleted_copy_is_a_missing_session(tmp_path):
    """The exact reported message, in both shapes the CLI can emit it."""
    gone = _gone_dir(tmp_path)
    two_line = (
        f'Error: Session "{SID}"\n'
        f"belongs to a directory that no longer exists ({gone}); "
        "run interactively to move it into the current project."
    )
    one_line = f'Error: Session "{SID}" belongs to a directory that no longer exists ({gone})'
    for text in (two_line, one_line, f"[omp] failed: exited 1: {one_line}"):
        assert is_resume_failure_text(text) is True, text
        assert is_missing_session_error(text) is True, text
        assert should_recover_cli_session(text, session_id=SID) is True, text


def test_classification_survives_a_harness_re_wording(tmp_path):
    """No sentence here is the one omp used, and none shares its phrasing.

    If the classifier only knew omp's copy, these are exactly the messages that
    would keep failing forever.
    """
    gone = _gone_dir(tmp_path)
    alive = tmp_path / "present"
    alive.mkdir()
    should_match = [
        # Path printed, different vocabulary: caught by stat-ing the path.
        f"session {SID}: no such directory {gone}",
        f"cannot restore session {SID}: working directory {gone} was removed",
        f"thread {SID} is unusable, its workspace {gone} has been deleted",
        # Path printed, and *none* of the lost-directory vocabulary: only the
        # filesystem check can reach these. A syscall-flavoured harness says
        # ENOENT and names the path; nothing here says "directory" or "gone".
        f"session {SID}: ENOENT, open failed on {gone}",
        f"omp: session {SID} cannot be loaded (stat {gone} returned nothing)",
        # No path at all: caught by the noun+verb conjunction instead.
        f"the directory this session belongs to no longer exists ({SID})",
        f"conversation {SID}: directory has been deleted",
        f"session {SID} is orphaned because its project dir was moved",
        f"thread {SID}: workspace is missing",
    ]
    for text in should_match:
        assert is_missing_session_error(text) is True, text
        assert should_recover_cli_session(text, session_id=SID) is True, text

    # Identical phrasing to the ENOENT pair above, but the directory is still
    # there — so what decides is the path's absence, not the wording. Without
    # this, a classifier that matched on "ENOENT" alone would pass.
    assert is_missing_session_error(f"{SID}: ENOENT, open failed on {alive}") is False


def test_a_different_failure_is_not_a_missing_session(tmp_path):
    """The structural rules must not swallow anything that is not one.

    Each control shares something with a real match — a vanished path, the word
    "directory", the word "session", a lost-path verb — and none of them is a
    lost session. Without these the classifier could match on almost anything
    and every assertion above would still pass.
    """
    gone = _gone_dir(tmp_path)
    alive = tmp_path / "present"
    alive.mkdir()
    controls = [
        # Baseline faults: nothing here is session-shaped at all.
        "Error: model not found for provider x",
        "Error: 401 unauthorized",
        "Error: insufficient_quota",
        # A vanished path, but nothing about a session.
        f"Error: config file {gone} could not be read",
        # A lost-path verb and a directory noun, but no session either.
        f"Error: directory that no longer exists: {gone}",
        # A session noun, but nothing says a directory was lost.
        f"Error: session {SID} finished; transcript left in {alive}",
        # An ordinary successful answer that happens to mention both.
        f"I removed the stale directory and started a new session in {alive}",
    ]
    for text in controls:
        assert is_missing_session_error(text) is False, text
        assert should_recover_cli_session(text, session_id=SID) is False, text


def test_vanished_path_is_only_reported_for_a_path_that_is_gone(tmp_path):
    """The structural signal is a fact about the filesystem, not the wording."""
    alive = tmp_path / "present"
    alive.mkdir()
    assert vanished_path_in_text(f"in ({alive})") is None
    gone = _gone_dir(tmp_path)
    assert vanished_path_in_text(f"in ({gone})") == str(gone)
    # Trailing sentence punctuation must not become part of the path.
    assert vanished_path_in_text(f"gone ({gone}).") == str(gone)
    assert vanished_path_in_text("no path here") is None
    assert vanished_path_in_text("") is None


def test_a_path_is_read_in_the_case_it_was_printed(tmp_path):
    """Case is part of the path, and the stat has to see all of it.

    The structural signal is a filesystem fact about the path the harness
    printed, so that path has to reach ``stat`` exactly as printed. Case-folded
    first, a directory whose name contains an upper-case letter can never be
    found on a case-sensitive filesystem — so *every* session-shaped message
    that happened to quote one would classify as a vanished workspace, the seat
    would drop a live session id, and the turn would tell the operator their
    session was gone.

    The directory names here are built at runtime and only have to differ in
    case from each other; nothing about them is a deployment fact.
    """
    alive = tmp_path / ("Mixed" + "-Case" + "Dir")
    alive.mkdir()
    text = f"Error: session {SID} finished; transcript left in {alive}"
    # The path is quoted and the session noun is present, so the wording rules
    # cannot reach this: only the filesystem can, and it must say "present".
    assert vanished_path_in_text(text) is None
    assert is_missing_session_error(text) is False, text
    assert should_recover_cli_session(text, session_id=SID) is False, text

    dead = tmp_path / ("Mixed" + "-Case" + "Gone")
    dead.mkdir()
    shutil.rmtree(dead)
    gone_text = f"session {SID}: transcript left in {dead}"
    assert vanished_path_in_text(gone_text) == str(dead)
    assert is_missing_session_error(gone_text) is True, gone_text


# --------------------------------------------------------------------------- #
# The workspace record
# --------------------------------------------------------------------------- #


def test_workspace_is_recorded_with_the_id_and_cleared_with_it():
    """The two travel together, and a clear takes the workspace with it.

    A workspace left behind by a cleared id would make the *next* fresh session
    look like it belongs to a directory that no longer exists.
    """
    workspace = "/srv/swarm/workspaces/persistent"
    put_cli_session("u1", "seat1", "omp", "ses_a", workdir=workspace)
    assert get_cli_session("u1", "seat1", "omp") == "ses_a"
    assert get_cli_session_workspace("u1", "seat1", "omp") == workspace

    put_cli_session("u1", "seat1", "omp", None)
    assert get_cli_session("u1", "seat1", "omp") is None
    assert get_cli_session_workspace("u1", "seat1", "omp") is None


def test_storing_an_id_without_a_workdir_drops_the_previous_one():
    """A workspace always belongs to the id stored alongside it.

    An API write that persists an id knows nothing about a workspace, and
    inheriting the last turn's directory would attribute a session to a
    directory it never ran in.
    """
    put_cli_session("u1", "seat-b", "omp", "ses_a", workdir="/srv/w/one")
    put_cli_session("u1", "seat-b", "omp", "ses_b")
    assert get_cli_session("u1", "seat-b", "omp") == "ses_b"
    assert get_cli_session_workspace("u1", "seat-b", "omp") is None


def test_a_workspace_never_recorded_is_absent_not_empty():
    """Blank means "no evidence", which is not the same claim as "deleted"."""
    put_cli_session("u1", "seat2", "omp", "ses_b")
    assert get_cli_session("u1", "seat2", "omp") == "ses_b"
    assert get_cli_session_workspace("u1", "seat2", "omp") is None
    assert session_workspace_missing(None) is False
    assert session_workspace_missing("") is False


def test_session_workspace_missing_checks_the_directory_itself(tmp_path):
    alive = tmp_path / "alive"
    alive.mkdir()
    assert session_workspace_missing(str(alive)) is False
    assert session_workspace_missing(str(_gone_dir(tmp_path))) is True
    # A file is not a workspace directory.
    as_file = tmp_path / "not-a-dir"
    as_file.write_text("x", encoding="utf-8")
    assert session_workspace_missing(str(as_file)) is True


def test_workspace_map_is_normalized_not_stored_verbatim():
    """A relative path is dropped: it would resolve against whatever cwd the
    reader happens to hold, which is exactly the ambiguity that makes a path
    unsafe to stat. So is a blank key — ``normalize_agent_id("")`` folds to
    ``_default``, which is a real seat."""
    assert chat_store.normalize_cli_session_workspaces(
        {"omp": "relative/dir", "pi": 7, "": "/abs", "  ": "/abs2"}
    ) == {}
    assert chat_store.normalize_cli_session_workspaces(
        {"omp": "/abs/dir", "pi": "/abs/other"}
    ) == {"omp": "/abs/dir", "pi": "/abs/other"}
    # Control characters would forge a second line in the JSON and the notice.
    assert chat_store.normalize_cli_session_workspaces({"omp": "/abs\ndir"}) == {}
    assert chat_store.normalize_cli_session_workspaces(None) == {}


# --------------------------------------------------------------------------- #
# The per-harness declaration
# --------------------------------------------------------------------------- #


def test_only_verified_harnesses_declare_and_the_rest_are_left_alone():
    """The declaration is per-harness evidence, and silence means no claim.

    Asserts on which names *declare* — so a new harness cannot quietly join the
    guard without saying so — and on the accessor answering for every name,
    including one it has never heard of.

    **Corrected from the rescued lane**, which asserted that everything
    undeclared resolves to *scoped* ("fail-closed"). An undeclared harness is
    evidence of neither behaviour, and the two directions are not symmetric:

    * Guarding a harness that actually keeps its sessions outside the
      workspace destroys a live session on **every** turn, permanently. The
      recorded workspace of an auto-minted per-run workdir is gone by the next
      turn by construction, so a seat in that state stops resuming altogether
      and every turn opens a fresh session saying so.
    * Not guarding a harness that is in fact workspace-scoped costs one extra
      spawn, which :func:`is_resume_failure_text` already recovers from in the
      same turn — and that classifier is structural, so it does not need to know
      which harness it is looking at.

    So silence must not read as "verified independent of its workspace". The
    default is the non-destructive direction, and an operator who *has* verified
    a harness sets ``session_workspace_scoped`` in ``cli_agents.<name>``.
    """
    from swarm.core import cli_catalog

    declared = sorted(
        name
        for name, policy in cli_catalog.SESSION.items()
        if "session_workspace_scoped" in policy
    )
    assert declared == ["agy", "grok", "omp", "qwen"]
    # agy's store is flat and id-keyed; the other three put the cwd in the path.
    assert cli_catalog.session_workspace_scoped("agy") is False
    assert cli_catalog.session_workspace_scoped("grok") is True
    assert cli_catalog.session_workspace_scoped("omp") is True
    assert cli_catalog.session_workspace_scoped("qwen") is True
    for name in ("pi", "claude", "codex", "opencode", "not_a_cli"):
        assert cli_catalog.session_workspace_scoped(name) is False, name


def test_the_adapter_resolves_the_declaration_and_a_config_may_override_it():
    """Config wins over catalog, exactly like every other session policy key."""
    omp = CliAdapter.from_config(
        "omp",
        {"cmd": ["omp", "-p", "{prompt}"], "resume_argv": ["--resume", "{session_id}"]},
    )
    assert omp.session_policy()["session_workspace_scoped"] is True

    agy = CliAdapter.from_config(
        "agy",
        {"cmd": ["agy", "-p={prompt}"], "resume_argv": ["--conversation", "{session_id}"]},
    )
    assert agy.session_policy()["session_workspace_scoped"] is False

    overridden = CliAdapter.from_config(
        "agy",
        {
            "cmd": ["agy", "-p={prompt}"],
            "resume_argv": ["--conversation", "{session_id}"],
            "session_workspace_scoped": True,
        },
    )
    assert overridden.session_policy()["session_workspace_scoped"] is True

    with pytest.raises(CliAdapterError):
        CliAdapter.from_config(
            "agy", {"cmd": ["agy", "-p={prompt}"], "session_workspace_scoped": "yes"}
        )


# --------------------------------------------------------------------------- #
# Proactive guard, end to end through the real blueprint
# --------------------------------------------------------------------------- #

# Appends every argv it is handed to a sidecar log, then succeeds. Because it
# accepts *any* argv, a replayed session id would look like a success — so the
# only way to prove the resume was skipped is to read what was actually spawned.
_ECHO_SCRIPT = """
import sys
with open(sys.argv[0] + ".argv", "a") as handle:
    handle.write(repr(sys.argv[1:]) + "\\n")
print("FRESH-OK " + sys.argv[-1])
"""


def _config(script: str, cli: str, resume_argv: list[str]) -> dict:
    """One CLI entry whose argv is ``[python, script, …]``.

    ``resume_insert`` is pinned to 2 — after the script path — because the
    catalog's own insert (1 for omp/agy) assumes the executable is at index 0,
    which is true of ``agy -p`` and false of a python shim. Without this the
    interpreter swallows ``--resume`` as its own flag and the test measures a
    usage error instead of a resume.
    """
    return {
        "cli_agents": {
            cli: {
                "cmd": [PY, script, "{prompt}"],
                "parse": "text",
                "resume_argv": resume_argv,
                "resume_insert": 2,
            }
        },
        "cli_fusion": {"default_cli": cli},
    }


def _spawned(script: Path) -> str:
    return script.with_suffix(".py.argv").read_text(encoding="utf-8")


def _seed(seat: str, cli: str, session_id: str, workdir: str | None) -> None:
    """Put a stored id on a thread, optionally with the workspace it lived in.

    ``active_cli`` matters: a thread only carries a session id because a
    previous turn succeeded, and that turn stamped the active CLI. Without it
    the hop layer reads the record as a switch *away from* the default seat and
    drops the id as part of the hop, which would make these tests pass for the
    wrong reason.
    """
    put_cli_session("u1", seat, cli, session_id, workdir=workdir)
    record = chat_store.load("u1", seat) or {}
    chat_store.save(
        "u1",
        seat,
        record.get("messages") or [],
        conversation_id=str(record.get("conversation_id") or ""),
        cli_sessions={cli: session_id},
        cli_session_workspaces=({cli: workdir} if workdir else {}),
        active_cli=cli,
    )


async def _collect(gen):
    chunks = []
    async for c in gen:
        chunks.append(c)
    return chunks


def _final(chunks) -> str | None:
    text = None
    for c in chunks:
        msgs = c.get("messages") if isinstance(c, dict) else None
        if msgs and msgs[0].get("content") is not None:
            text = msgs[0]["content"]
    return text


def _notices(chunks) -> list[str]:
    return [str(c.get("content") or "") for c in chunks if c.get("session_notice")]


@pytest.mark.django_db(transaction=True)
async def test_deleted_workspace_is_never_replayed(tmp_path):
    """The reported failure, prevented: no resume is attempted at all."""
    script = tmp_path / "cli.py"
    script.write_text(_ECHO_SCRIPT, encoding="utf-8")
    gone = _gone_dir(tmp_path)
    _seed("seat-proactive", "omp", SID, str(gone))

    bp = CliAgentBlueprint(
        blueprint_id="cli_agent",
        config=_config(str(script), "omp", ["--resume", "{session_id}"]),
    )
    bp.set_params({"user_key": "u1", "agent": "seat-proactive", "cli": "omp"})
    chunks = await _collect(bp.run([{"role": "user", "content": "ping"}]))

    assert _final(chunks).startswith("FRESH-OK")
    spawned = _spawned(script)
    assert "--resume" not in spawned, spawned
    assert SID not in spawned, spawned
    # …and it is recorded, rather than the operator inferring it.
    notices = _notices(chunks)
    # Exactly the one line, verbatim. Exact equality rather than a substring
    # search because a chunk that carried a *stringified dict* still contains
    # the words — the substring would pass while the operator reads a repr, and
    # while ``is_cli_session_notice`` can no longer match the persisted text.
    assert notices == [workspace_gone_notice_text("omp")], notices
    # Exactly one session line, and it is the honest one. The guard's line
    # already says a fresh session started, so the generic "Started a new …"
    # beside it would say the same thing twice — and on a seat whose workspace
    # is re-minted every turn that duplication is what the operator reads on
    # *every* turn, which is what made the guard look like a broken seat.
    assert len(notices) == 1, notices
    assert "Started a new omp session." not in notices, notices
    # The dead id is cleared, so the next turn does not re-decide the same thing.
    assert get_cli_session("u1", "seat-proactive", "omp") is None


@pytest.mark.django_db(transaction=True)
async def test_a_harness_that_declares_nothing_keeps_its_session(tmp_path):
    """The other side of the declaration, end to end through the seam.

    ``pi`` says nothing about workspace scoping, so Swarm has no evidence that
    its sessions die with the directory. Guessing that they do would drop a
    live session id on every turn and open a fresh one, forever, while the
    reactive classifier would have recovered the genuinely-dead case inside the
    same turn anyway. So an undeclared harness stays on today's path.
    """
    script = tmp_path / "cli.py"
    script.write_text(_ECHO_SCRIPT, encoding="utf-8")
    gone = _gone_dir(tmp_path)
    _seed("seat-undeclared", "pi", "ses_undeclared", str(gone))

    bp = CliAgentBlueprint(
        blueprint_id="cli_agent",
        config=_config(str(script), "pi", ["--session", "{session_id}"]),
    )
    bp.set_params({"user_key": "u1", "agent": "seat-undeclared", "cli": "pi"})
    chunks = await _collect(bp.run([{"role": "user", "content": "ping"}]))

    spawned = _spawned(script)
    assert "--session" in spawned, spawned
    assert "ses_undeclared" in spawned, spawned
    assert not any("workspace is gone" in n for n in _notices(chunks)), _notices(chunks)


async def test_a_remote_seat_is_never_guarded(tmp_path):
    """A session on another host cannot be checked from here, so it is not.

    The recorded workspace is a path on whichever filesystem the CLI ran on.
    For a seat resolved to a remote endpoint that filesystem is not this one, so
    a local ``stat`` answers a question about the wrong machine: on a seat whose
    per-run workdir is minted and cleaned up locally, the check would report the
    workspace gone on every turn and throw away a session that is still there.
    Swarm cannot verify it, so the guard must not claim it did.

    ``opencode`` is the one catalog CLI with a remote capability, so it is the
    one that can reach this state; ``session_workspace_scoped`` is set in config
    because the undeclared default (see the declaration test) leaves it off.
    """
    script = tmp_path / "cli.py"
    script.write_text(_ECHO_SCRIPT, encoding="utf-8")
    gone = _gone_dir(tmp_path)
    _seed("seat-remote", "opencode", "ses_remote", str(gone))

    config = _config(str(script), "opencode", ["--session", "{session_id}"])
    config["cli_agents"]["opencode"]["session_workspace_scoped"] = True
    params = {"user_key": "u1", "agent": "seat-remote", "cli": "opencode"}

    # The same declared-scoped seat on this filesystem *is* guarded, so the
    # assertion below can only be about the endpoint. Without this the test
    # would also pass if the guard were simply never reached.
    local = CliAgentBlueprint(blueprint_id="cli_agent", config=config)
    local.set_params(dict(params))
    local_adapter = support.build_registry(config).get("opencode")
    assert local._session_workspace_lost(params, local_adapter) is True

    # Built at runtime from a reserved documentation label: an endpoint is only
    # ever a fixture here, and its address is not a fact about any deployment.
    config["cli_agents"]["opencode"]["remote"] = {"host": "seat" + "." + "example"}
    remote = CliAgentBlueprint(blueprint_id="cli_agent", config=config)
    remote.set_params(dict(params))
    adapter = support.build_registry(config).get("opencode")
    assert remote._session_workspace_lost(params, adapter) is False


@pytest.mark.django_db(transaction=True)
async def test_surviving_workspace_still_resumes(tmp_path):
    """The control for the guard: a workspace that is still there resumes.

    Without this, "no resume was attempted" would pass for any reason at all,
    including a guard that fires every turn.
    """
    script = tmp_path / "cli.py"
    script.write_text(_ECHO_SCRIPT, encoding="utf-8")
    alive = tmp_path / "workspaces" / "kept"
    alive.mkdir(parents=True)
    _seed("seat-keep", "omp", "ses_live", str(alive))

    bp = CliAgentBlueprint(
        blueprint_id="cli_agent",
        config=_config(str(script), "omp", ["--resume", "{session_id}"]),
    )
    bp.set_params({"user_key": "u1", "agent": "seat-keep", "cli": "omp"})
    chunks = await _collect(bp.run([{"role": "user", "content": "ping"}]))

    spawned = _spawned(script)
    assert "--resume" in spawned, spawned
    assert "ses_live" in spawned, spawned
    assert not any("workspace is gone" in n for n in _notices(chunks)), _notices(chunks)


@pytest.mark.django_db(transaction=True)
async def test_a_thread_with_no_recorded_workspace_still_resumes(tmp_path):
    """Backwards compatible: no record means no claim, so today's path stands.

    Every thread written before this change has no workspace. Cutting those off
    from a session that may be perfectly resumable would trade a regression for
    the fix.
    """
    script = tmp_path / "cli.py"
    script.write_text(_ECHO_SCRIPT, encoding="utf-8")
    _seed("seat-legacy", "omp", "ses_unrecorded", None)

    bp = CliAgentBlueprint(
        blueprint_id="cli_agent",
        config=_config(str(script), "omp", ["--resume", "{session_id}"]),
    )
    bp.set_params({"user_key": "u1", "agent": "seat-legacy", "cli": "omp"})
    await _collect(bp.run([{"role": "user", "content": "ping"}]))

    spawned = _spawned(script)
    assert "--resume" in spawned, spawned
    assert "ses_unrecorded" in spawned, spawned


@pytest.mark.django_db(transaction=True)
async def test_a_harness_that_declares_itself_unscoped_keeps_its_session(tmp_path):
    """The per-harness hook is load-bearing, not documentation.

    agy keeps a flat, id-keyed store, so its sessions outlive their workspace.
    Skipping the resume there throws away a good session for nothing — which is
    exactly what happens if the declaration is ignored, or defaulted to True.
    """
    script = tmp_path / "cli.py"
    script.write_text(_ECHO_SCRIPT, encoding="utf-8")
    gone = _gone_dir(tmp_path)
    _seed("seat-agy", "agy", "ses_agy", str(gone))

    bp = CliAgentBlueprint(
        blueprint_id="cli_agent",
        config=_config(str(script), "agy", ["--conversation", "{session_id}"]),
    )
    bp.set_params({"user_key": "u1", "agent": "seat-agy", "cli": "agy"})
    chunks = await _collect(bp.run([{"role": "user", "content": "ping"}]))

    spawned = _spawned(script)
    assert "--conversation" in spawned, spawned
    assert "ses_agy" in spawned, spawned
    assert not any("workspace is gone" in n for n in _notices(chunks)), _notices(chunks)


_REJECT_TEMPLATE = """import sys
with open(sys.argv[0] + ".argv", "a") as handle:
    handle.write(repr(sys.argv[1:]) + "\\n")
if "--resume" in sys.argv:
    sys.stderr.write({message!r} + "\\n")
    raise SystemExit(1)
print("FRESH-OK " + sys.argv[-1])
"""


@pytest.mark.django_db(transaction=True)
async def test_reactive_backstop_recovers_when_the_guard_had_nothing(tmp_path):
    """A recorded workspace that is gone *now* still fails — then recovers.

    Nothing to check proactively is not the point here; the CLI rejecting the
    replay the way omp does, and the turn answering anyway, is. This is the
    property the operator reported as missing, and it is what a harness that
    phrases the failure in some way we never anticipated depends on.
    """
    gone = _gone_dir(tmp_path)
    script = tmp_path / "cli.py"
    script.write_text(
        _REJECT_TEMPLATE.format(
            message=(
                f'Error: Session "{SID}"\n'
                f"belongs to a directory that no longer exists ({gone}); "
                "run interactively to move it into the current project."
            )
        ),
        encoding="utf-8",
    )
    _seed("seat-reactive", "omp", SID, None)

    bp = CliAgentBlueprint(
        blueprint_id="cli_agent",
        config=_config(str(script), "omp", ["--resume", "{session_id}"]),
    )
    bp.set_params({"user_key": "u1", "agent": "seat-reactive", "cli": "omp"})
    chunks = await _collect(bp.run([{"role": "user", "content": "ping"}]))

    assert _final(chunks).startswith("FRESH-OK")
    assert "no longer exists" not in _final(chunks)
    # Two spawns: the doomed resume, then one fresh attempt. Never a loop.
    assert len(_spawned(script).strip().splitlines()) == 2, _spawned(script)
    assert get_cli_session("u1", "seat-reactive", "omp") is None


# Emits JSON carrying a session id, so a first turn really *stamps* a session
# and the second turn has something to replay. This is the whole production
# shape: turn 1 mints a workspace, records a session in it, the workspace goes
# away, turn 2 arrives in a different one.
_STAMPING_SCRIPT = """
import sys
with open(sys.argv[0] + ".argv", "a") as handle:
    handle.write(repr(sys.argv[1:]) + "\\n")
import json
print(json.dumps({"text": "FRESH-OK", "session_id": "ses_stamped"}))
"""


@pytest.mark.django_db(transaction=True)
async def test_a_real_turn_records_the_workspace_the_next_turn_checks(
    tmp_path, monkeypatch
):
    """Turn 1 stamps a session with its workspace; turn 2 refuses to replay it.

    Everything else here seeds the store directly, which would leave the wiring
    that *writes* the workspace untested — and that wiring is the half that
    makes the guard possible at all. So this drives two real turns and deletes
    the workspace in between, which is exactly what a per-run workdir does to
    itself at the end of every run.
    """
    script = tmp_path / "cli.py"
    script.write_text(_STAMPING_SCRIPT, encoding="utf-8")
    seat = "seat-real"
    # The blueprint confines a client workdir to the workspaces root, so the two
    # runs have to happen there rather than anywhere under tmp_path.
    root = tmp_path / "workspaces"
    root.mkdir()
    monkeypatch.setenv("SWARM_WORKSPACES_DIR", str(root))

    async def turn(workdir: Path, content: str) -> list[dict]:
        config = {
            "cli_agents": {
                "omp": {
                    "cmd": [PY, str(script), "{prompt}"],
                    "parse": "json:.text",
                    "resume_argv": ["--resume", "{session_id}"],
                    "resume_insert": 2,
                }
            },
            "cli_fusion": {"default_cli": "omp"},
        }
        bp = CliAgentBlueprint(blueprint_id="cli_agent", config=config)
        bp.set_params(
            {"user_key": "u1", "agent": seat, "cli": "omp", "workdir": str(workdir)}
        )
        return await _collect(bp.run([{"role": "user", "content": content}]))

    first_ws = root / "ws-1"
    first_ws.mkdir()
    await turn(first_ws, "one")

    # Turn 1 recorded both halves. Neither existing without the other.
    assert get_cli_session("u1", seat, "omp") == "ses_stamped"
    assert get_cli_session_workspace("u1", seat, "omp") == str(first_ws)

    # The workspace disappears; turn 2 gets a different one, as production does.
    shutil.rmtree(first_ws)
    second_ws = root / "ws-2"
    second_ws.mkdir()

    before = len(_spawned(script).strip().splitlines())
    chunks = await turn(second_ws, "two")

    spawned = _spawned(script).strip().splitlines()
    # Exactly one more spawn, and it did not replay the id.
    assert len(spawned) == before + 1, spawned
    assert "ses_stamped" not in spawned[-1], spawned
    assert any("workspace is gone" in n for n in _notices(chunks)), _notices(chunks)
    # …and the new session is stamped against the workspace it actually ran in.
    assert get_cli_session_workspace("u1", seat, "omp") == str(second_ws)


def test_workspace_gone_notice_reads_as_session_chrome():
    """A restored transcript must not promote the line to an assistant turn."""
    from swarm.core.chat_transcript import (
        is_cli_session_notice,
        is_new_cli_session_notice,
    )

    text = workspace_gone_notice_text("omp")
    assert "workspace is gone" in text
    assert "omp" in text
    assert "Resumed" not in text
    assert is_cli_session_notice(text) is True
    assert is_new_cli_session_notice(text) is True
    assert is_cli_session_notice(workspace_gone_notice_text("", host="remote-seat")) is True
