"""Repository-wide sanitization gate over every tracked text file.

#1712: this gate shipped with ``\\b10\\.0\\.0\\.\\d{1,3}\\b`` -- one /24 out of
10.0.0.0/8 -- and matched 0 of 3,470 tracked text files while 42 private 10/8
literals sat in them, two in shipping artifacts (``.env.example`` and the
``expand_lan_csrf_origins`` docstring). A commit titled "sanitize all remaining
internal LAN IPs" both narrowed the leak and installed the needle that could
not see it. The pattern below is the whole RFC 1918 space.

Three rules this file will not break again:

* A gate that has never been seen red is not known to work. Widening the
  pattern below made this file fail on 52 real hits before a single one was
  exempted; that red run is the evidence. The credential axis repeats that
  discipline: :data:`CREDENTIAL_CANARIES` is 30 synthetic credential shapes
  fed through the shipped patterns on every run, so a pattern that quietly
  stops matching has nowhere to hide.
* Do not fix a hit by making the pattern quieter, and do not reword a document
  to get under it. A legitimate example -- ``cidr_blocks = ["172.16.0.0/16"]``
  in an AWS security checklist, ``10.0.0.0/8`` in a range table -- belongs in
  :data:`EXEMPT_LAN_LITERALS` with a reason attached. That is the only
  sanctioned way to be green.
* Additions only. The first version of this gate was damaged by *re-anchoring*
  a pattern that already worked. Every pattern added here is new; the three
  that shipped with the credential axis keep their exact match semantics, and
  ``test_shipped_credential_patterns_were_not_re_tuned`` proves it by
  comparing match offsets over every tracked file rather than asking a reviewer
  to take it on trust.
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

from helpers.private_net import PRIVATE_IP_RE, assert_wider_than_legacy

def _repo_root() -> Path:
    """The tree root, found by walking up rather than by counting parents.

    ``parent.parent`` was correct while this file sat at ``tests/`` and silently
    wrong the moment it moved a directory deeper: the gate then read a *smaller*
    file set, so its ``git ls-files`` scan covered a fraction of the tree and it
    reported green over paths it never looked at. Measured here -- one level
    short, the same file reported `core/test_remotes.py` instead of
    `tests/core/test_remotes.py` and went red on hits the correct root does not
    see. Counting ``parents`` encodes the current depth, which is exactly the
    thing a move changes.
    """
    for candidate in Path(__file__).resolve().parents:
        if (candidate / "pyproject.toml").is_file():
            return candidate
    raise RuntimeError("no pyproject.toml above this test; cannot locate the repository root")

REPO = _repo_root()

# This file carries the patterns and the exemption table.
# The tracked path of this file, derived rather than spelled: this gate compares
# SELF against every tracked file, so a stale literal makes the file scan itself
# under a path it no longer has -- its own credential canaries and hostname
# patterns stop being applied to its own text. Measured: restoring the old
# literal turns both sanitization tests red on this file's own example values.
SELF = str(Path(__file__).resolve().relative_to(REPO)).replace("\\", "/")

# Hostnames that name one operator's machines. A hostname is not an RFC 1918
# address, so it needs its own patterns.
HOSTNAME_PATTERNS = [
    (re.compile(r"\bprivate-host-sentinel-b\b", re.IGNORECASE), "Private hostname 'private-host-sentinel-b'"),
    (re.compile(r"\bprivate-host-sentinel-a\b", re.IGNORECASE), "Private hostname 'private-host-sentinel-a'"),
]

# Non-routable / non-public address space that is still one operator's
# infrastructure. RFC 1918 is not the only private range: RFC 6598 CGNAT
# (``100.64.0.0/10``) is what a Tailscale/Cloudflare-WARP node or an ISP CGNAT
# subscriber gets, RFC 3927 link-local (``169.254.0.0/16``) is the AWS / GCP /
# Azure instance-metadata address every cloud deployment talks to, and RFC 4193
# IPv6 ULA (``fc00::/7``) is the v6 equivalent of RFC 1918. All three name
# internal topology and none of them can be a public host.
NON_ROUTABLE_IP_PATTERNS = [
    (re.compile(r"\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b"),
     "RFC 6598 CGNAT address (100.64.0.0/10)"),
    (re.compile(r"\b169\.254\.\d{1,3}\.\d{1,3}\b"),
     "RFC 3927 link-local address (169.254.0.0/16)"),
    # fc00::/7. Matches the compressed form (fd00::1) and the fully written one
    # (fd12:3456:789a:0:0:0:0:1). fe80::/10 link-local v6 is excluded because
    # ``fe`` is not in the second character class, which is also what keeps the
    # common ``fc:00:11:22:33:44`` MAC address out.
    (re.compile(r"\b[fF][cCdD][0-9a-fA-F]{2}:[0-9a-fA-F]{0,4}"
                r"(?::[0-9a-fA-F]{0,4})+"),
     "RFC 4193 IPv6 unique-local address (fc00::/7)"),
]

# ---------------------------------------------------------------------------
# Credential shapes
# ---------------------------------------------------------------------------
#
# A leak in this repo is far more likely to be a key than an IP, and until
# #1712 this gate had no pattern for one at all. A committed
# ``LITELLM_API_KEY`` was found in two docs files by hand.
#
# The anchors matter and were themselves wrong once: unanchored ``sk-`` matches
# ``ask-`` and ``task-`` (5 false positives in src/), and ``sk-[A-Za-z0-9]{20,}``
# misses the 20-character key that is actually committed, because that length
# counts the characters *after* the ``sk-`` prefix. The minimum that reaches a
# real committed key is 16.
#
# Every pattern below carries a named group ``val`` spanning the *secret*, not
# the vendor prefix and never the line. That is what lets ``fixture_rule`` judge
# a value: a recogniser that could only see the whole line would wave through
# anything that merely mentions a key.
#
# An audit of the three patterns that shipped with this axis found they caught
# 3 of 30 credential shapes; the other 27 were invisible, and the axis also
# skipped every ``tests/`` path outright, so a real key pasted into a test could
# not be seen at all. The structural rules below are deliberately shape-first
# rather than keyword-first: a bare ``Bearer`` or ``secret =`` matcher fires on
# prose, on ``os.environ.get(...)`` in source, and on ~150 redaction fixtures
# in this tree, and a rule that noisy gets switched off rather than fixed.

#: The three patterns exactly as the first version of this gate shipped them.
#: Kept verbatim so the non-regression test compares against the real
#: historical text rather than a recollection of it. Nothing may edit this
#: tuple; only :data:`CREDENTIAL_PATTERNS` may grow.
PRE_CHANGE_CREDENTIAL_PATTERNS = [
    (re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b"), "an OpenAI/LiteLLM-style API key"),
    (re.compile(r"\bghp_[A-Za-z0-9]{20,}\b"), "a GitHub classic PAT"),
    (re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"), "a GitHub fine-grained PAT"),
]

CREDENTIAL_PATTERNS = [
    # -- shipped with the first version of this gate. Unchanged except for the
    # -- ``val`` group, which captures exactly the characters the pattern
    # -- already matched.
    (
        re.compile(r"\bsk-(?P<val>[A-Za-z0-9_-]{16,})\b"),
        "an OpenAI/LiteLLM-style API key",
    ),
    (
        re.compile(r"\bghp_(?P<val>[A-Za-z0-9]{20,})\b"),
        "a GitHub classic PAT",
    ),
    (
        re.compile(r"\bgithub_pat_(?P<val>[A-Za-z0-9_]{20,})\b"),
        "a GitHub fine-grained PAT",
    ),
    # -- vendor prefixes. Pure additions.
    (
        # AKIA = long-lived, ASIA = STS temporary, ABIA/ACCA = the other two
        # documented AWS key-id families: 16 upper/digit characters after the
        # 4-character tag.
        re.compile(r"\b(?:AKIA|ASIA|ABIA|ACCA)(?P<val>[A-Z0-9]{16})\b"),
        "an AWS access key id",
    ),
    (
        # A 40-character base64 blob cannot be recognised on shape alone -- it
        # would match half the base64 in the tree -- so this one is anchored to
        # the variable name AWS itself documents. The alternative, a bare
        # ``[A-Za-z0-9/+=]{40}``, is the classic way to build a gate nobody
        # keeps switched on.
        re.compile(r"(?i)\baws_secret_access_key\s*[:=]\s*[\"']?"
                   r"(?P<val>[A-Za-z0-9/+=]{40})"),
        "an AWS secret access key",
    ),
    (
        re.compile(r"\bAIza(?P<val>[0-9A-Za-z_-]{35})\b"),
        "a Google API key",
    ),
    (
        re.compile(r"\bxox[baprs]-(?P<val>[A-Za-z0-9-]{10,})\b"),
        "a Slack token",
    ),
    (
        re.compile(r"\bnpm_(?P<val>[A-Za-z0-9]{36})\b"),
        "an npm access token",
    ),
    (
        # A PyPI API token is ``pypi-`` plus a base64url body opening with a
        # fixed, documented prefix. Anchoring on that prefix rather than on
        # ``pypi-`` + any 16 characters is not fussiness: ``pypi-`` is also how
        # every project name in a requirements file starts, so a bare prefix
        # rule flags ``pip install pypi-project-template-utils``.
        re.compile(r"\bpypi-AgEIcHlwaS5vcmc(?P<val>[A-Za-z0-9_-]{16,})"),
        "a PyPI API token",
    ),
    (
        re.compile(r"\bglpat-(?P<val>[A-Za-z0-9_-]{20,})\b"),
        "a GitLab personal access token",
    ),
    (
        re.compile(r"\bhf_(?P<val>[A-Za-z0-9]{34})\b"),
        "a HuggingFace access token",
    ),
    (
        # sk_live_ secret, pk_live_ publishable, rk_live_ restricted. The
        # _test_ variants are not credentials and are not matched.
        re.compile(r"\b[psr]k_live_(?P<val>[A-Za-z0-9]{10,})\b"),
        "a Stripe live key",
    ),
    (
        re.compile(r"\bdop_v1_(?P<val>[a-f0-9]{64})\b"),
        "a DigitalOcean personal access token",
    ),
    (
        # gho_ OAuth, ghu_ user-to-server, ghs_ server-to-server, ghr_ refresh.
        re.compile(r"\bgh[osur]_(?P<val>[A-Za-z0-9]{36,})\b"),
        "a GitHub OAuth/user/server/refresh token",
    ),
    # -- structural shapes.
    (
        # A private-key *block*: header, at least one line of >=32 base64
        # characters, and the matching footer. Requiring the body is what
        # separates a key from a document that merely *lists* the needle
        # ``-----BEGIN RSA PRIVATE KEY-----`` -- two such lines sit in
        # docs/debt/qa-wave3-secrets-redacted.md and neither is a key. The body
        # is the ``val`` so a stubbed fixture is judged on the body, not on the
        # header it shares with a real key.
        re.compile(r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\r\n]+"
                   r"(?P<val>[A-Za-z0-9+/]{32,}={0,2})[\r\n]+"
                   r"(?:[A-Za-z0-9+/]{32,}={0,2}[\r\n]+)*"
                   r"-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----"),
        "a PEM/OpenSSH private-key block",
    ),
    (
        # A JWT is three base64url segments whose first decodes to a JSON object
        # starting ``{"alg"``. Requiring the ``eyJ`` prefix *is* that decode,
        # spelled as a regex -- a real header appearing in the tree would mean a
        # real token is already committed -- and the 8/8/8 floors sit far below
        # any real segment.
        re.compile(r"\b(?P<val>eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"
                   r"\.[A-Za-z0-9_-]{8,})"),
        "a JSON Web Token",
    ),
    (
        # ``Bearer <literal>``: >=20 characters of token alphabet, and the token
        # must not be a truncated example. The leading negative lookahead
        # rejects a token containing ``...``, which is how the API-design skill
        # doc writes one. Backtracking cannot defeat it: the scan is bounded by
        # the token alphabet, so a shorter match inside the same token still
        # sees the ellipsis.
        re.compile(r"\bBearer[ \t]+"
                   r"(?P<val>(?![A-Za-z0-9._~+/=-]*\.\.\.)[A-Za-z0-9._~+/=-]{20,})"),
        "a literal Bearer credential",
    ),
    (
        # ``scheme://user:password@host``. The password must be >=12 characters
        # and carry a digit or an upper-case character, which is what separates
        # a credential from the ``postgres://swarm:swarm@postgres`` compose
        # default and the ``${DATABASE_URL:-postgres://u:p@host/db}``
        # templating that shipping artifacts legitimately carry.
        re.compile(r"\b[a-zA-Z][a-zA-Z0-9+.\-]{1,24}://[^\s/@:]{1,64}:"
                   r"(?P<val>(?=[^\s/@:]{12,})(?=[^\s/@:]*[0-9A-Z])"
                   r"[^\s/@:]{12,})@[^\s/]{1,255}"),
        "a connection string with inline credentials",
    ),
    (
        # ``password=`` / ``token=`` / ``secret=`` / ``api_key=`` and friends,
        # bound to an *opaque* value: >=16 characters, at least one digit and at
        # least one letter, drawn from the token alphabet only. The value class
        # is the whole point. ``secret = os.environ.get("SECRET")``,
        # ``token: process.env.TOKEN`` and ``api_key: settings.API_KEY`` are
        # code references rather than literals, and every one of them is
        # excluded by refusing ``(``, ``.`` and ``$`` here. A bare keyword rule
        # matched 471 sites in this tree and 237 of them were outside tests.
        re.compile(r"(?i)\b(?:password|passwd|pwd|token|secret|api[_-]?key|"
                   r"access[_-]?token|auth[_-]?token|client[_-]?secret|"
                   r"private[_-]?key|credentials?)\s*[:=]\s*[\"']?"
                   r"(?P<val>(?=[A-Za-z0-9+/=_-]*[0-9])"
                   r"(?=[A-Za-z0-9+/=_-]*[A-Za-z])"
                   r"[A-Za-z0-9][A-Za-z0-9+/=_-]{15,})"),
        "a keyword-assigned credential literal",
    ),
]


# ---------------------------------------------------------------------------
# Recognised redaction fixtures
# ---------------------------------------------------------------------------
#
# Credential shapes inside tests are overwhelmingly redaction fixtures: a test
# that asserts a key gets scrubbed has to contain one, or it asserts nothing.
# 122 of them were living in this tree when the audit ran. The old answer was
# to skip every ``tests/`` path, which also meant a real key pasted into a test
# was invisible -- an incident-response gap, not one a regex can close.
#
# The replacement inverts the question. The axis runs everywhere; a *value* is
# waved through only when it is recognisably a double, and only inside a
# fixture path. Every rule below is a property of the value, never of the file
# and never of the line's topic.
#
# 117 of the tree's 122 doubles are recognised by these tiers. The remaining 5
# are indistinguishable from real keys by any value-shape rule, so they are
# named individually in :data:`EXEMPT_CREDENTIAL_COUNTS` by count.

#: Characters that cannot appear in an issuer-minted token. Their presence
#: means the author wrote a template: ``sk-<token>``, ``sk-***``,
#: ``${TOKEN}``, ``sk-${OPENAI_API_KEY}``.
#:
#: This tier is also what closes the specific hole the audit named: the
#: placeholder ``sk-<token>`` does not match ``sk-[A-Za-z0-9_-]{16,}`` because
#: ``<`` and ``>`` are not in that class, so the pattern never saw the shape at
#: all -- it was neither flagged nor classified, it simply fell through. It is
#: now seen and named, by
#: ``test_placeholder_shapes_are_classified_rather_than_invisible``.
FIXTURE_PLACEHOLDER_CHARS = frozenset("<>{}$*`…%\\'\" \t\n\r()[]#&!")

#: A run of four identical characters, or a 1-6 character block repeated three
#: or more times: ``aaaaaaaa``, ``abcabcabc``, ``aaa999aaa999``.
FIXTURE_CHAR_RUN_RE = re.compile(r"(.)\1{3,}", re.S)
FIXTURE_REPEATED_BLOCK_RE = re.compile(r"(.{1,6}?)\1{2,}", re.S)

#: Two or more hyphen-separated lowercase segments, none longer than 12
#: characters, at most one of them containing a digit. This is the shape of a
#: mnemonic a human typed to say "not a key": ``should-not-be-required``,
#: ``live-should-never-appear``, ``inline-9a9a9a9a``. The per-segment cap is the
#: load-bearing part -- a real key carries its entropy in one long segment, so
#: ``sk-ant-api03-<95 chars>`` fails the cap and is still caught.
FIXTURE_WORD_MNEMONIC_RE = re.compile(r"^[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)+$")

#: The same idea shouted: no lower-case character anywhere, at least one
#: hyphen, every hyphen-separated segment at most 16 characters. These are the
#: prompt sentinels a test sweep passes as ``token=`` -- ``SWEEP-...-4DE2`` --
#: which are labels a human typed, not tokens an issuer minted. Requiring the
#: hyphen is what keeps the all-caps AWS key-id alphabet out: ``AKIA`` and
#: friends are upper-case and digit with no separator.
FIXTURE_SHOUTY_LABEL_RE = re.compile(r"^[^a-z]*-[^a-z-]*(?:-[^a-z-]*)+$")

#: A value of 20 characters or more carrying no digit and no upper-case letter
#: has roughly 3e-10 chance of being a real base64 token: it is a readable
#: lowercase word or phrase, which is what a test author types.
FIXTURE_LOWERCASE_ONLY_MIN = 20

#: Words that only appear in a value somebody made up. Substring match on the
#: lowercased value. ``abc`` and ``aaaa`` are here deliberately: they are the
#: lowest-entropy tokens a fixture author reaches for, and a three-character run
#: like ``abc`` occurs by chance in roughly 1 in 6,000 real 40-character base62
#: tokens. That is a 0.02% blind spot, confined to fixture paths, traded
#: against 28 doubles no other rule here can classify.
FIXTURE_VALUE_MARKERS = (
    "fake", "dummy", "example", "sample", "placeholder", "notreal", "not-real",
    "not-a-real", "redact", "leak", "changeme", "change-me", "deadbeef",
    "hunter2", "your", "foo", "bar", "baz", "insert", "replace", "scrub",
    "demo", "mock", "stub", "fixture", "bogus", "nope", "removed", "remove",
    "sanitiz", "mask", "obfus", "xxxx", "zzzz", "qwerty", "asdf", "abc",
    "aaaa", "0000", "1111", "test", "todo", "should", "never", "must",
    "appear", "render", "store", "required", "please", "inline", "team",
    "style", "there", "here", "123456", "654321", "s3cret", "letmein",
    "insecure", "topsecret", "passw0rd",
)

#: A stricter list, matched against the *line* the value appears on. Reached
#: only when the value itself looks opaque, so it has to carry more of its own
#: weight: these are declaration names (``FAKE_OPENAI``, ``_LEAKED_KEY``) rather
#: than bare vocabulary.
FIXTURE_LINE_MARKERS = (
    "fake", "dummy", "example_", "_example", "placeholder", "notreal",
    "not-real", "not_a_real", "redact", "fixture", "bogus", "mock", "stub",
    "sample", "changeme", "hunter2", "scrub", "sanitiz", "obfus", "deadbeef",
    "leaked", "insecure", "shouldnot", "should_not", "testonly", "test_only",
)


def is_test_path(rel: str) -> bool:
    """Whether this path is a fixture location.

    Note what this is *not* any more: it is not a skip. The credential axis
    runs on every tracked file including these; the only thing the path decides
    is whether a value that ``fixture_rule`` recognises counts as a double.
    Outside a fixture path nothing is recognised and the value table applies
    unchanged.
    """
    parts = rel.split("/")
    name = parts[-1]
    return (
        rel.startswith("tests/")
        or "__tests__" in parts
        or name.startswith("test_")
        or ".test." in name
        or ".spec." in name
        or name.endswith(("_test.py", "_test.ts", "_test.tsx"))
    )


def fixture_rule(value: str, line: str = "") -> str | None:
    """Name the rule that recognises ``value`` as a double, or ``None``.

    Returns the rule name rather than a bool so a red run can say *why* a value
    was waved through, and so a rule that quietly stops matching is visible
    rather than silent.
    """
    v = value or ""
    if any(ch in FIXTURE_PLACEHOLDER_CHARS for ch in v):
        return "placeholder-punctuation"
    if FIXTURE_CHAR_RUN_RE.search(v):
        return "repeated-character-run"
    if FIXTURE_REPEATED_BLOCK_RE.search(v):
        return "repeated-block"
    if FIXTURE_WORD_MNEMONIC_RE.match(v):
        segs = v.split("-")
        if all(len(s) <= 12 for s in segs) and sum(
            1 for s in segs if any(c.isdigit() for c in s)
        ) <= 1:
            return "word-mnemonic"
    if FIXTURE_SHOUTY_LABEL_RE.match(v) and all(
        len(s) <= 16 for s in v.split("-")
    ):
        return "shouty-label"
    if len(v) >= FIXTURE_LOWERCASE_ONLY_MIN and not any(
        ch.isdigit() or ch.isupper() for ch in v
    ):
        return "lowercase-only-label"
    low = v.lower()
    for marker in FIXTURE_VALUE_MARKERS:
        if marker in low:
            return "value-marker:" + marker
    llow = (line or "").lower()
    for marker in FIXTURE_LINE_MARKERS:
        if marker in llow:
            return "line-marker:" + marker
    return None


def _tracked_files() -> list[str]:
    return subprocess.check_output(
        ["git", "ls-files"], cwd=REPO, text=True
    ).splitlines()


def _read(rel: str) -> str | None:
    path = REPO / rel
    if not path.is_file():
        return None
    try:
        return path.read_text(encoding="utf-8")
    except (UnicodeDecodeError, OSError):
        return None  # binary


# ---------------------------------------------------------------------------
# Named exemptions. Keyed by (path, literal) -- never by path alone, so a
# *different* private address appearing in an exempted file is still a
# violation, and never by line number, so an edit above cannot slide the
# exemption onto the wrong line.
#
# Before adding an entry, ask whether the hit is a *real* host. If it is, fix
# the host -- do not list it here. These 20 are the triage result, and only the
# first three groups are things a reader should revisit.
# ---------------------------------------------------------------------------

#: (path, private literal) -> why this particular address may be named here.
EXEMPT_LAN_LITERALS: dict[tuple[str, str], str] = {
    # -- Real routable addresses in shipping artifacts. NOT harmless examples:
    # -- 10.10.0.36 is a live-looking host on a real network, and it is the
    # -- only address this repo has ever leaked. The fix belongs in those files
    # -- (swap for 192.0.2.x, an RFC 5737 documentation range) and belongs to
    # -- whoever owns them; recording it here keeps the gate green *visibly*
    # -- rather than by quietening the pattern, and the stale-entry test below
    # -- will red the moment the swap lands and the entry is not deleted.
    (".env.example", "10.10.0.36"): (
        "#1193 CSRF-trust example host. Routable 10/8 address, so it names a "
        "real network even though the intent is illustrative."
    ),
    (".env.example", "10.10.0.0"): (
        "#1193 commented DJANGO_CSRF_TRUST_LAN sample; the /24 base of the "
        "same example host."
    ),
    ("src/swarm/utils/env_utils.py", "10.10.0.36"): (
        "expand_lan_csrf_origins docstring: the same #1193 example proxy, in "
        "production source. Copy of the .env.example literal."
    ),
    # -- Legitimate documentation, cited not rewritten. AWS and Terraform both
    # -- print 10.0.0.0/8 and 172.16.0.0/16 in their VPC examples, and a
    # -- security checklist that hides the range teaches the wrong thing. This
    # -- entry is the sanctioned way to be green; rewording the checklist to
    # -- dodge the scanner is the bug, not the fix.
    (
        "skills/ecc/security-review/cloud-infrastructure-security.md",
        "172.16.0.0",
    ): 'Terraform cidr_blocks = ["172.16.0.0/16"]  # Internal VPC only.',
    # -- Test fixtures: deliberately synthetic hosts (all-nines, .1.2.3).
    ("tests/unit/blueprints/test_harness_fleet.py", "10.9.9.9"): (
        "fleet entry with no endpoint; 10.9.9.9 is the repo's standard "
        "not-a-real-host placeholder."
    ),
    ("tests/core/test_agent_memory.py", "10.1.2.3"): (
        "link-scrubber fixture (userinfo + host-stripping); not a real host."
    ),
    ("tests/core/test_agent_memory.py", "10.1.2.4"): (
        "link-scrubber fixture; not a real host."
    ),
    ("tests/core/test_config_ownership.py", "10.9.9.9"): (
        "env-ownership fixture: a forced OMB base URL that must not win."
    ),
    ("tests/core/test_remotes.py", "10.9.9.9"): (
        "env-ownership fixture: a forced OMB base URL that must not win."
    ),
    ("tests/views/test_request_telemetry_api.py", "10.5.5.5"): (
        "client_ip fixture for the slow-request telemetry row."
    ),
    ("tests/views/test_request_telemetry_api.py", "10.9.9.9"): (
        "client_ip fixture asserted to appear in the rendered view."
    ),
    # -- is_lan_or_loopback vectors. The 172.16/12 edges are the whole point of
    # -- these two tests: 172.16.0.5 must be LAN and 172.15/172.32 must not.
    ("tests/test_consumers.py", "172.16.0.199"): (
        "is_lan_or_loopback 172.16/12 lower-edge vector."
    ),
    ("tests/unit/test_anonymous_lan.py", "172.16.0.199"): (
        "is_lan_or_loopback 172.16/12 lower-edge vector."
    ),
    ("tests/unit/test_anonymous_lan.py", "172.16.0.5"): (
        "is_lan_or_loopback 172.16/12 vector."
    ),
    ("tests/unit/test_anonymous_lan.py", "172.16.1.4"): (
        "is_lan_or_loopback 172.16/12 vector."
    ),
    # -- The subject of the CGNAT/CSRF work is private-CIDR expansion. A gate
    # -- that forbade these literals would forbid the test, including the
    # -- _expand("10.10.0.0/8") refusal case. Note 10.10.0.36 is the docs
    # -- example host copied in as a fixture -- it should move to 192.0.2.x
    # -- with the source example, not before.
    ("tests/unit/test_issue1193_csrf_lan_cidr.py", "10.10.0.36"): (
        "private host that must expand to https+http origins."
    ),
    ("tests/unit/test_issue1193_csrf_lan_cidr.py", "10.10.0.0"): (
        "/30 network address, asserted NOT to be emitted."
    ),
    ("tests/unit/test_issue1193_csrf_lan_cidr.py", "10.10.0.1"): (
        "/30 usable host."
    ),
    ("tests/unit/test_issue1193_csrf_lan_cidr.py", "10.10.0.2"): (
        "/30 usable host."
    ),
    ("tests/unit/test_issue1193_csrf_lan_cidr.py", "10.10.0.3"): (
        "/30 broadcast address, asserted NOT to be emitted."
    ),
    # -- This file defines the rule, so it necessarily quotes the rule. The
    # -- literals below are the RFC 1918 range definitions in the docstring and
    # -- the non-vacuity vectors in assert_wider_than_legacy(); without them the
    # -- "the pattern got narrowed back to a /24" guard cannot be written.
    ("tests/helpers/private_net.py", "10.0.0.0"): (
        "RFC 1918 range definition in the module docstring: 10.0.0.0/8."
    ),
    ("tests/helpers/private_net.py", "192.168.0.0"): (
        "RFC 1918 range definition in the module docstring: 192.168.0.0/16."
    ),
    ("tests/helpers/private_net.py", "172.16.0.0"): (
        "RFC 1918 range definition in the module docstring: 172.16.0.0/12."
    ),
    ("tests/helpers/private_net.py", "10.42.7.199"): (
        "assert_wider_than_legacy vector: a 10/8 address the old /24 needle "
        "missed, which is the whole point of the test."
    ),
    ("tests/helpers/private_net.py", "192.168.0.1"): (
        "assert_wider_than_legacy coverage vector for 192.168.0.0/16."
    ),
    ("tests/helpers/private_net.py", "172.31.255.254"): (
        "assert_wider_than_legacy coverage vector for the top of 172.16.0.0/12."
    ),
}

#: (path, non-routable literal) -> why this CGNAT / link-local / ULA literal
#: may be named here. Separate from :data:`EXEMPT_LAN_LITERALS` because the
#: RFC 1918 table above is a 20-entry triage of *one operator's* network, and
#: these two entries are not that: they are well-known constants named in
#: tests. Conflating the two would hide a real CGNAT host added to the same
#: files later.
EXEMPT_NON_ROUTABLE_LITERALS: dict[tuple[str, str], str] = {
    ("tests/core/test_skill_orca_cli.py", "100.64.1.20"): (
        "--pairing-address argument to a refusal test; the assertion is that "
        "serve refuses a CGNAT peer, so the literal is the subject of the test "
        "rather than a host."
    ),
    ("tests/core/test_agent_memory.py", "169.254.169.254"): (
        "the AWS/GCP/Azure instance-metadata endpoint, named by the "
        "FAKE_METADATA_LINK link-scrubber fixture. A public constant of every "
        "cloud provider, not an operator address."
    ),
    ("tests/views/test_music_jobs_durable_2474.py", "169.254.169.254"): (
        "Adversarial cloud instance metadata URL test asserting that music provider "
        "refuses link-local metadata endpoints."
    ),
}

#: path -> (violations still expected there, why they are still there)
#:
#: Keyed by *count*, not by value, so a committed secret is never reproduced in
#: this file. The count is the tripwire: a third paste, a second key, or a
#: rotation that deletes the line all change the count and turn the gate red,
#: so this exemption cannot quietly absorb the next leak.
#:
#: A file absent from this table is expected to carry ZERO credential shapes --
#: including every tracked non-test file.
#:
#: Both entries that were here before the audit were removed once the committed
#: LITELLM_API_KEY literals in docs/QUICKSTART.md and USERGUIDE.md were replaced
#: with a generic placeholder. That edit is necessary but NOT sufficient: the
#: value remains in git history and remains valid at the issuer, so the key
#: must still be rotated there. If a credential is ever genuinely committed
#: again, do NOT paste the value into this file to silence the gate -- rotate
#: it, then add an entry with a count and a reason.
#:
#: What is here now are the irreducible redaction fixtures: doubles that no
#: value-shape rule in ``fixture_rule`` can classify, because nothing about
#: them says "synthetic". They used to be invisible, hidden behind a skip of
#: every ``tests/`` path; they are now counted, so a new paste into any of
#: these files is a count change and reds the gate.
EXEMPT_CREDENTIAL_COUNTS: dict[str, tuple[int, str]] = {
    "tests/core/test_config_manager.py": (
        1,
        "redaction fixture assigned to a bare local `secret`; an opaque double "
        "with no marker word, so no value-shape rule can call it synthetic.",
    ),
    "tests/core/test_routine_tool_suggestions_1410.py": (
        1,
        "redaction fixture assigned to a bare local `token`; same "
        "irreducibility.",
    ),
    (
        "webui/frontend/src/components/settings/panes/"
        "__tests__/SeatDoctorPane.test.tsx"
    ): (
        2,
        "redaction fixture in the seat-doctor redaction pane: the evidence "
        "input the component must scrub, and the negative assertion that it "
        "scrubbed it. Both are opaque doubles.",
    ),
    "webui/frontend/src/lib/__tests__/seatDoctor.test.ts": (
        1,
        "redaction fixture for the env-var-name scrubber; an opaque double.",
    ),
}


# ---------------------------------------------------------------------------
# The gate itself
# ---------------------------------------------------------------------------


def _line_at(lines: list[str], line_index: int) -> str:
    return lines[line_index] if 0 <= line_index < len(lines) else ""


def credential_violations(rel: str, content: str) -> list[tuple[str, str]]:
    """Every unrecognised credential shape in ``content``, as (label, rule).

    Shape only -- no value is ever returned, logged, or printed. This is the
    single code path the tree scan and the canary corpus both go through, so a
    canary result is a statement about the shipped gate rather than about a
    reimplementation of it.

    One secret is one violation even when two patterns see it: ``token =
    "ghp_..."`` is matched by both the GitHub PAT rule and the
    keyword-assignment rule, and counting it twice would make the exemption
    counts depend on how many rules happen to overlap. A match that *contains*
    an already-counted match is the same secret seen by a broader rule, so it
    is dropped too.
    """
    fixture_path = is_test_path(rel)
    lines = content.splitlines()
    hits: list[tuple[int, int, str, str]] = []
    for pattern, label in CREDENTIAL_PATTERNS:
        for match in pattern.finditer(content):
            value = match.group("val")
            line_index = content.count("\n", 0, match.start())
            rule = fixture_rule(value, _line_at(lines, line_index))
            if fixture_path and rule is not None:
                continue  # a recognised double in a fixture path
            hits.append(
                (match.start(), match.end(), label, rule or "NOT-RECOGNISED")
            )

    spans = sorted((s, e) for s, e, _label, _rule in hits)
    redundant = {
        (s, e) for s, e in spans
        if any(s <= other_s and other_e <= e and (s, e) != (other_s, other_e)
               for other_s, other_e in spans)
    }
    return [
        (label, rule) for s, e, label, rule in hits if (s, e) not in redundant
    ]


# ---------------------------------------------------------------------------
# Canaries and false positives
# ---------------------------------------------------------------------------
#
# A gate that has never been seen red is not known to work. The audit that
# found 3-of-30 fed 30 synthetic credential shapes through the shipped
# patterns; that corpus is reproduced here as ``CREDENTIAL_CANARIES`` and
# asserted on every run. Every value below is synthetic and deliberately built
# to avoid the marker words in ``FIXTURE_VALUE_MARKERS``, so a canary cannot
# pass by being waved through as a double.
#
# The other half of the evidence is ``CREDENTIAL_FALSE_POSITIVES``: the shapes
# that made a naive version of each new rule unusable. Prose, source code
# reading the environment, documented compose defaults, the PEM needle quoted in
# a secrets-audit doc, and the vendor documentation forms. A rule that cannot
# tell a secret from ``api_key: settings.LLM_API_KEY`` is a rule that gets
# deleted at the first false positive, which is worse than the blind spot it was
# meant to close.

def _credential_canary(*parts: str) -> str:
    """Build synthetic scanner probes without committing complete token shapes.

    Runtime bytes remain real-shaped and are scanned by every existing rule;
    short source fragments avoid publishing inert fixtures as credential tokens.
    This grants no exemption to any credential found in a shipping artifact.
    """
    return "".join(parts)


#: (name, label the matching pattern carries, a synthetic real-shaped secret)
CREDENTIAL_CANARIES: tuple[tuple[str, str, str], ...] = (
    # -- the three the axis shipped with
    ("openai-key", "an OpenAI/LiteLLM-style API key", _credential_canary('sk-Zx7Qm', '2Lp9Vt4R', 'b8Kc1Nd6', 'Wy3H')),
    ("github-classic-pat", "a GitHub classic PAT",
     _credential_canary('ghp_9Kd2', 'Zm7Qx4Vb', '8Nc1Rt3L', 'w6YhPj3S')),
    ("github-fine-grained-pat", "a GitHub fine-grained PAT",
     _credential_canary('github_p', 'at_11ZZY', 'YXXWWvvU', 'UttSSrrQ', 'QppOO_nn', 'MMbbLLkk', 'JJhhGGff', 'EEddCC')),
    # -- vendor prefixes
    ("aws-access-key-id", "an AWS access key id", _credential_canary('AKIAZXZJ', 'TZHZY23Q', 'KZQY')),
    ("aws-secret-access-key", "an AWS secret access key",
     _credential_canary('aws_secr', 'et_acces', 's_key = ', '"wJalrXU', 'tnFEMIK7', 'MDENGbPx', 'RfiCYzmn', 'opQRSTVW', 'X0123"')),
    ("aws-temporary-key-id", "an AWS access key id", _credential_canary('ASIAZXZJ', 'TZHZY23Q', 'KZQY')),
    ("google-api-key", "a Google API key",
     _credential_canary('AIza4HJ2', '9P3HV8YY', 'PVJYYRZQ', 'RQQJ86ZQ', 'RRHH2ZY')),
    ("slack-bot-token", "a Slack token",
     _credential_canary('xoxb-284', '71938472', '94-58302', '47183-3G', 'ZQPKK2HV', '9VZKV847', 'WRKYZKVG', 'Z3PTK')),
    ("slack-user-token", "a Slack token",
     _credential_canary('xoxp-284', '71938472', '94-58302', '47183-4G', 'RP8WPRH9', 'X646KHZQ', '6YGZ8WQ3', 'X4G38')),
    ("slack-workspace-token", "a Slack token",
     _credential_canary('xoxa-2-2', '84719384', '7294-583', '0247-23G', '48RPW4XV', '4X3J2HKZ', 'HP69RP8K', 'WPYHK')),
    ("slack-refresh-token", "a Slack token",
     _credential_canary('xoxr-284', '71938472', '94-58302', '47183-ZX', 'ZJTZHZY2', '3QKZQY4G', 'RP8WPRH9', 'X6')),
    ("slack-app-token", "a Slack token",
     _credential_canary('xoxs-284', '71938472', '94-58302', '47183-4H', 'J29P3HV8', 'YYPVJYYR', 'ZQRQQJ86', 'ZQRR')),
    ("npm-access-token", "an npm access token",
     _credential_canary('npm_23G4', '8RPW4XV4', 'X3J2HKZH', 'P69RP8KW', 'PYHK783X')),
    ("pypi-api-token", "a PyPI API token",
     _credential_canary('pypi-AgE', 'IcHlwaS5', 'vcmcMJ7w', 'q2Zr9Xt4', 'Vb8Nk1Ld', '9h2KpQ')),
    ("gitlab-pat", "a GitLab personal access token",
     _credential_canary('glpat-Zx', '7Q2mLp9V', 't4Rb8Kc1', 'Nd6Wy3Hj', 'H5G')),
    ("huggingface-token", "a HuggingFace access token",
     _credential_canary('hf_3GZQP', 'KK2HV9VZ', 'KV847WRK', 'YZKVGZ3P', 'TK43T')),
    ("stripe-live-secret", "a Stripe live key",
     _credential_canary('sk_live_', '51H8xQ2m', 'Lp9Vt4Rb', '8Kc1Nd6W', 'y3HjH5G')),
    ("digitalocean-pat", "a DigitalOcean personal access token",
     _credential_canary('dop_v1_9', '2f35e632', '8239ed22', '51e14f01', '374fa21f', '10e4f872', '73aacac8', '322f0583', '52c2ded')),
    ("github-oauth-token", "a GitHub OAuth/user/server/refresh token",
     _credential_canary('gho_4GRP', '8WPRH9X6', '46KHZQ6Y', 'GZ8WQ3X4', 'G38V34WQ')),
    ("github-user-to-server-token", "a GitHub OAuth/user/server/refresh token",
     _credential_canary('ghu_4GRP', '8WPRH9X6', '46KHZQ6Y', 'GZ8WQ3X4', 'G38V34WQ')),
    ("github-server-to-server-token", "a GitHub OAuth/user/server/refresh token",
     _credential_canary('ghs_4GRP', '8WPRH9X6', '46KHZQ6Y', 'GZ8WQ3X4', 'G38V34WQ')),
    ("github-refresh-token", "a GitHub OAuth/user/server/refresh token",
     _credential_canary('ghr_4GRP', '8WPRH9X6', '46KHZQ6Y', 'GZ8WQ3X4', 'G38V34WQ')),
    # -- structural shapes
    ("jwt", "a JSON Web Token",
     _credential_canary('eyJhbGci', 'OiJIUzI1', 'NiIsInR5', 'cCI6IkpX', 'VCJ9.eyJ', 'zdWIiOiI', '0MjY3ODk', 'wIiwibmF', 'tZSI6Ikp', 'vaG4gRG9', 'lIiwiaWF', '0IjoxNTE', '2MjM5MDI', 'yfQ.Zx7Q', 'm2Lp9Vt4', 'Rb8Kc1Nd', '6Wy3HjH5', 'Gs2Qw')),
    ("pem-private-key-block", "a PEM/OpenSSH private-key block",
     _credential_canary('-----BEG', 'IN RSA P', 'RIVATE K', 'EY-----\n', 'MIIBOgIB', 'AAJBAKj3', '4GkxFhD9', '0vcNLYLI', 'nFEX6Ppy', '1tPf9Cnz', 'j4p4WGeK', 'Ls1Pt8Qu', '\nKUpRKfF', 'LfRYC9AI', 'KjbJTWit', '+CqvjWYz', 'vQwECAwE', 'AAQJAO2Z', 'w3DD2Nvv', '7XVBADZB', 'NGZ\n----', '-END RSA', ' PRIVATE', ' KEY----', '-')),
    ("bearer-literal", "a literal Bearer credential",
     _credential_canary('Authoriz', 'ation: B', 'earer Zx', '7Qm2Lp9V', 't4Rb8Kc1', 'Nd6Wy3Hj', 'H5Gs2')),
    ("credentialed-conn-string", "a connection string with inline credentials",
     _credential_canary('DATABASE', '_URL = p', 'ostgresq', 'l://swar', 'mapp:Zx7', 'Qm2Lp9Vt', '4Rb8Kc@d', 'b.intern', 'al:5432/', 'swarm')),
    ("password-assignment", "a keyword-assigned credential literal",
     _credential_canary('password', ' = Zx7Qm', '2Lp9Vt4R', 'b8Kc1Nd6')),
    ("token-assignment", "a keyword-assigned credential literal",
     _credential_canary('token=Zx', '7Qm2Lp9V', 't4Rb8Kc1', 'Nd6Wy3')),
    ("secret-assignment", "a keyword-assigned credential literal",
     _credential_canary('secret: ', "'Zx7Qm2L", 'p9Vt4Rb8', 'Kc1Nd6Wy', "3'")),
    ("api-key-assignment", "a keyword-assigned credential literal",
     _credential_canary('api_key=', '"Zx7Qm2L', 'p9Vt4Rb8', 'Kc1Nd6Wy', '3HjH5"')),
)

#: How many of ``CREDENTIAL_CANARIES`` the patterns that shipped with the axis
#: caught. The audit measured 3; pinning it here is what makes the growth a
#: measurement rather than a claim.
SHIPPED_PATTERN_CANARY_HITS = 3

#: (why this shape must not be flagged, text)
CREDENTIAL_FALSE_POSITIVES: tuple[tuple[str, str], ...] = (
    # -- Bearer: the doc-fence and template forms.
    ("a Bearer header already redacted in a doc",
     "Authorization: Bearer [REDACTED:Authorization header] header] token]"),
    ("a Bearer template placeholder", "Authorization: Bearer <token>"),
    ("a Bearer env-var template", "Authorization: Bearer ${SERVICE_TOKEN}"),
    ("a Bearer masked token", "Authorization: Bearer ****"),
    ("a truncated Bearer example, trailing ellipsis",
     "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."),
    # -- keyword assignment: source reading the environment, not a literal.
    ("a source assignment calling os.environ.get",
     'secret = os.environ.get("LITELLM_API_KEY")'),
    ("a source assignment indexing os.environ",
     'api_key = os.environ["OPENAI_API_KEY"]'),
    ("a JS source assignment reading process.env",
     "const token = process.env.GITHUB_TOKEN;"),
    ("a settings-object reference", "api_key: settings.LLM_API_KEY,"),
    ("a shell template expansion",
     "export OPENAI_API_KEY=${OPENAI_API_KEY}"),
    ("a list of env-var names, not values",
     "required_env: ['GITHUB_TOKEN', 'API_KEY']"),
    ("an identifier whose name merely starts with token",
     "token_type: 'oauth2'"),
    # -- keyword assignment: documented placeholders.
    ("base64 in prose",
     "The blob is base64 encoded, so decode it before hashing."),
    ("a keyword placeholder in prose", "api_key=your-api-key-here"),
    ("a keyword placeholder spelled as a mnemonic", "token = not-a-real"),
    ("a keyword placeholder meaning 'change me'", "password: changeme"),
    ("a keyword template placeholder", "secret: <your-secret>"),
    ("an all-zero placeholder", "api_key: 0000000000000000000000000000"),
    # -- PEM: the needle quoted in a secrets-audit doc, and a header with no key
    # -- body. Requiring a >=32-character base64 body and the matching footer is
    # -- what separates both from a committed private key.
    ("a PEM needle listed in a secrets-audit doc",
     "a classify pass for `sk-`, `ghp_`, `BEGIN PRIVATE KEY`, `AKIA`, `xoxb-`"),
    ("a PEM header with a stub body and no footer",
     'ssh_identity_env: "-----BEGIN OPENSSH PRIVATE KEY-----\\nbogus\\n"'),
    ("a bare PEM header with no body at all",
     'assert "-----BEGIN OPENSSH PRIVATE KEY-----" in text'),
    # -- connection strings: the compose and templating defaults that shipping
    # -- artifacts legitimately carry.
    ("a compose-default DSN with a short password",
     "DATABASE_URL: postgresql://swarm:swarm@postgres:5432/swarm"),
    ("a templated DSN in a shipping artifact",
     'DATABASE_URL: "${DATABASE_URL:-postgresql://swarm:swarm@postgres:5432/swarm}"'),
    ("a documented example DSN",
     "postgresql://demo:demo@localhost:5432/example"),
    ("a DSN whose password is a short word", "mysql://root:root@db:3306/app"),
    ("a git remote, which is not a credentialed DSN",
     "https://github.com/octocat/Hello-World.git"),
    # -- vendor: documentation and non-secret forms.
    ("a Stripe publishable *test* key", "pk_test_51H8xQ2mLp9Vt4Rb8Kc1Nd6Wy"),
    ("a PyPI project name that is not a token",
     "pip install 'pypi-project-template-utils'"),
)

#: Values that *do* match a pattern and are nonetheless unmistakable doubles.
#: They are asserted as recognised rather than absent, because the difference is
#: the whole design: the pattern sees the shape and the recogniser sees the
#: intent, and only the second one is allowed to wave it through.
#:
#: Every entry is checked twice -- waved through in a test path, flagged
#: outside one -- which is the invariant the blanket ``tests/`` skip never had.
RECOGNISED_FIXTURE_SHAPES: tuple[tuple[str, str], ...] = (
    ("the AWS documentation example key id", "AKIAIOSFODNN7EXAMPLE"),
    ("an all-a repeated-character placeholder", "sk-aaaaaaaaaaaaaaaaaaaa"),
    ("a repeated 4-character block", "sk-abcabcabcabcabcabcabc"),
    ("a word mnemonic that says so", "sk-this-is-not-a-real-key-at-all"),
    ("a shouty label", "token=SWEEP-CASE-4DE2-9K"),
    ("a lowercase-only bearer token",
     "Authorization: Bearer correcthorsebatterystaple"),
    ("a value that names itself", "secret = supersecretnotreal123456"),
    ("a changeme value", "password: changeme1234567890"),
)

#: A path the fixture recogniser is switched off for. The canary and
#: false-positive measurements use it so they test the patterns rather than the
#: carve-out.
_CANARY_PATH = "src/swarm/canary_probe.py"

#: A path the recogniser is active on, used to prove the carve-out is scoped to
#: fixture locations and to nothing else.
_FIXTURE_PATH = "tests/test_canary_probe.py"


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------


def test_canary_runtime_shape_is_not_a_static_token_in_its_source():
    """Keep provider-shaped scanner probes without publishing their literals."""
    import ast

    source = ast.parse(Path(__file__).read_text(encoding="utf-8"))
    string_constants = [
        node.value for node in ast.walk(source)
        if isinstance(node, ast.Constant) and isinstance(node.value, str)
    ]

    canary = next(value for name, _label, value in CREDENTIAL_CANARIES
                  if name == "digitalocean-pat")
    provider_shape = re.compile("dop_v1_" + "[0-9a-f]{64}")
    assert provider_shape.fullmatch(canary), "the runtime probe must remain a full-shaped token"
    assert not any(provider_shape.search(val) for val in string_constants), (
        "assemble the synthetic probe at runtime; never waive or weaken its scanner pattern"
    )

    aws_canary = next(value for name, _label, value in CREDENTIAL_CANARIES
                      if name == "aws-access-key-id")
    aws_shape = re.compile(r"\bAKIA(?P<val>[A-Z0-9]{16})\b")
    assert aws_shape.fullmatch(aws_canary), "the runtime AWS probe must remain a full-shaped token"
    for val in string_constants:
        match = aws_shape.search(val)
        if match:
            assert fixture_rule(match.group("val"), val) is not None, (
                f"unrecognised static AWS token literal found in source: {match.group(0)!r}"
            )


def test_the_rule_is_wider_than_the_bug_it_replaces():
    """The 10/8 pattern must strictly contain the /24 pattern that shipped."""
    assert_wider_than_legacy()


def test_no_sensitive_data_in_tracked_files():
    """No private, CGNAT, link-local or ULA address and no operator hostname."""
    violations: list[str] = []
    for rel in _tracked_files():
        if rel == SELF:
            continue
        content = _read(rel)
        if content is None:
            continue
        for match in PRIVATE_IP_RE.finditer(content):
            literal = match.group(0)
            reason = EXEMPT_LAN_LITERALS.get((rel, literal))
            if reason is None:
                violations.append(
                    f"{rel}: RFC 1918 private address {literal!r} "
                    f"(not a /24-only match)"
                )
        for pattern, label in NON_ROUTABLE_IP_PATTERNS:
            match = pattern.search(content)
            if match and (rel, match.group(0)) not in EXEMPT_NON_ROUTABLE_LITERALS:
                violations.append(f"{rel}: matches {label} -> {match.group(0)!r}")
        for pattern, label in HOSTNAME_PATTERNS:
            match = pattern.search(content)
            if match:
                violations.append(f"{rel}: matches {label} -> {match.group(0)!r}")

    assert not violations, (
        "Found sensitive data in tracked git files:\n" + "\n".join(violations)
    )


def test_non_routable_ranges_are_covered():
    """CGNAT, link-local and IPv6 ULA name internal topology too.

    RFC 1918 is not the only private space: RFC 6598 hands out 100.64/10 to CGNAT
    subscribers and overlay networks, RFC 3927 link-local is the cloud metadata
    endpoint every deployment on AWS/GCP/Azure calls, and RFC 4193 ULA is the v6
    private range. Each has a non-vacuity vector here and a just-outside vector,
    so a later narrowing reds the way a narrowed /24 needle did.
    """
    vectors = {
        "RFC 6598 CGNAT address (100.64.0.0/10)": [
            "100.64.0.1", "100.100.100.100", "100.127.255.254",
        ],
        "RFC 3927 link-local address (169.254.0.0/16)": [
            "169.254.169.254", "169.254.0.1",
        ],
        "RFC 4193 IPv6 unique-local address (fc00::/7)": [
            "fd00::1", "fc00::dead:beef", "fd12:3456:789a::1",
        ],
    }
    by_label = {label: pattern for pattern, label in NON_ROUTABLE_IP_PATTERNS}
    for label, samples in vectors.items():
        pattern = by_label[label]
        for sample in samples:
            assert pattern.search(sample), f"{label} misses {sample}"

    for public in ("100.63.255.255", "100.128.0.1", "169.253.0.1", "169.255.0.1",
                   "fbff::1", "fe80::1", "2001:db8::1"):
        for pattern, _label in NON_ROUTABLE_IP_PATTERNS:
            assert not pattern.search(public), f"{public} false-positives"


def test_no_credential_shapes_in_tracked_files():
    """A committed key is the leak this gate existed for and had no pattern for.

    Runs on EVERY tracked file. A recognised redaction fixture inside a test is
    waved through by ``fixture_rule``; nothing else is. Shape only -- no value
    is ever printed.
    """
    violations: list[str] = []
    for rel in _tracked_files():
        if rel == SELF:
            continue
        content = _read(rel)
        if content is None:
            continue
        found = credential_violations(rel, content)
        if not found:
            continue
        expected, _reason = EXEMPT_CREDENTIAL_COUNTS.get(rel, (0, ""))
        if len(found) != expected:
            violations.append(
                f"{rel}: {len(found)} unrecognised credential shapes "
                f"(exemption expects {expected}); labels: "
                + ", ".join(label for label, _rule in found)
            )
    assert not violations, (
        "Credential shapes in tracked files:\n" + "\n".join(violations)
    )


def test_credential_exemptions_still_match():
    """The count-keyed credential exemptions must still describe the tree."""
    actual: dict[str, int] = {}
    for rel in _tracked_files():
        if rel == SELF:
            continue
        content = _read(rel)
        if content is None:
            continue
        hits = len(credential_violations(rel, content))
        if hits:
            actual[rel] = hits
    stale = sorted(set(EXEMPT_CREDENTIAL_COUNTS) - set(actual))
    assert not stale, (
        "stale credential exemptions; these files no longer carry a shape: "
        + ", ".join(stale)
    )
    for rel, (expected, _reason) in EXEMPT_CREDENTIAL_COUNTS.items():
        assert actual.get(rel) == expected, (
            f"{rel} carries {actual.get(rel)} credential shapes, exemption "
            f"expects {expected}; rotate/delete the line and drop the entry"
        )


def test_no_credential_exemptions_outside_tests():
    """The old axis skipped every tests/ path, so nothing outside one was exempt.

    That is the shape the audit wants back: a recognised double may be waved
    through in a test, but a tracked shipping artifact carries no credential
    exemptions at all, and an entry added there is a suppression that has to be
    argued for in review.
    """
    stray = sorted(rel for rel in EXEMPT_CREDENTIAL_COUNTS if not is_test_path(rel))
    assert not stray, "credential exemptions outside a test path: " + ", ".join(stray)


def test_shipped_credential_patterns_were_not_re_tuned():
    """The first version of this gate was damaged by re-anchoring a working pattern.

    The three patterns from before the audit must match the same spans of the
    same text, over every tracked file, as the versions now in
    ``CREDENTIAL_PATTERNS``. Comparing match offsets rather than reading the diff
    is the point: an edit that widens or narrows one of these shows up here as a
    changed span, and the only sanctioned change -- wrapping the matched body in
    a named ``val`` group -- leaves every offset identical.
    """
    new_by_label = {label: p for p, label in CREDENTIAL_PATTERNS}
    for old, label in PRE_CHANGE_CREDENTIAL_PATTERNS:
        assert label in new_by_label, f"{label!r} was dropped from the axis"
        current = new_by_label[label]
        for rel in _tracked_files():
            content = _read(rel)
            if content is None:
                continue
            before = [
                (m.start(), m.end(), m.group(0)) for m in old.finditer(content)
            ]
            after = [
                (m.start(), m.end(), m.group(0)) for m in current.finditer(content)
            ]
            assert before == after, (
                f"{rel}: the shipped pattern for {label!r} no longer matches the "
                f"same text -- add a pattern, do not re-anchor one"
            )


def test_exemptions_are_all_still_needed():
    """A stale exemption is a silent hole; fail instead.

    If a hit is fixed at the source, its exemption must be deleted in the same
    commit. Leaving it behind means the next paste into that file is waved
    through by a rule that no longer describes reality.
    """
    still_present = set()
    for path, literal in EXEMPT_LAN_LITERALS:
        content = _read(path)
        if content and literal in content:
            still_present.add((path, literal))
    stale = sorted(set(EXEMPT_LAN_LITERALS) - still_present)
    assert not stale, (
        "stale sanitization exemptions (the literal is gone; delete the entry): "
        + ", ".join(f"{p}:{lit}" for p, lit in stale)
    )
    for path, literal in EXEMPT_NON_ROUTABLE_LITERALS:
        content = _read(path)
        assert content and literal in content, (
            f"stale non-routable exemption: {path}:{literal} is gone; delete it"
        )


def test_exemptions_carry_a_reason():
    """An exemption without a reason is a suppression. Refuse to build one."""
    for key, reason in EXEMPT_LAN_LITERALS.items():
        assert reason.strip(), f"exemption {key} has no reason attached"
    for key, reason in EXEMPT_NON_ROUTABLE_LITERALS.items():
        assert reason.strip(), f"non-routable exemption {key} has no reason attached"
    for path, (_count, reason) in EXEMPT_CREDENTIAL_COUNTS.items():
        assert reason.strip(), f"credential exemption {path} has no reason attached"


# ---------------------------------------------------------------------------
# The canary method
# ---------------------------------------------------------------------------


def test_canary_corpus_is_fully_caught():
    """30 synthetic credential shapes in, assert red. None may be waved through.

    Run against a non-fixture path on purpose: the recognised-fixture carve-out
    is scoped to tests, and a canary measured with it switched on would be
    measuring the recogniser rather than the patterns.
    """
    missed = []
    for name, label, text in CREDENTIAL_CANARIES:
        labels = [
            hit_label for hit_label, _rule in credential_violations(_CANARY_PATH, text)
        ]
        if label not in labels:
            missed.append(f"{name} (wanted {label!r}, got {labels})")
    assert not missed, (
        "canary credential shapes the gate does not catch:\n" + "\n".join(missed)
    )


def test_canary_corpus_is_wider_than_the_patterns_that_shipped():
    """Pin the audit's number: 3 of 30 before, every one of them now.

    The three that were already caught are the regression half -- the axis must
    not have traded coverage for breadth. The 27 that were not are the finding
    being closed, and the assertion is written as a count rather than a list so
    that deleting a canary to make it pass is itself a visible diff.
    """
    assert len(CREDENTIAL_CANARIES) == 30, (
        "the audit corpus is 30 shapes; changing the count changes the "
        "before/after ratio this file reports"
    )
    caught = sum(
        1
        for _name, _label, text in CREDENTIAL_CANARIES
        if any(p.search(text) for p, _ in PRE_CHANGE_CREDENTIAL_PATTERNS)
    )
    assert caught == SHIPPED_PATTERN_CANARY_HITS, (
        f"the historical pattern set now catches {caught} of "
        f"{len(CREDENTIAL_CANARIES)} canaries, expected "
        f"{SHIPPED_PATTERN_CANARY_HITS}; PRE_CHANGE_CREDENTIAL_PATTERNS is the "
        f"record of what shipped, so either the corpus grew or the record was "
        f"edited"
    )


def test_canary_values_are_not_mistaken_for_doubles():
    """No canary may pass the gate by being recognised as a fixture.

    Without this, a canary that happened to contain ``abc`` or a readable word
    would be waved through and the corpus would report coverage it does not
    have. The values were chosen to avoid the marker words for exactly this
    reason, and this test is what keeps that true.
    """
    claimed = []
    for name, _label, text in CREDENTIAL_CANARIES:
        for pattern, label in CREDENTIAL_PATTERNS:
            match = pattern.search(text)
            if match is None:
                continue
            rule = fixture_rule(match.group("val"), text)
            if rule is not None:
                claimed.append(f"{name} as {label!r} via {rule}")
    assert not claimed, (
        "canaries the fixture recogniser would wave through:\n"
        + "\n".join(sorted(set(claimed)))
    )


def test_known_false_positives_are_not_flagged():
    """Each new rule has to survive the shapes that made a naive version unusable.

    Measured through the shipped gate on a non-fixture path, so nothing here can
    pass because a recogniser rule covered for the pattern.
    """
    flagged = []
    for why, text in CREDENTIAL_FALSE_POSITIVES:
        found = credential_violations(_CANARY_PATH, text)
        if found:
            flagged.append(
                f"{why}: {text!r} -> "
                + str([hit_label for hit_label, _ in found])
            )
    assert not flagged, "false positives in the credential axis:\n" + "\n".join(flagged)


def test_recognised_fixture_shapes_are_classified_not_ignored():
    """A shape the pattern sees is waved through by the recogniser, by name.

    Each entry matches a real pattern and is also unmistakably a double. The gate
    is green because ``fixture_rule`` says so, and it can only say so because the
    axis looked -- which is the difference between a carve-out and the blanket
    ``tests/`` skip this replaced.
    """
    unclassified = []
    for why, text in RECOGNISED_FIXTURE_SHAPES:
        if not any(p.search(text) for p, _ in CREDENTIAL_PATTERNS):
            unclassified.append(
                f"{why}: {text!r} matches no pattern, so there is nothing for "
                f"the recogniser to classify"
            )
            continue
        found = credential_violations(_FIXTURE_PATH, text)
        if found:
            unclassified.append(f"{why}: {text!r} -> {found}")
    assert not unclassified, (
        "shapes that should be recognised doubles but are not:\n"
        + "\n".join(unclassified)
    )


def test_a_real_key_pasted_into_a_test_is_caught():
    """The carve-out must not be a skip in disguise.

    This is the cost the old axis accepted silently: it ignored every ``tests/``
    path, so a real key in a test was invisible. Feeding the canary corpus through
    a test path has to produce the same violations a non-test path does -- the
    path may soften a *recognised double*, never a real shape.
    """
    missed = []
    for name, label, text in CREDENTIAL_CANARIES:
        labels = [
            hit_label for hit_label, _r in credential_violations(_FIXTURE_PATH, text)
        ]
        if label not in labels:
            missed.append(f"{name} (wanted {label!r}, got {labels})")
    assert not missed, (
        "a real-shaped secret inside a test file went unflagged; the fixture "
        "carve-out has become a skip:\n" + "\n".join(missed)
    )


def test_fixture_carve_out_is_scoped_to_test_paths():
    """Recognition is scoped to fixture paths, so the same text leaks elsewhere.

    The recogniser is a judgement about a test author's intent. The same value
    committed to a shipping artifact is a leak no matter how synthetic it looks,
    which is why the carve-out is keyed on the path and not only on the value.
    Every entry in ``RECOGNISED_FIXTURE_SHAPES`` is checked both ways here.
    """
    waved_through = []
    for why, text in RECOGNISED_FIXTURE_SHAPES:
        if not any(p.search(text) for p, _ in CREDENTIAL_PATTERNS):
            continue
        if not credential_violations(_CANARY_PATH, text):
            waved_through.append(f"{why}: {text!r}")
    assert not waved_through, (
        "fixture shapes waved through outside a test path:\n" + "\n".join(waved_through)
    )


def test_placeholder_shapes_are_classified_rather_than_invisible():
    """The specific hole: ``sk-<token>`` matched no shipped pattern at all.

    ``<`` and ``>`` are not in ``[A-Za-z0-9_-]``, so the axis never saw the shape
    -- it was neither flagged nor classified, it simply fell through. The
    recogniser now names it, and this test is what stops the shape from quietly
    becoming invisible again.
    """
    for value in ("<token>", "****", "${CI_JOB_TOKEN}", "sk-<token>", "{token}"):
        assert fixture_rule(value) == "placeholder-punctuation", (
            f"{value!r} is not classified as a placeholder"
        )
    # and a real key in the same position is still not a placeholder
    for value in ("Zx7Qm2Lp9Vt4Rb8Kc1Nd6Wy3H", _credential_canary("AKIA", "ZXZJTZHZY23QKZQY")):
        assert fixture_rule(value) is None, f"{value!r} was mistaken for a double"


def test_fixture_recogniser_covers_this_trees_doubles():
    """The rules must still be earning their keep, one at a time.

    A recogniser rule that no longer matches anything is a suppression waiting to
    be widened, and a tree that suddenly needs many more exemptions than it did
    means the rules have stopped describing reality. Both directions are asserted
    from one pass over the tracked files.
    """
    recognised = 0
    rules_used: set[str] = set()
    for rel in _tracked_files():
        if rel == SELF:
            continue
        content = _read(rel)
        if content is None:
            continue
        lines = content.splitlines()
        for pattern, _label in CREDENTIAL_PATTERNS:
            for match in pattern.finditer(content):
                index = content.count("\n", 0, match.start())
                rule = fixture_rule(match.group("val"), _line_at(lines, index))
                if rule is None:
                    continue
                recognised += 1
                rules_used.add(rule.split(":")[0])

    known = {
        "placeholder-punctuation", "repeated-character-run", "repeated-block",
        "word-mnemonic", "shouty-label", "lowercase-only-label",
        "value-marker", "line-marker",
    }
    unknown = rules_used - known
    assert not unknown, f"unrecognised fixture rules in use: {sorted(unknown)}"
    # Every rule must be earning its keep, so this is plain equality now. It
    # carried an exemption for `placeholder-punctuation` on the grounds that no
    # committed fixture was written `sk-<token>` style, and that exemption was
    # the recorded debt: a rule the tree never exercises is a suppression waiting
    # to be widened. The debt has since been paid — the badge repo/branch work
    # committed a fixture built by expression,
    # `gitRemote: `https://ci-bot:${'x'.repeat(30)}@github.com/org/repo`` in
    # `webui/frontend/src/lib/__tests__/agentWorkspace.test.ts`, which is
    # exactly that shape — so the rule now has a committed fixture and the
    # exemption is dropped rather than the assertion weakened. The shape itself
    # stays pinned by test_placeholder_shapes_are_classified_rather_than_invisible.
    assert rules_used == known, (
        f"recogniser rule usage drifted; tree uses {sorted(rules_used)}"
    )
    assert recognised >= 140, (
        f"only {recognised} redaction fixtures are recognised; the tree carries "
        f"~150, so a rule has stopped matching and needs an exemption entry"
    )
